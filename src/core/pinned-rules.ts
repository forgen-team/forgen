/**
 * 필수 규칙 전달 이중화 — 소유자가 고정(pin)한 규칙을 Claude Code 가 직접 읽는
 * `~/.claude/rules/forgen-pinned.md` 의 표시 블록에도 쓴다.
 *
 * 왜: forgen 룰은 SessionStart 컨텍스트 한 경로로만 전달된다. 그 경로가 빠지면(은퇴·예산·재생 불가)
 * 꼭 지켜야 할 규칙도 같이 빠진다. Claude Code 가 직접 읽는 파일에 한 번 더 써서 두 경로로 보낸다.
 * (회사 하네스 upstream-harness 의 begin/end 블록 + 멱등 upsert + doctor 누락 검사 설계를 따른다.)
 *
 * 지키는 것:
 *  - 고정은 소유자만 한다(`forgen rule pin/unpin`). 자동 고정·자동 승격 없음. 후보는 제안만.
 *  - 블록 밖 내용은 건드리지 않는다. 같은 입력이면 같은 결과(멱등).
 *  - 기본은 미리보기(dry-run). 쓰기는 `--write` 또는, 이미 블록이 있는 파일에 한해 SessionStart 갱신.
 *  - 블록이 손상되면 쓰지 않는다(무엇이 블록인지 모르면 블록 밖을 지울 수 있다).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { ME_DIR } from './paths.js';
import { atomicWriteJSON, atomicWriteText } from '../hooks/shared/atomic-write.js';
import { loadRule } from '../store/rule-store.js';
import type { Rule } from '../store/types.js';

export const PIN_BEGIN = '<!-- forgen:pinned:begin -->';
export const PIN_END = '<!-- forgen:pinned:end -->';
const RULE_TAG = /<!-- forgen:rule:([A-Za-z0-9._:-]+) -->/;

/**
 * 고정 후보 기준: 최근 재생 감사(forgen audit recurrence)에서 같은 룰에 대해 "이미 적혀 있는데 또 말한" 교정이
 * 3번 이상. 근거(2026-11-27 실측, 룰 31개): 1번 17개·2번 4개 / 3번 6개·5·6·10·13번 각 1개 — 2 와 3 사이가
 * 한 번 실수와 반복 패턴의 경계로 가장 뚜렷하다. 3 이면 10개, 2 로 낮추면 14개인데 늘어난 4개는 전부 은퇴한 룰이다.
 */
export const PIN_CANDIDATE_MIN = 3;

export interface PinEntry { rule_id: string; pinned_at: string }
interface PinFile { version: 1; pins: PinEntry[] }

export function pinsPath(meDir: string = ME_DIR): string {
  return path.join(meDir, 'pinned-rules.json');
}

export function pinnedFilePath(home: string = os.homedir()): string {
  return path.join(home, '.claude', 'rules', 'forgen-pinned.md');
}

export function loadPins(file: string = pinsPath()): PinEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf-8')) as Partial<PinFile>;
    if (!Array.isArray(raw.pins)) return [];
    const seen = new Set<string>();
    return raw.pins.filter((p): p is PinEntry => {
      if (!p || typeof p.rule_id !== 'string' || seen.has(p.rule_id)) return false;
      seen.add(p.rule_id);
      return true;
    });
  } catch {
    return [];
  }
}

function savePins(pins: PinEntry[], file: string): void {
  atomicWriteJSON(file, { version: 1, pins } satisfies PinFile, { pretty: true });
}

/** 고정 추가. 이미 있으면 false(파일 안 씀). */
export function addPin(ruleId: string, file: string = pinsPath(), nowIso: string = new Date().toISOString()): boolean {
  const pins = loadPins(file);
  if (pins.some((p) => p.rule_id === ruleId)) return false;
  savePins([...pins, { rule_id: ruleId, pinned_at: nowIso }], file);
  return true;
}

