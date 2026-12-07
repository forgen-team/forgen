/**
 * 0.9.12 4-1: 승인 대기열 근거 최소치 게이트 + 3분류(승인 권장/직접 판단/남김) + 요약 한 줄.
 * 임시 폴더에서만 돈다. 실제 ~/.forgen 은 건드리지 않는다.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  REVIEW_MIN_SESSIONS, buildReviewQueue, formatReviewQueue, pendingReview, reviewCounts, reviewSummaryLine,
} from '../src/engine/solution-review.js';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forgen-rq-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const USER_Q = '실데이터에 바로 돌리지 말고 복사본에서 먼저 해 줘';
const ASSIST_Q = '복사본에서 돌린 결과를 원본과 비교했습니다';

function sol(name: string, o: {
  status?: string; sessions?: number; negative?: number; supersedes?: string | null;
  grounding?: Array<{ kind: 'user' | 'assistant'; quote: string }>;
} = {}): string {
  const sessions = Array.from({ length: o.sessions ?? 0 }, (_, i) => `"s${i}"`).join(', ');
  const g = (o.grounding ?? []).map((x) => `  - kind: "${x.kind}"\n    quote: "${x.quote}"`).join('\n');
  const text = `---\nname: "${name}"\nversion: 1\nstatus: "${o.status ?? 'candidate'}"\nconfidence: 0.5\ntype: "pattern"\nscope: "me"\ntags: ["a"]\nidentifiers: []\nevidence:\n  injected: 0\n  reflected: 0\n  negative: ${o.negative ?? 0}\n  sessions: 0\n  reExtracted: 0\ncreated: "2026-11-01"\nupdated: "2026-11-01"\nsupersedes: ${o.supersedes ? `"${o.supersedes}"` : 'null'}\nextractedBy: "auto"\n${o.sessions ? `evidenceSessions: [${sessions}]\n` : ''}${g ? `grounding:\n${g}\n` : ''}---\n\n## Context\nc\n\n## Content\nbody\n`;
  const file = path.join(dir, `${name}.md`);
  fs.writeFileSync(file, text);
  return file;
}

describe('근거 최소치 게이트', () => {
  it('최소치는 3', () => expect(REVIEW_MIN_SESSIONS).toBe(3));

  it('세션이 최소치 미만이면 대기열 밖이지만 건수는 세션 수별로 공개된다', () => {
    sol('zero');
    sol('one', { sessions: 1, grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('two', { sessions: 2, grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('three', { sessions: 3, grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('gone', { status: 'retired', sessions: 1 });
    sol('ok', { status: 'verified', sessions: 5 });
    const q = buildReviewQueue(dir);
    expect(pendingReview(dir).map((e) => e.name)).toEqual(['three']);
    expect(q.insufficient).toBe(3);
    expect(q.insufficientBySessions).toEqual({ 0: 1, 1: 1, 2: 1 });
    const out = formatReviewQueue(q).join('\n');
    expect(out).toContain('근거 부족(대기열 밖) 3');
    expect(out).toContain('세션 0곳 1 · 세션 1곳 1 · 세션 2곳 1');
    expect(out).not.toContain('  two ');
  });

  it('세션 ID 가 중복이면 한 곳으로 센다', () => {
    const f = sol('dup', { sessions: 3, grounding: [{ kind: 'user', quote: USER_Q }] });
    fs.writeFileSync(f, fs.readFileSync(f, 'utf-8').replace('["s0", "s1", "s2"]', '["s0", "s0", "s1"]'));
    expect(buildReviewQueue(dir).insufficient).toBe(1);
  });
});

describe('3분류', () => {
  it('근거 칸(사용자 인용)이 비면 승인 권장이 될 수 없다', () => {
    sol('no-quote', { sessions: 4 });
    sol('assistant-only', { sessions: 4, grounding: [{ kind: 'assistant', quote: ASSIST_Q }] });
    sol('too-short', { sessions: 4, grounding: [{ kind: 'user', quote: '응 그래' }] });
    sol('blank', { sessions: 4, grounding: [{ kind: 'user', quote: '   ' }] });
    const q = buildReviewQueue(dir);
    expect(q.recommend).toHaveLength(0);
    expect(q.judge.map((e) => e.name)).toEqual(['assistant-only']);
    expect(q.leave.map((e) => e.name).sort()).toEqual(['blank', 'no-quote', 'too-short']);
    for (const e of [...q.judge, ...q.leave]) expect(e.userQuotes).toHaveLength(0);
  });

  it('사용자 인용 + 충돌 없음 → 승인 권장. 모든 승인 권장은 사용자 인용이 있다', () => {
    sol('good', { sessions: 3, grounding: [{ kind: 'user', quote: USER_Q }, { kind: 'assistant', quote: ASSIST_Q }] });
    const q = buildReviewQueue(dir);
    expect(q.recommend.map((e) => e.name)).toEqual(['good']);
    for (const e of q.recommend) expect(e.userQuotes.length).toBeGreaterThan(0);
  });

  it('충돌(부정 근거, 살아 있는 솔루션 대체)은 사용자 인용이 있어도 직접 판단 — 숨기지 않는다', () => {
    sol('neg', { sessions: 3, negative: 1, grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('old-one', { status: 'verified' });
    sol('replacer', { sessions: 3, supersedes: 'old-one', grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('replaces-retired', { sessions: 3, supersedes: 'dead', grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('dead', { status: 'retired' });
    const q = buildReviewQueue(dir);
    expect(q.judge.map((e) => e.name).sort()).toEqual(['neg', 'replacer']);
    expect(q.judge.find((e) => e.name === 'neg')!.reason).toContain('부정 근거 1건');
    expect(q.recommend.map((e) => e.name)).toEqual(['replaces-retired']);
  });

  it('요약 줄 숫자 = 각 목록 길이, 대기열 합 = pendingReview', () => {
    for (let i = 0; i < 4; i++) sol(`r${i}`, { sessions: 3 + i, grounding: [{ kind: 'user', quote: USER_Q }] });
    for (let i = 0; i < 2; i++) sol(`j${i}`, { sessions: 3, grounding: [{ kind: 'assistant', quote: ASSIST_Q }] });
    for (let i = 0; i < 3; i++) sol(`l${i}`, { sessions: 3 });
    for (let i = 0; i < 5; i++) sol(`x${i}`, { sessions: i % 3 });
    const q = buildReviewQueue(dir);
    const line = formatReviewQueue(q)[0];
    expect(line).toBe(reviewSummaryLine(reviewCounts(q)));
    const nums = line.match(/\d+/g)!.map(Number);
    expect(nums).toEqual([q.recommend.length, q.judge.length, q.leave.length, q.insufficient]);
    expect(nums).toEqual([4, 2, 3, 5]);
    expect(nums[0] + nums[1] + nums[2]).toBe(pendingReview(dir).length);
    expect(Object.values(q.insufficientBySessions).reduce((a, b) => a + b, 0)).toBe(q.insufficient);
    // 점수순: 세션 많은 것이 먼저
    expect(q.recommend.map((e) => e.name)).toEqual(['r3', 'r2', 'r1', 'r0']);
  });

  it('분류별 표시는 perClass 개로 자르고 나머지는 건수로', () => {
    for (let i = 0; i < 5; i++) sol(`r${i}`, { sessions: 3, grounding: [{ kind: 'user', quote: USER_Q }] });
    const out = formatReviewQueue(buildReviewQueue(dir), { perClass: 3 }).join('\n');
    expect(out).toContain('… 외 2개');
    expect(out).toContain('근거(사용자)');
  });
});

describe('남김·분류는 아무것도 바꾸지 않는다', () => {
  it('대기열을 만들고 보여 줘도 파일 내용·mtime·목록이 그대로', () => {
    sol('l0', { sessions: 3 });
    sol('l1', { sessions: 5, status: 'experiment' });
    sol('r0', { sessions: 3, grounding: [{ kind: 'user', quote: USER_Q }] });
    sol('x0', { sessions: 1 });
    const past = new Date('2026-01-01T00:00:00Z');
    for (const f of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, f), past, past);
    const snap = () => fs.readdirSync(dir).sort().map((f) => {
      const p = path.join(dir, f);
      return [f, fs.readFileSync(p, 'utf-8'), fs.statSync(p).mtimeMs];
    });
    const before = snap();
    const q = buildReviewQueue(dir);
    formatReviewQueue(q, { perClass: 100 });
    pendingReview(dir);
    expect(q.leave.map((e) => e.name).sort()).toEqual(['l0', 'l1']);
    expect(snap()).toEqual(before);
  });
});
