/**
 * State directory garbage collector.
 *
 * `~/.forgen/state/` accumulates per-session files that are never cleaned
 * up (injection-cache, active-agents, checkpoint, modified-files,
 * outcome-pending, permissions, skill-trigger, tool-state, etc.). A field
 * audit on 2026-04-21 found one installation with 10,802 files in a single
 * flat directory — SessionStart hook scans linearly on each session, and
 * `ls` / `rsync` / backup tools all pay the cost.
 *
 * This module scans session-scoped files by filename prefix and prunes
 * those older than a configurable retention window (default 7 days). The
 * jsonl aggregate logs (hook-errors.jsonl, hook-timing.jsonl,
 * implicit-feedback.jsonl, match-eval-log.jsonl, solution-quarantine.jsonl)
 * are left alone — they are tracked append-only and handled by #5
 * (log rotation).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STATE_DIR, OUTCOMES_DIR } from './paths.js';
import { listRotated, ROTATED_KEEP_MAX, ROTATED_KEEP_DAYS } from '../engine/lifecycle/rotated-logs.js';

/** Filename prefixes that identify session-scoped ephemeral files. */
const SESSION_SCOPED_PREFIXES = [
  'active-agents-',
  'statusline-cache', // ADR-017 D4: 세션별 statusline 캐시 (+ 구 전역 statusline-cache.txt 도 정리)
  'turn-rules-', // ADR-017 D2: 세션별 턴 관련 룰
  'checkpoint-',
  'injection-cache-',
  'modified-files-',
  'outcome-pending-',
  'permissions-',
  'skill-trigger-',
  'tool-state-',
  'reminder-',
  'context-',
  'last-',
  'work-context-', // 0.8.0 S1: 세션별 현재 작업 위치
  'tier2-session-', // 0.9.0 두 층: 세션별 2층 후보(낱말·문장)
  'current-model-', // W4-3 per-model 가드 프로필의 세션별 모델 캐시
];

const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * solution-cache-* / state/sessions/*.json 전용 보존 기간 (계획서 §3 1-4: 14일).
 * 위 SESSION_SCOPED_PREFIXES 의 7일(DEFAULT_RETENTION_MS)과 별개다.
 * solution-cache 는 loadSessionCache 가 24h 지나면 어차피 만료로 보고, state/sessions 는
 * 최근 3세션 mismatch 롤링 평가에만 읽히므로 더 길게 둬도 잃는 것이 없다.
 */
export const SESSION_ARTIFACT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
const SOLUTION_CACHE_PREFIX = 'solution-cache-';

/** 세션 상태 파일(state/sessions/<id>.json) 은 보존 기간과 무관하게 최신 N개를 남긴다 (mismatch 롤링 평가·inspect session 용). */
const SESSION_STATE_KEEP_NEWEST = 10;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

export interface PruneReport {
  scanned: number;
  pruned: number;
  bytesFreed: number;
  retentionDays: number;
  /** solution-cache-* / state/sessions 에 적용된 보존 일수 */
  sessionArtifactRetentionDays: number;
  dryRun: boolean;
  /** 대상별 정리 건수 (state 세션 파일 / outcomes / block-count / 회전 로그 / state/sessions 상태 파일) */
  breakdown: {
    stateFiles: number;
    solutionCache: number;
    outcomes: number;
    blockCounters: number;
    rotatedLogs: number;
    sessionStates: number;
  };
  /** First 20 pruned file basenames for user confirmation */
  sample: string[];
}

export interface PruneOptions {
  retentionMs?: number;
  /** solution-cache-* / state/sessions 전용 보존 기간. 기본 14일. */
  sessionArtifactRetentionMs?: number;
  dryRun?: boolean;
  /** Override the state directory. Used by tests. */
  stateDir?: string;
  /** Override the outcomes directory. Used by tests. */
  outcomesDir?: string;
  /** Current time for deterministic tests. Defaults to Date.now(). */
  now?: number;
}

function hasSessionPrefix(name: string): boolean {
  return SESSION_SCOPED_PREFIXES.some((pfx) => name.startsWith(pfx));
}

