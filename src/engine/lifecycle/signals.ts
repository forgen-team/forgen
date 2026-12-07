/**
 * Signal collector — 각 rule 에 대해 트리거들이 필요로 하는 집계 수치를 계산.
 *
 * 입력 소스 (on-disk):
 *   - ~/.forgen/state/enforcement/drift.jsonl         (stuck-loop 이벤트)
 *   - ~/.forgen/state/enforcement/violations.jsonl    (rule 위반 기록)
 *   - ~/.forgen/state/enforcement/bypass.jsonl        (T3: 사용자 우회 기록)
 *
 * 모든 IO 는 이 파일에 한정. 트리거들은 pure — collectSignals() 결과를 받아 detect().
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Rule } from '../../store/types.js';
import * as crypto from 'node:crypto';
import { redactSecrets } from '../../hooks/secret-filter.js'; // ESM main guard 있음 — import 부작용 없음

/**
 * 영수증·로그용 추가 마스킹 (critic D1 SEV-2): secret-filter 의 공개 키 패턴만으로는 `DB_PASS=…`, mysql -p<값>,
 * sshpass -p, Basic/X-API-Key 헤더, URL userinfo, 무접두 JWT, PEM 본문이 평문으로 남아 Haiku 로 egress 된다.
 * 과잉 마스킹은 영수증 가독성만 깎지만 누락은 유출이므로 넓게 잡는다.
 */
