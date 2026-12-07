/**
 * 솔루션 검토·출처 정리 (0.8.0 K2·K3).
 *
 *   forgen compound review                     승인 대기열 3분류(승인 권장/직접 판단/남김) + 근거 부족(대기열 밖) 건수
 *   forgen compound review --approve <name...> 승인(묶음 가능)
 *   forgen compound review --approve-recommended  승인 권장 분류 전부 승인(오너가 친 명령으로만)
 *   forgen compound relabel [--apply|--undo]   자동 추출인데 manual 로 표시된 솔루션의 출처 바로잡기(미리보기 기본)
 *
 * 오너 결정(2026-11-25): 검증 승격은 항상 오너 승인. 재관측은 승인 목록에 올리는 조건일 뿐 검증이 아니다.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ME_SOLUTIONS, STATE_DIR } from '../core/paths.js';
import { atomicWriteJSON, safeReadJSON } from '../hooks/shared/atomic-write.js';
import { parseSolutionV3 } from './solution-format.js';
import type { SolutionFrontmatter } from './solution-format.js';
import { mutateSolutionFile } from './solution-writer.js';
import { verifySolution } from './compound-lifecycle.js';
import { isUsableQuote } from './quote-grounding.js';

/**
 * 승인 대기열 진입 최소치: 서로 다른 근거 세션(evidenceSessions) 수.
 * 0.9.12 에서 2 → 3. 실데이터 [실측 2026-12-07, 후보·실험 2,168개]: 세션 0곳 1,616 · 1곳 459 · 2곳 71 · 3곳 이상 22.
 * 2곳은 같은 주제를 이틀 연달아 다룬 우연과 구별이 안 된다(upstream diagnose MIN_FLAGGED=3 과 같은 이유) — 2곳이 대기열 93개 중 71개를 차지해
 * 10분 안에 처리 목표(계획 4-1)를 막았다. 3곳 미만은 대기열 밖이지만 숨기지 않고 "근거 부족(대기열 밖)" 으로 늘 센다.
 */
export const REVIEW_MIN_SESSIONS = 3;
/** 분류별로 보여 줄 대표 개수 기본값(점수순). 나머지는 건수만. */
export const REVIEW_SHOW_PER_CLASS = 10;
/** 러너가 Context 끝에 남기는 출처 표식(auto-compound-runner solutionContext). */
const RUNNER_MARK = /출처: .+ 세션 [0-9a-f]{8} \(\d{4}-\d{2}-\d{2}\), auto-compound/;

interface Item { name: string; file: string; fm: SolutionFrontmatter; context: string }

function readAll(dir = ME_SOLUTIONS): Item[] {
  if (!fs.existsSync(dir)) return [];
  const out: Item[] = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.md'))) {
    const file = path.join(dir, f);
    try {
      if (fs.lstatSync(file).isSymbolicLink()) continue;
      const s = parseSolutionV3(fs.readFileSync(file, 'utf-8'));
      if (s) out.push({ name: s.frontmatter.name, file, fm: s.frontmatter, context: s.context });
    } catch { /* 깨진 파일은 건너뜀 */ }
  }
  return out;
}

/**
 * 대기열 3분류 (upstream ui-review 의 고쳐라/사람에게/남김 대응).
 *  - recommend 승인 권장: 사용자 발화 인용(근거 칸)이 있고 충돌 없음. 근거 칸이 비면 될 수 없다.
 *  - judge     직접 판단 필요: 충돌(부정 근거, 살아 있는 솔루션 대체) 또는 어시스턴트 인용뿐(자기 결론일 수 있음).
 *  - leave     남김: 근거 인용이 하나도 없다 — 볼 것이 없으니 건드리지 않는다. 삭제·강등 아님, 그대로 후보로 남는다.
 */
export type ReviewClass = 'recommend' | 'judge' | 'leave';
export interface ReviewEntry extends Item {
  cls: ReviewClass;
  sessions: number;
  userQuotes: string[];
  assistantQuotes: string[];
  reason: string;
}
export interface ReviewQueue {
  minSessions: number;
  recommend: ReviewEntry[];
  judge: ReviewEntry[];
  leave: ReviewEntry[];
  /** 대기열 밖(후보·실험인데 근거 세션 < 최소치) 건수와 세션 수별 내역. */
  insufficient: number;
  insufficientBySessions: Record<number, number>;
}

const isReviewable = (i: Item): boolean => i.fm.status === 'candidate' || i.fm.status === 'experiment';
const sessionCount = (i: Item): number => new Set(i.fm.evidenceSessions ?? []).size;