function pruneDir(
  dir: string,
  cutoff: number,
  dryRun: boolean,
  filter: (name: string) => boolean,
): { scanned: number; pruned: number; bytes: number; sample: string[] } {
  const out = { scanned: 0, pruned: 0, bytes: 0, sample: [] as string[] };
  if (!fs.existsSync(dir)) return out;
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of entries) {
    if (!filter(name)) continue;
    const full = path.join(dir, name);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(full);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    out.scanned++;
    if (stat.mtimeMs >= cutoff) continue;
    if (!dryRun) {
      try {
        fs.unlinkSync(full);
      } catch {
        continue;
      }
    }
    out.pruned++;
    out.bytes += stat.size;
    if (out.sample.length < 20) out.sample.push(name);
  }
  return out;
}

/**
 * 최근(cutoff 이내) 갱신된 세션 스코프 파일의 이름에서 세션 UUID 를 모은다.
 * 진행 중인 세션은 checkpoint-/modified-files-/injection-cache- 등을 계속 갱신하므로
 * 여기에 id 가 있으면 활성 세션으로 본다.
 */
function collectActiveSessionIds(stateDir: string, cutoff: number): Set<string> {
  const ids = new Set<string>();
  let entries: string[];
  try {
    entries = fs.readdirSync(stateDir);
  } catch {
    return ids;
  }
  for (const name of entries) {
    if (!hasSessionPrefix(name) && !name.startsWith(SOLUTION_CACHE_PREFIX)) continue;
    let mtimeMs: number;
    try {
      mtimeMs = fs.statSync(path.join(stateDir, name)).mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs < cutoff) continue;
    for (const m of name.match(UUID_RE) ?? []) ids.add(m);
  }
  return ids;
}

/**
 * state/sessions/<sessionId>.json (v1 effective state) 정리.
 * 지우지 않는 것: cutoff 이내 파일, 활성 세션(최근 갱신된 세션 파일에 id 가 보이는 것),
 * 보존 기간과 무관한 최신 SESSION_STATE_KEEP_NEWEST 개 (장기 미사용 후 복귀해도 롤링 평가가 비지 않게).
 */
function pruneSessionStates(
  stateDir: string,
  cutoff: number,
  dryRun: boolean,
): { scanned: number; pruned: number; bytes: number; sample: string[] } {
  const out = { scanned: 0, pruned: 0, bytes: 0, sample: [] as string[] };
  const dir = path.join(stateDir, 'sessions');
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return out;
  }
  const files: Array<{ name: string; full: string; mtimeMs: number; size: number }> = [];
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) files.push({ name, full, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // 스캔 직후 사라졌거나 끊어진 링크 — 대상에서 제외
    }
  }
  out.scanned = files.length;
  const keepNewest = new Set(
    [...files].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, SESSION_STATE_KEEP_NEWEST).map((f) => f.full),
  );
  const stale = files.filter((f) => f.mtimeMs < cutoff && !keepNewest.has(f.full));
  if (stale.length === 0) return out;
  const active = collectActiveSessionIds(stateDir, cutoff);
  for (const f of stale) {
    if (active.has(f.name.slice(0, -'.json'.length))) continue;
    if (!dryRun) {
      try {
        fs.unlinkSync(f.full);
      } catch {
        continue;
      }
    }
    out.pruned++;
    out.bytes += f.size;
    if (out.sample.length < 20) out.sample.push(`sessions/${f.name}`);
  }
  return out;
}

/**
 * 0.4.6 #14 — append-only jsonl 로그 회전.
 *
 * state-gc 의 SESSION_SCOPED_PREFIXES 는 session 별 파일을 prefix-base 로 잡지만,
 * 단일 aggregate jsonl (hook-timing, prompt-history, usage-telemetry 등) 은 매번
 * append 되어 무한 grow. 본 함수가 size cap (default 10MB) 초과 시 `<name>.1` 로
 * rotate 하고 `<name>.2` 는 삭제 (한 단계만 보존).
 *
 * 회전 정책:
 *  - cap 미만: no-op
 *  - cap 초과: <name>.2 삭제 → <name>.1 → <name>.2, <name> → <name>.1, 새 빈 <name>
 *  - 0.4.6 신설 jsonl 들 (prompt-history, usage-telemetry, rate-limit-misses) 포함
 *
 * fail-open: 모든 I/O 실패는 silent — 호출 측 차단 안 함.
 */
const ROTATABLE_LOGS = [
  'hook-errors.jsonl',
  'hook-timing.jsonl',
  'implicit-feedback.jsonl',
  'match-eval-log.jsonl',
  'solution-quarantine.jsonl',
  'prompt-history.jsonl',
  'usage-telemetry.jsonl',
  'rate-limit-misses.jsonl',
  'rate-limit-samples.jsonl', // ADR-017 D5: 10MB 백스톱 (7d TTL 압축과 양립)
];
const DEFAULT_MAX_LOG_BYTES = 10 * 1024 * 1024; // 10MB