/** 고정 해제. 없으면 false(파일 안 씀). */
export function removePin(ruleId: string, file: string = pinsPath()): boolean {
  const pins = loadPins(file);
  const next = pins.filter((p) => p.rule_id !== ruleId);
  if (next.length === pins.length) return false;
  savePins(next, file);
  return true;
}

// ── 블록 ──

/** 한 줄로 접고 표시 블록·HTML 주석을 깨는 문자열을 무력화한다. */
function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/<!--/g, '<!—').replace(/-->/g, '—>').trim();
}

export function ruleLine(rule: Rule): string {
  const where = rule.projects?.length ? `[${rule.projects.join(', ')} 프로젝트에서] ` : '';
  return `- ${where}${oneLine(rule.policy)} <!-- forgen:rule:${rule.rule_id} -->`;
}

/** 고정 규칙 중 지금 활성인 것만 블록에 넣는다. 순서는 고정한 순서. */
export function renderBlock(rules: Rule[]): string {
  const lines = [
    PIN_BEGIN,
    '<!-- forgen 이 관리하는 블록. 직접 고치지 말고 `forgen rule pin|unpin <id>` 뒤 `forgen rule pins --write` -->',
    '# 꼭 지킬 규칙 (소유자가 고정)',
    '',
    ...(rules.length ? rules.map(ruleLine) : ['- (고정한 규칙 없음)']),
    PIN_END,
  ];
  return lines.join('\n');
}

export type BlockState =
  | { kind: 'absent' }
  | { kind: 'ok'; start: number; end: number; body: string; ruleIds: string[] }
  | { kind: 'corrupt'; reason: string };

/** 파일 내용에서 블록 위치를 찾는다. 표시줄이 정확히 한 쌍, begin 이 앞이어야 정상. */
export function parseBlock(content: string): BlockState {
  const begins = content.split(PIN_BEGIN).length - 1;
  const ends = content.split(PIN_END).length - 1;
  if (begins === 0 && ends === 0) return { kind: 'absent' };
  if (begins !== 1 || ends !== 1) return { kind: 'corrupt', reason: `표시줄 수가 맞지 않음(begin ${begins}개, end ${ends}개)` };
  const start = content.indexOf(PIN_BEGIN);
  const endAt = content.indexOf(PIN_END);
  if (endAt < start) return { kind: 'corrupt', reason: 'end 표시줄이 begin 보다 앞에 있음' };
  const end = endAt + PIN_END.length;
  const body = content.slice(start, end);
  const ruleIds: string[] = [];
  for (const line of body.split('\n')) {
    const m = RULE_TAG.exec(line);
    if (m) ruleIds.push(m[1]);
  }
  return { kind: 'ok', start, end, body, ruleIds };
}

/**
 * 블록을 넣거나 바꾼 파일 내용. 블록 밖은 바이트 그대로 둔다.
 * 블록이 없으면 끝에 붙인다(앞 내용과 빈 줄 하나로 띄움). 손상이면 null.
 */
export function upsertBlock(existing: string | null, block: string): string | null {
  if (existing === null || existing === '') return `${block}\n`;
  const st = parseBlock(existing);
  if (st.kind === 'corrupt') return null;
  if (st.kind === 'ok') return existing.slice(0, st.start) + block + existing.slice(st.end);
  const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return `${existing}${sep}${block}\n`;
}

// ── 동기화 계획 ──

export interface SyncDeps {
  home?: string;
  pinsFile?: string;
  getRule?: (id: string) => Rule | null;
}

export interface SyncPlan {
  file: string;
  pins: PinEntry[];
  /** 블록에 넣을 활성 고정 규칙 */
  included: Rule[];
  /** 고정했지만 블록에서 빠지는 것(은퇴·억제·없음) */
  excluded: Array<{ rule_id: string; why: string }>;
  before: string | null;
  after: string | null;
  changed: boolean;
  corrupt?: string;
}

function readOrNull(file: string): string | null {
  try { return fs.readFileSync(file, 'utf-8'); } catch { return null; }
}