export function redactForReceipt(text: string): string {
  // PEM 은 secret-filter 보다 먼저 — secret-filter 가 BEGIN 헤더 줄만 치환하면 본문(base64)이 평문으로 남는다.
  let t = text.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:PEM]');
  t = redactSecrets(t).redacted;
  t = t.replace(/\[REDACTED:[^\]]*\][\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED:PEM]');
  t = t.replace(/\b(eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})/g, '[REDACTED:JWT]');
  t = t.replace(/(\b[A-Za-z_][A-Za-z0-9_]*(?:pass(?:word|wd)?|pwd|secret|token|api[_-]?key|auth|credential)[A-Za-z0-9_]*\s*[=:]\s*)(["']?)[^\s"'&;]+\2/gi, '$1$2[REDACTED]$2');
  t = t.replace(/((?:mysql|mariadb|mysqldump|sshpass|psql)\b[^\n;|&]*?\s-p)(?!assword)\s*(\S+)/gi, '$1[REDACTED]');
  t = t.replace(/((?:Authorization|X-API-Key|X-Auth-Token|Proxy-Authorization)\s*:\s*)(?:Basic|Bearer|Token)?\s*\S+/gi, '$1[REDACTED]');
  t = t.replace(/(:\/\/[^\s/:@]+:)[^\s/@]+(@)/g, '$1[REDACTED]$2');
  return t;
}
import type { RuleSignals, ViolationEntry, BypassEntry, VerdictEntry, CheckEntry } from './types.js';
import { listRotated, logFilesWithin, readJsonlSafe, readJsonlWindow, ROTATED_KEEP_MAX, ROTATED_KEEP_DAYS } from './rotated-logs.js';
export { listRotated, logFilesWithin, readJsonlSafe, readJsonlWindow, ROTATED_KEEP_MAX, ROTATED_KEEP_DAYS };
export type { RotatedFile } from './rotated-logs.js';
import { STATE_DIR as FORGEN_STATE_DIR } from '../../core/paths.js';
import { countEvents, type CountableEvent } from '../event-counters.js';

const ENFORCEMENT_DIR = path.join(FORGEN_STATE_DIR, 'enforcement');
const VIOLATIONS_PATH = path.join(ENFORCEMENT_DIR, 'violations.jsonl');
const BYPASS_PATH = path.join(ENFORCEMENT_DIR, 'bypass.jsonl');

const ROLLING_N = 20;
const VIOLATION_WINDOW_DAYS = 30;
const BYPASS_WINDOW_DAYS = 7;
/** H8: jsonl rotation threshold — append 시점마다 체크. */
const ROTATION_THRESHOLD_BYTES = 10 * 1024 * 1024; // 10 MB

/**
 * Best-effort size-based rotation. When `p` exceeds 10MB, renames to
 * `<p>.<timestamp>` so the next write starts fresh. Missing file or rename
 * failures are swallowed — the caller's append will still succeed or fail
 * on its own merits. Exported so enforcement-path jsonl writers outside
 * this file (drift.jsonl, acknowledgments.jsonl) reuse the same policy.
 */
export function rotateIfBig(p: string): void {
  try {
    const st = fs.statSync(p);
    if (st.size > ROTATION_THRESHOLD_BYTES) {
      fs.renameSync(p, `${p}.${Date.now()}`);
    }
  } catch { /* missing → no rotate */ }
}

/**
 * ADR-017 §2 원칙 2: 훅이 session_id 없이 호출되면 'default'/'unknown' 폴백이 기록된다.
 * 실세션(Claude·Codex 모두 session_id 전달)에서는 나오지 않으며, 실측상 전부 테스트가
 * dist 훅을 spawn 한 흔적이었다(7d 차단 108건 중 78건). 모든 집계에서 제외한다.
 */
export const SYNTHETIC_SESSION_IDS: ReadonlySet<string> = new Set(['default', 'unknown', '']);

/**
 * 실 Claude Code(session_id) · Codex(thread id)는 전부 UUID 형식이다. eval/probe 하네스가 쓰는
 * 'forgen-eval-<ts>-<rand>', 'repro-*', 'enforce-test' 등 임의 문자열은 UUID 가 아니므로 합성으로 본다.
 * (실 ~/.forgen 데이터 검증: 비-default 세션 중 UUID 는 실세션 전부, 비-UUID 는 하네스 41건뿐.)
 */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isSyntheticSession(sessionId: unknown): boolean {
  return typeof sessionId !== 'string' || SYNTHETIC_SESSION_IDS.has(sessionId) || !UUID_RE.test(sessionId);
}

/**
 * FORGEN_SYNTHETIC=1 (eval/probe 러너가 설정) 이면 기록에 synthetic:true 를 붙인다.
 * FORGEN_NESTED_RUN=1 (추출·block-judge 등 forgen 이 띄운 중첩 실행)도 사용자 세션이 아니므로 같은 취급 —
 * 중첩 실행 안에서 난 위반이 실사용자의 차단/우회 집계(precision 강등·T3·stats)를 오염시키지 않게 한다.
 */
export function syntheticStamp(): { synthetic?: true } {
  return process.env.FORGEN_SYNTHETIC === '1' || process.env.FORGEN_NESTED_RUN === '1' ? { synthetic: true } : {};
}

/** 엔트리 단위 합성 판정: 명시적 synthetic 플래그 또는 합성 세션 id. */
export function isSyntheticEntry(e: { synthetic?: unknown; session_id?: unknown }): boolean {
  return e.synthetic === true || isSyntheticSession(e.session_id);
}

/** 사용자 관점의 "차단": block/deny (+legacy undefined). correction/bypass_confirmed 는 아님. */
export function isBlockKind(kind: unknown): boolean {
  return kind === 'block' || kind === 'deny' || kind === undefined;
}

/** 실세션에서 일어난 실제 차단만. stats/explain/lifecycle 이 공유하는 단일 기준. */
export function isRealBlock(e: { kind?: unknown; session_id?: unknown; synthetic?: unknown }): boolean {
  return isBlockKind(e.kind) && !isSyntheticEntry(e);
}

export function isConfirmedBypass(e: { kind?: unknown; session_id?: unknown; synthetic?: unknown }): boolean {
  return e.kind === 'bypass_confirmed' && !isSyntheticEntry(e);
}

const RECEIPTS_DIR = path.join(ENFORCEMENT_DIR, 'receipts');
const VERDICTS_PATH = path.join(ENFORCEMENT_DIR, 'verdicts.jsonl');
const CHECKS_PATH = path.join(ENFORCEMENT_DIR, 'checks.jsonl');
export const RECEIPT_TTL_MS = 24 * 3600 * 1000;
export const MATCHED_MAX = 160;

export interface RecordViolationOptions {
  /** 영수증 전문(명령/응답/파일 본문). secret-filter 로 마스킹 후 receipts/<id>.txt 에 24h 보관. */
  receipt_text?: string;
}

function sha16(text: string): string {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** receipts/ 의 TTL 지난 파일 정리 — 기록 시마다 best-effort(최대 200개 확인). */
function pruneReceipts(now: number): void {
  try {
    if (!fs.existsSync(RECEIPTS_DIR)) return;
    const names = fs.readdirSync(RECEIPTS_DIR).slice(0, 200);
    for (const n of names) {
      const p = path.join(RECEIPTS_DIR, n);
      try { if (now - fs.statSync(p).mtimeMs > RECEIPT_TTL_MS) fs.unlinkSync(p); } catch { /* skip */ }
    }
  } catch { /* skip */ }
}

/**
 * 위반/차단 기록. ADR-017 D1: violation_id 를 발급해 반환하고, receipt_text 가 있으면 secret
 * 마스킹 후 전문을 24h TTL 영수증으로 남긴다(로그엔 hash 만). 실패해도 예외 없이 '' 반환.
 */
export function recordViolation(entry: Omit<ViolationEntry, 'at'>, opts: RecordViolationOptions = {}): string {
  try {
    fs.mkdirSync(ENFORCEMENT_DIR, { recursive: true });
    rotateIfBig(VIOLATIONS_PATH);
    const violation_id = entry.violation_id ?? crypto.randomUUID();
    const full: ViolationEntry = { at: new Date().toISOString(), violation_id, ...entry, ...syntheticStamp() };
    // 로그에 남는 프래그먼트/미리보기도 secret 마스킹 — 영수증만 가리고 로그에 키가 남으면 의미 없다.
    if (typeof full.matched === 'string') full.matched = redactForReceipt(full.matched);
    if (typeof full.message_preview === 'string') full.message_preview = redactForReceipt(full.message_preview);
    if (typeof full.matched === 'string' && full.matched.length > MATCHED_MAX) full.matched = `${full.matched.slice(0, MATCHED_MAX - 1)}…`;
    if (opts.receipt_text) {
      full.target_hash = sha16(opts.receipt_text);
      try {
        fs.mkdirSync(RECEIPTS_DIR, { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(RECEIPTS_DIR, `${violation_id}.txt`), redactForReceipt(opts.receipt_text), { mode: 0o600 });
        pruneReceipts(Date.now());
      } catch { /* 영수증 실패는 기록 자체를 막지 않는다 */ }
    }
    fs.appendFileSync(VIOLATIONS_PATH, `${JSON.stringify(full)}\n`);
    return violation_id;
  } catch (e) {
    // best-effort, 실패 시 debug 로그 (silent swallow 방지)
    if (process.env.FORGEN_DEBUG_SIGNALS === '1') {
      console.error(`[forgen:signals] recordViolation failed: ${(e as Error).message}`);
    }
    return '';
  }
}

/** 위반 로그(현재 + 창 안 회전본). 기본 30일 = collectSignals 창. */
export function readViolationsWindow(days: number = VIOLATION_WINDOW_DAYS, now: number = Date.now()): ViolationEntry[] {
  return readJsonlWindow<ViolationEntry>(VIOLATIONS_PATH, days, now);
}

export function readReceipt(violationId: string): string | null {
  if (!/^[A-Za-z0-9-]+$/.test(violationId)) return null;
  try { return fs.readFileSync(path.join(RECEIPTS_DIR, `${violationId}.txt`), 'utf-8'); } catch { return null; }
}

/** 판정 기록(append-only). 같은 violation_id 에 여러 줄이면 마지막이 유효하되 user > auto. */
export function setVerdict(entry: Omit<VerdictEntry, 'at'>): void {
  try {
    fs.mkdirSync(ENFORCEMENT_DIR, { recursive: true });
    rotateIfBig(VERDICTS_PATH);
    fs.appendFileSync(VERDICTS_PATH, `${JSON.stringify({ at: new Date().toISOString(), ...entry, ...syntheticStamp() })}\n`);
  } catch { /* best-effort */ }
}

/** 판정은 위반 이후에 기록되므로 30일 창(위반 조회 최대 창)이면 충분하다. */
export function readVerdicts(): VerdictEntry[] {
  return readJsonlWindow<VerdictEntry>(VERDICTS_PATH, VIOLATION_WINDOW_DAYS);
}

/** violation_id → 유효 판정 (user 가 있으면 user, 없으면 마지막 auto). */
export function effectiveVerdicts(verdicts: VerdictEntry[] = readVerdicts()): Map<string, VerdictEntry> {
  const m = new Map<string, VerdictEntry>();
  for (const v of verdicts) {
    const cur = m.get(v.violation_id);
    if (cur?.by !== 'user' || v.by === 'user') m.set(v.violation_id, v);
  }
  return m;
}

export interface RulePrecision {
  rule_id: string;
  correct: number;
  false_positive: number;
  unjudged: number;
  /** correct/(correct+false_positive); 판정 0건이면 null. */
  precision: number | null;
}

const JUDGE_EPOCH_PATH = path.join(ENFORCEMENT_DIR, 'judge-epoch.json');

/**
 * D12-C: 주제 게이트 도입 이전의 Stop 판정은 "무관한 룰이 무관한 완료 보고를 막은" 오탐이 섞여 있어 그 룰의 정밀도 근거가 아니다.
 * `forgen rule restore-demoted --apply` 가 이 시각을 기록하고, precisionByRule 은 이 시각 이전의 stop-guard(store 룰) 차단을 세지 않는다.
 */
export function readJudgeEpoch(): number {
  try { return Date.parse(JSON.parse(fs.readFileSync(JUDGE_EPOCH_PATH, 'utf-8')).at) || 0; } catch { return 0; }
}
export function writeJudgeEpoch(now: number = Date.now()): void {
  fs.mkdirSync(ENFORCEMENT_DIR, { recursive: true });
  fs.writeFileSync(JUDGE_EPOCH_PATH, `${JSON.stringify({ at: new Date(now).toISOString(), reason: 'topic-gate: earlier stop-guard verdicts are not precision evidence' })}\n`);
}

const RULE_EPOCHS_PATH = path.join(ENFORCEMENT_DIR, 'rule-epochs.json');

/**
 * 룰별 정밀도 기준 시각. `rule restore-demoted --apply` 가 **복구한 룰에만** 기록한다 — 전역 epoch 는 다른 모든 룰의
 * 정밀도 기록까지 지우므로 쓰지 않는다. 이 시각 이전의 그 룰 차단은 정밀도에 세지 않는다(복구 즉시 재강등 방지).
 */
export function readRuleEpochs(): Record<string, number> {
  try {
    const raw = JSON.parse(fs.readFileSync(RULE_EPOCHS_PATH, 'utf-8')) as Record<string, string>;
    return Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, Date.parse(v) || 0]));
  } catch { return {}; }
}
export function writeRuleEpoch(ruleId: string, now: number = Date.now()): void {
  fs.mkdirSync(ENFORCEMENT_DIR, { recursive: true });
  let cur: Record<string, string> = {};
  try { cur = JSON.parse(fs.readFileSync(RULE_EPOCHS_PATH, 'utf-8')); } catch { /* none */ }
  cur[ruleId] = new Date(now).toISOString();
  fs.writeFileSync(RULE_EPOCHS_PATH, `${JSON.stringify(cur, null, 1)}\n`);
}

/** 룰별 precision (실 차단만, 최근 N일). unsure 는 미판정으로 센다. */
export function precisionByRule(violations: ViolationEntry[], verdicts: VerdictEntry[], days: number, now: number = Date.now()): Map<string, RulePrecision> {
  const cutoff = now - days * 24 * 3600 * 1000;
  const eff = effectiveVerdicts(verdicts);
  const out = new Map<string, RulePrecision>();
  const epoch = readJudgeEpoch();
  const ruleEpochs = readRuleEpochs();
  for (const v of violations) {
    if (!isRealBlock(v)) continue;
    const t = Date.parse(v.at);
    if (!Number.isFinite(t) || t < cutoff) continue;
    if (epoch && t < epoch && v.source === 'stop-guard' && !v.rule_id.startsWith('builtin:')) continue;
    if (t < (ruleEpochs[v.rule_id] ?? 0)) continue;
    const r = out.get(v.rule_id) ?? { rule_id: v.rule_id, correct: 0, false_positive: 0, unjudged: 0, precision: null };
    const verdict = v.violation_id ? eff.get(v.violation_id)?.verdict : undefined;
    if (verdict === 'correct') r.correct++;
    else if (verdict === 'false_positive') r.false_positive++;
    else r.unjudged++;
    out.set(v.rule_id, r);
  }
  for (const r of out.values()) {
    const judged = r.correct + r.false_positive;
    r.precision = judged > 0 ? r.correct / judged : null;
  }
  return out;
}

/** D2: Stop 평가 결과 기록(통과 포함). violations.jsonl 과 분리. 7일 TTL 은 state-gc 가 담당. */
export const CHECKS_TTL_MS = 7 * 24 * 3600 * 1000;

export function recordCheck(entry: Omit<CheckEntry, 'at'>): void {
  try {
    fs.mkdirSync(ENFORCEMENT_DIR, { recursive: true });
    rotateIfBig(CHECKS_PATH);
    fs.appendFileSync(CHECKS_PATH, `${JSON.stringify({ at: new Date().toISOString(), ...entry, ...syntheticStamp() })}\n`);
    // 7일 TTL — 통과 기록은 턴마다 쌓이므로 1/50 확률로 압축(rotateIfBig 10MB 에 닿지 않게).
    if (Math.random() < 0.02) pruneChecks();
  } catch { /* best-effort */ }
}

export function pruneChecks(now: number = Date.now()): void {
  try {
    const keep = readJsonlSafe<CheckEntry>(CHECKS_PATH).filter((c) => now - Date.parse(c.at) < CHECKS_TTL_MS);
    fs.writeFileSync(CHECKS_PATH, keep.map((c) => JSON.stringify(c)).join('\n') + (keep.length ? '\n' : ''));
  } catch { /* best-effort */ }
}

export function readChecks(): CheckEntry[] {
  return readJsonlWindow<CheckEntry>(CHECKS_PATH, CHECKS_TTL_MS / (24 * 3600 * 1000)).filter((c) => !isSyntheticEntry(c));
}

/** 룰별 "평가돼 통과한" 횟수 (checks.jsonl, 합성 제외). 준수 판정의 유일한 근거. */
export function passCountsByRule(checks: CheckEntry[] = readChecks()): Map<string, number> {
  const m = new Map<string, number>();
  for (const c of checks) if (c.result === 'pass') m.set(c.rule_id, (m.get(c.rule_id) ?? 0) + 1);
  return m;
}

/** 정규식 매칭 프래그먼트 추출 — 영수증 `matched` 필드용. */
export function matchedFragment(re: RegExp, text: string): string {
  try {
    const m = re.exec(text);
    if (!m) return '';
    const start = Math.max(0, m.index - 30);
    return text.slice(start, m.index + m[0].length + 30).replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}


export function recordBypass(entry: Omit<BypassEntry, 'at'>): void {
  try {
    fs.mkdirSync(ENFORCEMENT_DIR, { recursive: true });
    rotateIfBig(BYPASS_PATH);
    const full: BypassEntry = { at: new Date().toISOString(), ...entry, ...syntheticStamp() };
    fs.appendFileSync(BYPASS_PATH, `${JSON.stringify(full)}\n`);
  } catch (e) {
    if (process.env.FORGEN_DEBUG_SIGNALS === '1') {
      console.error(`[forgen:signals] recordBypass failed: ${(e as Error).message}`);
    }
  }
}

export interface SignalInputs {
  violations?: ViolationEntry[];
  bypass?: BypassEntry[];
  now?: number;
}

export function collectSignals(rule: Rule, inputs: SignalInputs = {}): RuleSignals {
  const now = inputs.now ?? Date.now();
  const allViolations = inputs.violations ?? readViolationsWindow(VIOLATION_WINDOW_DAYS, now);
  // ADR-017 D1/D2: T2 는 실제 차단만 센다 — 이전엔 kind 필터가 없어 메타가드 advise(correction)
  // 와 테스트 유래(default 세션) 기록이 위반으로 집계돼 flag 를 조기 발화시켰다.
  const violations = allViolations.filter(isRealBlock);
  // T3 입력은 bypass.jsonl(자연어 휴리스틱 — 실측 100% 오탐, ADR-017 §1.1)이 아니라
  // 사용자 명시 우회(kind:'bypass_confirmed')다. `inputs.bypass` 는 하위 호환으로 남기되 읽지 않는다.
  const bypass: BypassEntry[] = allViolations
    .filter(isConfirmedBypass)
    .map((v) => ({ at: v.at, rule_id: v.rule_id, session_id: v.session_id, tool: v.source, pattern_preview: v.message_preview ?? '' }));

  // exact match only — M fix: startsWith 으로 prefix 교차 오염되던 부분 제거.
  const matchesRule = (ruleId: string): boolean => ruleId === rule.rule_id;

  const vCutoff30 = now - VIOLATION_WINDOW_DAYS * 24 * 3600 * 1000;
  const recent30 = violations.filter((v) => {
    if (!matchesRule(v.rule_id)) return false;
    const t = Date.parse(v.at);
    return Number.isFinite(t) && t >= vCutoff30;
  });

  const bCutoff = now - BYPASS_WINDOW_DAYS * 24 * 3600 * 1000;
  const recentBypass = bypass.filter((b) => {
    if (!matchesRule(b.rule_id)) return false;
    const t = Date.parse(b.at);
    return Number.isFinite(t) && t >= bCutoff;
  });

  // Rolling N: take last N entries (violations + injections aggregate).
  // Inject 추적 인프라가 완비되기 전까지는 violations.jsonl 길이 * proxy 사용.
  // lifecycle.inject_count 필드가 채워지기 시작하면 그 값을 우선.
  const injectsRolling = rule.lifecycle?.inject_count ?? 0;
  const lastN = violations
    .filter((v) => matchesRule(v.rule_id))
    .slice(-ROLLING_N);
  const violationsRolling = lastN.length;

  const lastInjectTs = rule.lifecycle?.last_inject_at
    ? Date.parse(rule.lifecycle.last_inject_at)
    : null;
  const lastInjectDays = lastInjectTs
    ? Math.floor((now - lastInjectTs) / (24 * 3600 * 1000))
    : Math.floor((now - Date.parse(rule.updated_at)) / (24 * 3600 * 1000));

  const lastUpdatedDays = Math.floor((now - Date.parse(rule.updated_at)) / (24 * 3600 * 1000));

  const injectCount = rule.lifecycle?.inject_count ?? 0;
  const violationRate30 = injectCount > 0
    ? recent30.length / injectCount
    : (recent30.length >= 1 ? 1 : 0); // no inject tracking → treat each violation as high rate

  // D7: 검토(--keep) 이후 기록만 — T2·T3 가 검토 직후 같은 과거 기록으로 다시 flag 하지 않게.
  const reviewedMs = rule.lifecycle?.reviewed_at ? Date.parse(rule.lifecycle.reviewed_at) : NaN;
  const sinceReview = Number.isFinite(reviewedMs)
    ? {
      violations_since_review: recent30.filter((v) => Date.parse(v.at) > reviewedMs).length,
      bypass_since_review: recentBypass.filter((b) => Date.parse(b.at) > reviewedMs).length,
    }
    : {};

  return {
    violations_30d: recent30.length,
    violation_rate_30d: violationRate30,
    bypass_7d: recentBypass.length,
    last_inject_days_ago: lastInjectDays,
    injects_rolling_n: injectsRolling,
    violations_rolling_n: violationsRolling,
    last_updated_days_ago: lastUpdatedDays,
    ...sinceReview,
  };
}

export interface RuleCounters { violation_count: number; bypass_count: number; accept_count: number; last_violation_at?: string }

/** 차단 뒤 고쳐서 통과(stop-guard acknowledgeSessionBlocks) 기록. */
export interface AckEntry { at?: string; rule_id?: string; session_id?: string; synthetic?: true }

/**
 * 룰별 위반·우회·준수 카운터를 사건 로그에서 계산한다. 원천은 항상 로그이고 룰 JSON 의 카운터는 캐시다.
 *
 * 정의(바꾸지 않음): violation = 실제 차단(block/deny), bypass = 확인된 우회(bypass_confirmed),
 * accept = 차단 뒤 고쳐서 통과(acknowledgments.jsonl). 자문(correction)은 어느 쪽에도 넣지 않는다.
 * 세는 방법은 event-counters.countEvents 하나: 같은 세션의 같은 (룰, 종류, 정규화된 사유) 는 1회,
 * 룰 id 없는 기록은 귀속 불확실이라 세지 않는다. 범위는 보존된 로그(회전본 포함) 안이다.
 */
export function deriveRuleCounters(violations: ViolationEntry[], acks: AckEntry[] = []): Map<string, RuleCounters> {
  const events: CountableEvent[] = [];
  const last = new Map<string, string>();
  for (const v of violations) {
    const real = isRealBlock(v);
    if (!real && !isConfirmedBypass(v)) continue;
    events.push({ subject: v.rule_id, kind: real ? 'violation' : 'bypass', session: v.session_id, target: v.matched });
    if (real && v.rule_id && (!last.has(v.rule_id) || v.at > (last.get(v.rule_id) as string))) last.set(v.rule_id, v.at);
  }
  for (const a of acks) {
    if (isSyntheticEntry(a)) continue;
    events.push({ subject: a.rule_id, kind: 'accept', session: a.session_id });
  }
  const m = new Map<string, RuleCounters>();
  for (const [id, c] of countEvents(events)) {
    const row: RuleCounters = { violation_count: c.violation ?? 0, bypass_count: c.bypass ?? 0, accept_count: c.accept ?? 0 };
    const at = last.get(id);
    if (at) row.last_violation_at = at;
    m.set(id, row);
  }
  return m;
}

export const ACKS_PATH = path.join(ENFORCEMENT_DIR, 'acknowledgments.jsonl');

let countersMemo: { sig: string; value: Map<string, RuleCounters> } | null = null;

function logSignature(files: string[]): string {
  return files.map((f) => {
    try { const st = fs.statSync(f); return `${f}:${st.size}:${st.mtimeMs}`; } catch { return `${f}:-`; }
  }).join('|');
}

/**
 * 읽는 쪽(rule list·daily 스냅샷·lifecycle-scan)의 단일 진입점. 로그 파일 크기·mtime 이 같으면
 * 프로세스 안에서 계산을 재사용한다(같은 CLI 호출에서 룰마다 다시 읽지 않게).
 */
export function ruleCountersFromLog(now: number = Date.now()): Map<string, RuleCounters> {
  const files = [...logFilesWithin(VIOLATIONS_PATH, ROTATED_KEEP_DAYS, now), ...logFilesWithin(ACKS_PATH, ROTATED_KEEP_DAYS, now)];
  const sig = logSignature(files);
  if (countersMemo?.sig === sig) return countersMemo.value;
  const value = deriveRuleCounters(
    readJsonlWindow<ViolationEntry>(VIOLATIONS_PATH, ROTATED_KEEP_DAYS, now),
    readJsonlWindow<AckEntry>(ACKS_PATH, ROTATED_KEEP_DAYS, now),
  );
  countersMemo = { sig, value };
  return value;
}

export function collectAllSignals(rules: Rule[], inputs: SignalInputs = {}): Map<string, RuleSignals> {
  const map = new Map<string, RuleSignals>();
  for (const r of rules) {
    map.set(r.rule_id, collectSignals(r, inputs));
  }
  return map;
}