export interface RotateReport {
  scanned: number;
  rotated: number;
  bytesFreed: number;
  sample: string[];
}

export function rotateAppendOnlyLogs(opts: {
  stateDir?: string;
  maxBytes?: number;
} = {}): RotateReport {
  const stateDir = opts.stateDir ?? STATE_DIR;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_LOG_BYTES;
  const out: RotateReport = { scanned: 0, rotated: 0, bytesFreed: 0, sample: [] };
  if (!fs.existsSync(stateDir)) return out;

  for (const name of ROTATABLE_LOGS) {
    const full = path.join(stateDir, name);
    let stat: fs.Stats;
    try { stat = fs.statSync(full); } catch { continue; }
    out.scanned++;
    if (stat.size <= maxBytes) continue;

    try {
      const r1 = `${full}.1`;
      const r2 = `${full}.2`;
      // .2 삭제
      try { fs.unlinkSync(r2); out.bytesFreed += fs.existsSync(r2) ? 0 : (fs.statSync(r2).size ?? 0); } catch { /* no .2 */ }
      // .1 → .2
      try { if (fs.existsSync(r1)) fs.renameSync(r1, r2); } catch { /* skip */ }
      // active → .1
      fs.renameSync(full, r1);
      // 새 빈 파일
      fs.writeFileSync(full, '');
      out.rotated++;
      if (out.sample.length < 20) out.sample.push(name);
    } catch { /* fail-open per file */ }
  }
  return out;
}

/** rotateIfBig 가 `<name>.<timestamp>` 로 남기는 enforcement jsonl — 영구 보존되던 회전본의 정리 대상. */
const ENFORCEMENT_ROTATED_LOGS = [
  'violations.jsonl',
  'verdicts.jsonl',
  'checks.jsonl',
  'acknowledgments.jsonl',
  'drift.jsonl',
  'bypass.jsonl',
];

/**
 * enforcement 회전본 보존 상한: 로그당 최신 ROTATED_KEEP_MAX(3)개만, 그리고 mtime 이
 * ROTATED_KEEP_DAYS(60)일 이내인 것만 남긴다. 현재(활성) 파일은 건드리지 않는다.
 */
export function pruneRotatedEnforcementLogs(opts: { stateDir?: string; dryRun?: boolean; now?: number } = {}): { scanned: number; pruned: number; bytes: number; sample: string[] } {
  const stateDir = opts.stateDir ?? STATE_DIR;
  const dryRun = opts.dryRun ?? true;
  const cutoff = (opts.now ?? Date.now()) - ROTATED_KEEP_DAYS * 24 * 60 * 60 * 1000;
  const out = { scanned: 0, pruned: 0, bytes: 0, sample: [] as string[] };
  for (const name of ENFORCEMENT_ROTATED_LOGS) {
    const rotated = listRotated(path.join(stateDir, 'enforcement', name)); // 오래된 것 먼저
    out.scanned += rotated.length;
    const keep = new Set(rotated.slice(-ROTATED_KEEP_MAX).filter((r) => r.mtimeMs >= cutoff).map((r) => r.path));
    for (const r of rotated) {
      if (keep.has(r.path)) continue;
      if (!dryRun) {
        try { fs.unlinkSync(r.path); } catch { continue; }
      }
      out.pruned++;
      out.bytes += r.size;
      if (out.sample.length < 20) out.sample.push(path.basename(r.path));
    }
  }
  return out;
}

/**
 * Prune session-scoped files older than `retentionMs` from the state and
 * outcomes directories. Defaults to a dry-run so callers must opt-in to
 * deletion via `dryRun: false`.
 */