export function classifyForReview(i: Item, liveNames: ReadonlySet<string>): ReviewEntry {
  const g = i.fm.grounding ?? [];
  const userQuotes = g.filter((x) => x.kind === 'user' && isUsableQuote(x.quote)).map((x) => x.quote);
  const assistantQuotes = g.filter((x) => x.kind === 'assistant' && isUsableQuote(x.quote)).map((x) => x.quote);
  const base = { ...i, sessions: sessionCount(i), userQuotes, assistantQuotes };
  const negative = i.fm.evidence?.negative ?? 0;
  if (negative > 0) return { ...base, cls: 'judge', reason: `부정 근거 ${negative}건` };
  if (i.fm.supersedes && liveNames.has(i.fm.supersedes)) return { ...base, cls: 'judge', reason: `살아 있는 ${i.fm.supersedes} 를 대체` };
  if (userQuotes.length) return { ...base, cls: 'recommend', reason: `사용자 인용 ${userQuotes.length}개 · 충돌 없음` };
  if (assistantQuotes.length) return { ...base, cls: 'judge', reason: '어시스턴트 인용뿐(자기 결론일 수 있음)' };
  return { ...base, cls: 'leave', reason: '근거 인용 없음' };
}

const byScore = (a: ReviewEntry, b: ReviewEntry): number =>
  b.sessions - a.sessions || b.userQuotes.length - a.userQuotes.length || a.name.localeCompare(b.name);

/** 읽기만 한다. 파일을 고치지 않는다. */
export function buildReviewQueue(dir = ME_SOLUTIONS, minSessions = REVIEW_MIN_SESSIONS): ReviewQueue {
  const all = readAll(dir);
  const liveNames = new Set(all.filter((i) => i.fm.status !== 'retired').map((i) => i.name));
  const q: ReviewQueue = { minSessions, recommend: [], judge: [], leave: [], insufficient: 0, insufficientBySessions: {} };
  for (const i of all) {
    if (!isReviewable(i)) continue;
    const n = sessionCount(i);
    if (n < minSessions) {
      q.insufficient++;
      q.insufficientBySessions[n] = (q.insufficientBySessions[n] ?? 0) + 1;
      continue;
    }
    const e = classifyForReview(i, liveNames);
    q[e.cls].push(e);
  }
  q.recommend.sort(byScore); q.judge.sort(byScore); q.leave.sort(byScore);
  return q;
}

export function reviewQueueSize(q: ReviewQueue): number {
  return q.recommend.length + q.judge.length + q.leave.length;
}

export interface ReviewCounts { recommend: number; judge: number; leave: number; insufficient: number }

/** 건수는 목록 길이에서만 나온다. */
export function reviewCounts(q: ReviewQueue): ReviewCounts {
  return { recommend: q.recommend.length, judge: q.judge.length, leave: q.leave.length, insufficient: q.insufficient };
}

/** 맨 위 요약 한 줄. */
export function reviewSummaryLine(c: ReviewCounts): string {
  return `승인 대기: 승인 권장 ${c.recommend} · 직접 판단 ${c.judge} · 남김 ${c.leave} · 근거 부족(대기열 밖) ${c.insufficient}`;
}

const CLASS_TITLE: Record<ReviewClass, string> = {
  recommend: '승인 권장 — 사용자 인용 있음, 충돌 없음',
  judge: '직접 판단 필요 — 충돌이 있거나 근거가 어시스턴트 말뿐',
  leave: '남김 — 근거 인용 없음. 건드리지 않습니다(삭제 아님)',
};

/** CLI·MCP 공용 본문. perClass 개수만 이름을 보이고 나머지는 건수만. */
export function formatReviewQueue(q: ReviewQueue, opts: { perClass?: number; quotes?: boolean } = {}): string[] {
  const per = opts.perClass ?? REVIEW_SHOW_PER_CLASS;
  const lines = [reviewSummaryLine(reviewCounts(q))];
  const detail = Object.entries(q.insufficientBySessions).sort(([a], [b]) => Number(a) - Number(b))
    .map(([n, c]) => `세션 ${n}곳 ${c}`).join(' · ');
  lines.push(`  (대기열 기준: 서로 다른 근거 세션 ${q.minSessions}곳 이상. 근거 부족 내역: ${detail || '없음'})`);
  for (const cls of ['recommend', 'judge', 'leave'] as const) {
    const list = q[cls];
    if (!list.length) continue;
    lines.push('', `[${CLASS_TITLE[cls]}] ${list.length}개`);
    for (const e of list.slice(0, per)) {
      lines.push(`  ${e.name}  [${e.fm.status}, 세션 ${e.sessions}곳] ${e.reason}`);
      if (opts.quotes === false) continue;
      const q1 = e.userQuotes.at(-1) ?? e.assistantQuotes.at(-1);
      if (q1) lines.push(`      근거(${e.userQuotes.length ? '사용자' : '어시스턴트'}): "${q1.slice(0, 120)}"`);
    }
    if (list.length > per) lines.push(`  … 외 ${list.length - per}개`);
  }
  return lines;
}