export function planSync(deps: SyncDeps = {}): SyncPlan {
  const file = pinnedFilePath(deps.home);
  const getRule = deps.getRule ?? loadRule;
  const pins = loadPins(deps.pinsFile ?? pinsPath());
  const included: Rule[] = [];
  const excluded: SyncPlan['excluded'] = [];
  for (const p of pins) {
    const rule = getRule(p.rule_id);
    if (!rule) excluded.push({ rule_id: p.rule_id, why: '룰 파일 없음' });
    else if (rule.status !== 'active') excluded.push({ rule_id: p.rule_id, why: `상태 ${rule.status}` });
    else included.push(rule);
  }
  const before = readOrNull(file);
  const base = { file, pins, included, excluded, before };
  // 고정이 하나도 없고 파일도 없으면 만들지 않는다.
  if (before === null && pins.length === 0) return { ...base, after: null, changed: false };
  const st = before === null ? { kind: 'absent' as const } : parseBlock(before);
  if (st.kind === 'corrupt') return { ...base, after: null, changed: false, corrupt: st.reason };
  const after = upsertBlock(before, renderBlock(included));
  return { ...base, after, changed: after !== null && after !== before };
}

export function applySync(plan: SyncPlan): boolean {
  if (!plan.changed || plan.after === null) return false;
  atomicWriteText(plan.file, plan.after);
  return true;
}

/**
 * SessionStart 갱신(기존 규칙 파일 회수와 같은 시점에서만 부른다). 소유자가 한 번 `--write` 해서
 * 블록이 이미 있는 파일만 갱신한다 — 파일을 새로 만들지 않고, 손상된 블록은 건드리지 않는다.
 */
export function refreshPinnedBlockIfPresent(deps: SyncDeps = {}): boolean {
  const before = readOrNull(pinnedFilePath(deps.home));
  if (before === null || parseBlock(before).kind !== 'ok') return false;
  return applySync(planSync(deps));
}

/** 블록 부분만 줄 단위로 비교한 미리보기. */
export function previewLines(plan: SyncPlan): string[] {
  if (plan.corrupt) return [`블록이 손상돼 쓰지 않음: ${plan.corrupt}`];
  if (!plan.changed) return ['바뀔 내용 없음'];
  const blockOf = (s: string | null): string[] => {
    if (!s) return [];
    const st = parseBlock(s);
    return st.kind === 'ok' ? st.body.split('\n') : [];
  };
  const oldL = blockOf(plan.before);
  const newL = blockOf(plan.after);
  const out: string[] = [];
  if (plan.before === null) out.push(`새 파일: ${plan.file}`);
  else if (oldL.length === 0) out.push(`블록 추가(파일 끝): ${plan.file}`);
  for (const l of oldL) if (!newL.includes(l)) out.push(`- ${l}`);
  for (const l of newL) if (!oldL.includes(l)) out.push(`+ ${l}`);
  return out;
}

// ── doctor 검사 ──

export interface PinCheck { ok: boolean; label: string; hint?: string; info?: boolean }

const FIX = '고치기: forgen rule pins --write';