export function pruneState(opts: PruneOptions = {}): PruneReport {
  const retentionMs = opts.retentionMs ?? DEFAULT_RETENTION_MS;
  const dryRun = opts.dryRun ?? true;
  const stateDir = opts.stateDir ?? STATE_DIR;
  const outcomesDir = opts.outcomesDir ?? OUTCOMES_DIR;
  const now = opts.now ?? Date.now();
  const cutoff = now - retentionMs;
  const artifactRetentionMs = opts.sessionArtifactRetentionMs ?? SESSION_ARTIFACT_RETENTION_MS;
  const artifactCutoff = now - artifactRetentionMs;

  const state = pruneDir(stateDir, cutoff, dryRun, hasSessionPrefix);
  const solutionCache = pruneDir(stateDir, artifactCutoff, dryRun, (n) => n.startsWith(SOLUTION_CACHE_PREFIX));
  // outcomes/*.jsonl: one file per session, session-scoped by design.
  // These compound over time exactly like state session files.
  const outcomes = pruneDir(outcomesDir, cutoff, dryRun, (n) => n.endsWith('.jsonl'));

  // ADR-002 block-count directory — session-scoped per rule. F-M block-count GC.
  const blockCountDir = path.join(stateDir, 'enforcement', 'block-count');
  const blockCounters = pruneDir(blockCountDir, cutoff, dryRun, (n) => n.endsWith('.json'));

  const rotatedLogs = pruneRotatedEnforcementLogs({ stateDir, dryRun, now });

  // state/sessions/<id>.json — 세션 시작마다 1개씩 쌓이는 v1 effective state.
  const sessionStates = pruneSessionStates(stateDir, artifactCutoff, dryRun);

  const parts = [state, solutionCache, outcomes, blockCounters, rotatedLogs, sessionStates];
  return {
    scanned: parts.reduce((n, p) => n + p.scanned, 0),
    pruned: parts.reduce((n, p) => n + p.pruned, 0),
    bytesFreed: parts.reduce((n, p) => n + p.bytes, 0),
    retentionDays: Math.round(retentionMs / (24 * 60 * 60 * 1000)),
    sessionArtifactRetentionDays: Math.round(artifactRetentionMs / (24 * 60 * 60 * 1000)),
    dryRun,
    breakdown: {
      stateFiles: state.pruned,
      solutionCache: solutionCache.pruned,
      outcomes: outcomes.pruned,
      blockCounters: blockCounters.pruned,
      rotatedLogs: rotatedLogs.pruned,
      sessionStates: sessionStates.pruned,
    },
    sample: parts.flatMap((p) => p.sample).slice(0, 20),
  };
}

/**
 * ADR-002 T4 — daily rule decay scanner.
 *
 * `~/.forgen/me/rules` 전체를 훑어 `last_inject_at < now - decay_days` 인 active rule 을
 * retire phase 로 전이시킨다. 실제 파일 삭제가 아니라 status='removed' + phase='retired'.
 *
 * 호출 지점: `forgen doctor --prune-state` 또는 `forgen lifecycle-scan --apply` 그리고
 * 별도 cron/CI scheduler 에서도 호출 가능. dryRun=true 기본.
 */
export async function runDailyT4Decay(opts: {
  decayDays?: number;
  dryRun?: boolean;
  now?: number;
} = {}): Promise<{ scanned: number; retired: number; sample: string[]; dryRun: boolean }> {
  const decayDays = opts.decayDays ?? 90;
  const dryRun = opts.dryRun ?? true;
  const now = opts.now ?? Date.now();

  try {
    const [{ loadAllRules, saveRule }, { detect: detectT4 }, { collectAllSignals }, { appendLifecycleEvents }, { foldEvents }] = await Promise.all([
      import('../store/rule-store.js'),
      import('../engine/lifecycle/trigger-t4-decay.js'),
      import('../engine/lifecycle/signals.js'),
      import('../engine/lifecycle/meta-reclassifier.js'),
      import('../engine/lifecycle/orchestrator.js'),
    ]);
    const rules = loadAllRules();
    const signals = collectAllSignals(rules, { now });
    const events = detectT4({ rules, signals, decay_days: decayDays, ts: now });
    const report = { scanned: rules.length, retired: events.length, sample: events.map((e) => e.rule_id.slice(0, 8)), dryRun };

    if (!dryRun && events.length > 0) {
      const folded = foldEvents(rules, events, now);
      for (const [id, updated] of folded.entries()) {
        const original = rules.find((r) => r.rule_id === id);
        if (!original || updated === original) continue;
        saveRule(updated);
      }
      appendLifecycleEvents(events, now);
    }
    return report;
  } catch {
    return { scanned: 0, retired: 0, sample: [], dryRun };
  }
}

/**
 * Count session-scoped files in STATE_DIR without deleting. Used by doctor
 * to surface a warning when the directory is bloated.
 */
export function countSessionScopedFiles(stateDir: string = STATE_DIR): number {
  if (!fs.existsSync(stateDir)) return 0;
  try {
    return fs.readdirSync(stateDir).filter(hasSessionPrefix).length;
  } catch {
    return 0;
  }
}
