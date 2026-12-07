/**
 * 해법 증거 사건 로그 — `state/evidence-events.jsonl` 이 negative 증거의 단일 진실이다.
 *
 * - 사건 1건 = 4KB 미만 한 줄, appendFileSync 한 번(원자적 append).
 * - 카운터는 event-counters.countEvents 로 읽을 때 계산한다. 해법 frontmatter 의 `evidence.negative`
 *   는 그 계산값의 캐시다(훅은 새로 세어진 사건일 때만 +1, `forgen compound evidence --apply` 가 재정렬).
 * - 같은 세션의 같은 해법 negative 는 1회 — 같은 세션에서 Bash 가 10번 실패해도 +1.
 * - 귀속이 불확실한 사건(약한 매칭)은 `ok: null` 로 남기고 세지 않는다.
 * - 회전·GC 하지 않는다: 세션당 해법당 최대 1줄이라 작고, 지우면 계산값이 줄어든다.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { STATE_DIR, ME_SOLUTIONS } from '../core/paths.js';
import { withFileLockSync } from '../hooks/shared/file-lock.js';
import { countEvents, eventKey, type CountableEvent } from './event-counters.js';
import { readJsonlSafe } from './lifecycle/rotated-logs.js';
import { parseFrontmatterOnly } from './solution-format.js';
import { mutateSolutionByName } from './solution-writer.js';

export const EVIDENCE_EVENTS_PATH = path.join(STATE_DIR, 'evidence-events.jsonl');
const LINE_MAX = 4000;
/** 마이그레이션 기준선 사건의 세션 표식 — 중복 제거 대상이 아니다(weight 로 더함). */
export const BASELINE_SESSION = '__baseline__';

export type EvidenceKind = 'negative';

export interface EvidenceEvent {
  t: string;
  kind: EvidenceKind;
  solution: string;
  session: string;
  target?: string;
  /** null = 귀속 불확실(세지 않음). */
  ok?: null;
  /** 기준선 전용: 과거 저장값을 상한으로 자른 값. */
  weight?: number;
  /** 기준선 전용: 자르기 전 저장값(감사용). */
  stored?: number;
  reason?: string;
}

function toCountable(e: EvidenceEvent): CountableEvent {
  return { subject: e.solution, kind: e.kind, session: e.session, target: e.target, ok: e.ok, weight: e.weight };
}

export function readEvidenceEvents(): EvidenceEvent[] {
  return readJsonlSafe<EvidenceEvent>(EVIDENCE_EVENTS_PATH);
}

/** 해법 이름 → { negative: n }. 계산값의 유일한 출처. */
export function solutionEvidenceFromEvents(events: EvidenceEvent[] = readEvidenceEvents()): Map<string, Record<string, number>> {
  return countEvents(events.map(toCountable));
}

/** 잠금 파일이 같은 폴더에 생기므로 잠그기 전에 폴더를 만든다. */
function withLogLock<T>(fn: () => T): T {
  fs.mkdirSync(path.dirname(EVIDENCE_EVENTS_PATH), { recursive: true });
  return withFileLockSync(EVIDENCE_EVENTS_PATH, fn);
}

function appendLine(e: EvidenceEvent): void {
  let line = JSON.stringify(e);
  if (line.length >= LINE_MAX && e.target) line = JSON.stringify({ ...e, target: e.target.slice(0, 200) });
  if (line.length >= LINE_MAX) return;
  fs.appendFileSync(EVIDENCE_EVENTS_PATH, `${line}\n`);
}

/**
 * negative 사건을 기록한다. 이번 사건이 새로 세어지면 true(호출자가 캐시를 +1).
 * 같은 세션·해법이 이미 기록돼 있거나 귀속이 불확실하면 false.
 * 불확실 사건도 세션·해법당 한 줄만 남긴다(로그가 실패마다 불어나지 않게).
 */