/** 승인 대기열(3분류 합). 근거 세션이 최소치 이상인 후보·실험. 부정 근거가 있어도 숨기지 않고 '직접 판단' 으로 둔다. */
export function pendingReview(dir = ME_SOLUTIONS): ReviewEntry[] {
  const q = buildReviewQueue(dir);
  return [...q.recommend, ...q.judge, ...q.leave];
}

/** 서로 다른 근거 세션이 최소치 이상인 솔루션 수(상태 무관, 은퇴 제외). */
export function reobservedCount(dir = ME_SOLUTIONS): number {
  return readAll(dir).filter((i) => i.fm.status !== 'retired' && sessionCount(i) >= REVIEW_MIN_SESSIONS).length;
}

export function relabelPlan(dir = ME_SOLUTIONS): Item[] {
  return readAll(dir).filter((i) => i.fm.extractedBy === 'manual' && RUNNER_MARK.test(i.context));
}

function approveNames(names: string[], queued: ReadonlySet<string>): void {
  for (const n of names) {
    if (!queued.has(n)) console.log(`  ─ ${n}: 승인 대기열에 없음(근거 세션 ${REVIEW_MIN_SESSIONS}곳 미만이거나 이미 검증됨). 그래도 올리려면 forgen compound --verify ${n}`);
    else console.log(verifySolution(n) ? `  ✓ ${n} → verified` : `  ✗ ${n}: 승인 실패`);
  }
}

export function handleReview(args: string[]): void {
  const q = buildReviewQueue();
  if (args.includes('--approve-recommended')) {
    // 오너가 직접 친 명령으로만 승격한다(K2). 승인 권장 분류만, 지금 보이는 목록 그대로.
    if (!q.recommend.length) { console.log('\n  승인 권장 0개 — 승인할 것이 없습니다.\n'); return; }
    approveNames(q.recommend.map((e) => e.name), new Set(q.recommend.map((e) => e.name)));
    return;
  }
  const ai = args.indexOf('--approve');
  if (ai >= 0) {
    const names = args.slice(ai + 1).filter((a) => !a.startsWith('--'));
    if (!names.length) { console.log('  Usage: forgen compound review --approve <name...>'); process.exitCode = 1; return; }
    approveNames(names, new Set(pendingReview().map((i) => i.name)));
    return;
  }
  const all = args.includes('--all');
  console.log('');
  for (const l of formatReviewQueue(q, { perClass: all ? Number.MAX_SAFE_INTEGER : REVIEW_SHOW_PER_CLASS })) console.log(`  ${l}`);
  if (!reviewQueueSize(q)) { console.log(`\n  대기열이 비었습니다 (서로 다른 세션 ${q.minSessions}곳 이상에서 다시 나온 후보만 오릅니다).\n`); return; }
  console.log('\n  자주 나왔다는 뜻이지 맞다는 뜻은 아닙니다. 승인한 것만 verified 가 됩니다.');
  console.log('  승인: forgen compound review --approve <name...>   승인 권장 전부: --approve-recommended   전체 목록: --all\n');
}

const RELABEL_LOG = path.join(STATE_DIR, 'solution-relabel-last.json');

export function handleRelabel(args: string[]): void {
  if (args.includes('--undo')) {
    const last = safeReadJSON<{ names?: string[] } | null>(RELABEL_LOG, null);
    const names = new Set(last?.names ?? []);
    let n = 0;
    for (const i of readAll()) {
      if (!names.has(i.name)) continue;
      if (mutateSolutionFile(i.file, (s) => { if (s.frontmatter.extractedBy !== 'auto') return false; s.frontmatter.extractedBy = 'manual'; return true; }, { touchUpdated: false })) n++;
    }
    console.log(`\n  ✓ 마지막 relabel 되돌림: ${n}개를 manual 로.\n`);
    return;
  }
  const plan = relabelPlan();
  if (!args.includes('--apply')) {
    console.log(`\n  자동 추출인데 사람이 쓴 것(manual)으로 표시된 솔루션: ${plan.length}개 (Context 의 auto-compound 출처 표식으로 판정)`);
    console.log('  바꾸면 자동 추출 전용 정리 규칙(습관 로그 판정, rollback)의 대상이 됩니다.');
    for (const i of plan.slice(0, 15)) console.log(`    ${i.name}`);
    if (plan.length) console.log(`\n  적용: forgen compound relabel --apply\n`);
    return;
  }
  const changed: string[] = [];
  for (const i of plan) {
    if (mutateSolutionFile(i.file, (s) => { if (s.frontmatter.extractedBy !== 'manual') return false; s.frontmatter.extractedBy = 'auto'; return true; }, { touchUpdated: false })) changed.push(i.name);
  }
  atomicWriteJSON(RELABEL_LOG, { at: new Date().toISOString(), names: changed }, { pretty: true });
  console.log(`\n  ✓ ${changed.length}개 솔루션의 출처를 auto 로 바로잡았습니다. 되돌리기: forgen compound relabel --undo\n`);
}