export function checkPinnedBlock(deps: SyncDeps = {}): PinCheck[] {
  const plan = planSync(deps);
  const out: PinCheck[] = [];
  if (plan.pins.length === 0 && plan.before === null) {
    out.push({ ok: true, info: true, label: '고정한 규칙 없음', hint: '꼭 지킬 규칙은 forgen rule pin <id> 로 고정하면 ~/.claude/rules 에도 써진다' });
    return out;
  }
  if (plan.corrupt) {
    out.push({ ok: false, label: `고정 규칙 블록 손상 — ${plan.corrupt}`, hint: `${plan.file} 에서 forgen:pinned 표시줄을 지우고 forgen rule pins --write` });
    return out;
  }
  const st = plan.before === null ? { kind: 'absent' as const } : parseBlock(plan.before);
  const inBlock = new Set(st.kind === 'ok' ? st.ruleIds : []);
  const missing = plan.included.filter((r) => !inBlock.has(r.rule_id));
  if (st.kind !== 'ok' && plan.included.length > 0) {
    out.push({ ok: false, label: `고정 규칙 ${plan.included.length}개가 Claude Code 규칙 파일에 없음(블록 없음)`, hint: FIX });
  } else {
    out.push({
      ok: missing.length === 0,
      label: missing.length ? `고정 규칙 ${missing.length}개가 블록에 빠짐 (${missing.map((r) => r.rule_id.slice(0, 8)).join(', ')})` : `고정 규칙 ${plan.included.length}개 모두 블록에 있음`,
      hint: FIX,
    });
  }
  const activeIds = new Set(plan.included.map((r) => r.rule_id));
  const stale = [...inBlock].filter((id) => !activeIds.has(id));
  out.push({
    ok: stale.length === 0,
    label: stale.length ? `은퇴했거나 고정 해제된 규칙 ${stale.length}개가 블록에 남음 (${stale.map((id) => id.slice(0, 8)).join(', ')})` : '블록에 은퇴·해제 규칙 없음',
    hint: FIX,
  });
  // 본문이 바뀐 경우(같은 id, 다른 문장) — 위 둘이 통과해도 블록이 옛 문장일 수 있다
  if (missing.length === 0 && stale.length === 0 && plan.changed && st.kind === 'ok') {
    out.push({ ok: false, label: '블록의 규칙 문장이 현재 룰과 다름', hint: FIX });
  }
  for (const e of plan.excluded) {
    out.push({ ok: true, info: true, label: `고정했지만 블록에서 빠짐: ${e.rule_id.slice(0, 8)} (${e.why})`, hint: `${e.why === '상태 suppressed' ? `다시 쓰려면 forgen rule activate ${e.rule_id.slice(0, 8)}, ` : e.why === '룰 파일 없음' ? '' : `다시 쓰려면 forgen rule revive ${e.rule_id.slice(0, 8)}, `}그만 고정하려면 forgen rule unpin ${e.rule_id.slice(0, 8)}` });
  }
  return out;
}

// ── 고정 후보 (제안만) ──

export interface PinCandidate { rule_id: string; count: number; status: string; policy: string }

interface RecurrenceItemLike { branch: string; match?: { ruleId?: string } }

/** 재생 감사 결과의 "적혀 있는데 또 말함"(실렸는데도 + 안 실려서)을 룰별로 센다. */
export function countRecurrenceByRule(items: RecurrenceItemLike[]): Map<string, number> {
  const out = new Map<string, number>();
  for (const it of items) {
    if (it.branch !== 'ignored' && it.branch !== 'not-loaded') continue;
    const id = it.match?.ruleId;
    if (id) out.set(id, (out.get(id) ?? 0) + 1);
  }
  return out;
}

export function pinCandidates(
  counts: Map<string, number>,
  opts: { pinned?: Set<string>; getRule?: (id: string) => Rule | null; min?: number } = {},
): { active: PinCandidate[]; retired: PinCandidate[] } {
  const getRule = opts.getRule ?? loadRule;
  const min = opts.min ?? PIN_CANDIDATE_MIN;
  const active: PinCandidate[] = [];
  const retired: PinCandidate[] = [];
  for (const [id, count] of counts) {
    if (count < min || opts.pinned?.has(id)) continue;
    const rule = getRule(id);
    if (!rule) continue;
    const c = { rule_id: id, count, status: rule.status, policy: oneLine(rule.policy) };
    (rule.status === 'active' ? active : retired).push(c);
  }
  const byCount = (a: PinCandidate, b: PinCandidate) => b.count - a.count || a.rule_id.localeCompare(b.rule_id);
  return { active: active.sort(byCount), retired: retired.sort(byCount) };
}

/** 최신 재생 감사 결과로 후보를 낸다. 결과가 없으면 null. */
export async function latestPinCandidates(pinned: Set<string>): Promise<{ runId: string; active: PinCandidate[]; retired: PinCandidate[] } | null> {
  const { latestRecurrenceRun } = await import('../audit/recurrence.js');
  const run = latestRecurrenceRun();
  if (!run) return null;
  return { runId: run.runId, ...pinCandidates(countRecurrenceByRule(run.result.items ?? []), { pinned }) };
}