export function recordSolutionNegative(solution: string, session: string, opts: { uncertain?: boolean; now?: Date } = {}): boolean {
  if (!solution) return false;
  const ev: EvidenceEvent = { t: (opts.now ?? new Date()).toISOString(), kind: 'negative', solution, session: session || '' };
  if (opts.uncertain) ev.ok = null;
  try {
    return withLogLock(() => {
      const key = eventKey(toCountable(ev));
      const dup = readEvidenceEvents().some((x) => x.weight === undefined && (x.ok === null) === (ev.ok === null) && eventKey(toCountable(x)) === key);
      if (dup) return false;
      appendLine(ev);
      return ev.ok !== null;
    });
  } catch {
    return false; // 증거 기록은 best-effort — 훅을 막지 않는다
  }
}

export interface EvidenceReconcileRow {
  solution: string;
  file: string;
  status: string;
  injected: number;
  stored: number;
  /** 로그 계산값(기준선 포함, 적용 후 값). */
  computed: number;
  /** 이번에 새로 쓸 기준선(없으면 undefined). */
  baseline?: number;
}

/**
 * frontmatter 캐시와 로그 계산값을 맞춘다. 기본은 미리보기(apply=false) — 아무것도 쓰지 않는다.
 *
 * 로그가 생기기 전의 저장값은 세션 단위 중복 제거 없이 부풀어 있다(주입 2회인데 negative 413).
 * 과거 사건은 남아 있지 않으므로 기준선 = min(저장값, injected) 로 자른다 — 세션당 1회 정의에서
 * negative 는 그 해법이 주입된 세션 수를 넘을 수 없고, 주입 세션 수 ≤ injected 이므로 상한이다 [추정 상한].
 * 기준선은 해법당 한 번만 로그에 쓰고, 이후 값은 기준선 + 로그 사건으로만 계산된다.
 */
export function reconcileSolutionEvidence(opts: { apply?: boolean; dir?: string; now?: Date } = {}): EvidenceReconcileRow[] {
  const dir = opts.dir ?? ME_SOLUTIONS;
  const events = readEvidenceEvents();
  const computedNow = solutionEvidenceFromEvents(events);
  const hasBaseline = new Set(events.filter((e) => e.weight !== undefined).map((e) => e.solution));
  const rows: EvidenceReconcileRow[] = [];
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.md')); } catch { return rows; }
  for (const f of files) {
    let fm;
    try { fm = parseFrontmatterOnly(fs.readFileSync(path.join(dir, f), 'utf-8')); } catch { continue; }
    if (!fm?.name || !fm.evidence) continue;
    const stored = Number(fm.evidence.negative) || 0;
    const injected = Number(fm.evidence.injected) || 0;
    let computed = computedNow.get(fm.name)?.negative ?? 0;
    let baseline: number | undefined;
    if (!hasBaseline.has(fm.name) && stored > computed) {
      // 로그에 이미 있는 사건은 저장값에도 반영돼 있으므로 그 몫을 뺀 나머지만 기준선으로 자른다.
      baseline = Math.max(0, Math.min(stored - computed, injected));
      computed += baseline;
    }
    if (computed === stored && !baseline) continue;
    if (baseline === 0) baseline = undefined;
    rows.push({ solution: fm.name, file: f, status: fm.status, injected, stored, computed, ...(baseline ? { baseline } : {}) });
  }
  if (!opts.apply) return rows;
  const t = (opts.now ?? new Date()).toISOString();
  for (const r of rows) {
    if (r.baseline) {
      try {
        withLogLock(() => appendLine({
          t, kind: 'negative', solution: r.solution, session: BASELINE_SESSION, weight: r.baseline, stored: r.stored,
          reason: 'migrate: min(stored - logged, injected)',
        }));
      } catch { continue; }
    }
    mutateSolutionByName(r.solution, (sol) => {
      const ev = sol.frontmatter.evidence as unknown as Record<string, number>;
      if (ev.negative === r.computed) return false;
      ev.negative = r.computed;
      return true;
    });
  }
  return rows;
}
