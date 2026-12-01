/**
 * E2 회귀: suppress-rule / activate-rule 의 출력(stdout·stderr 각 줄)과 종료 코드를 바이트 단위로 고정한다.
 * 판정을 순수 함수(src/engine/rule-toggle.ts)로 뽑은 뒤에도 CLI 가 한 글자도 바뀌지 않았음을 증명하는 용도.
 */
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Rule } from '../src/store/types.js';

const HOME = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'forgen-toggle-out-'));
process.env.FORGEN_HOME = HOME;

const { handleSuppressRule, handleActivateRule } = await import('../src/engine/rule-toggle-cli.js');
const { saveRule, loadRule } = await import('../src/store/rule-store.js');

function rule(id: string, o: Partial<Rule> = {}): Rule {
  return {
    rule_id: id, category: 'quality', scope: 'me', trigger: 't',
    policy: 'P'.repeat(100), strength: 'default', source: 'explicit_correction', status: 'active',
    evidence_refs: [], render_key: 'k', created_at: '2026-04-01T00:00:00Z', updated_at: '2026-04-01T00:00:00Z', ...o,
  };
}

interface Run { out: string[]; err: string[]; exit: number | undefined }

async function run(fn: () => Promise<void>): Promise<Run> {
  const r: Run = { out: [], err: [], exit: undefined };
  const log = console.log; const error = console.error; const exit = process.exit;
  console.log = (...a: unknown[]) => { r.out.push(a.map(String).join(' ')); };
  console.error = (...a: unknown[]) => { r.err.push(a.map(String).join(' ')); };
  process.exit = ((code?: number) => { r.exit = code; throw new Error('__exit__'); }) as typeof process.exit;
  try { await fn(); } catch (e) { if ((e as Error).message !== '__exit__') throw e; } finally {
    console.log = log; console.error = error; process.exit = exit;
  }
  return r;
}

const rulesDir = () => path.join(HOME, 'me', 'rules');

beforeAll(() => { fs.mkdirSync(HOME, { recursive: true }); });
beforeEach(() => { fs.rmSync(rulesDir(), { recursive: true, force: true }); });

describe('suppress-rule 출력 고정', () => {
  it('인자 없음 → 사용법, exit 2', async () => {
    expect(await run(() => handleSuppressRule([]))).toEqual({ out: [], err: ['Usage: forgen suppress-rule <rule_id | prefix>'], exit: 2 });
  });
  it('없음 → exit 1', async () => {
    expect(await run(() => handleSuppressRule(['zzz']))).toEqual({ out: [], err: ['No rule found matching "zzz". Try `forgen inspect rules`.'], exit: 1 });
  });
  it('모호한 접두사 → 목록, exit 1', async () => {
    saveRule(rule('abcd1111', { strength: 'strong', policy: 'x'.repeat(70) }));
    saveRule(rule('abcd2222'));
    const r = await run(() => handleSuppressRule(['abcd']));
    expect(r.exit).toBe(1);
    expect(r.out).toEqual([]);
    expect(r.err[0]).toBe('Ambiguous prefix "abcd" — 2 rules match:');
    expect(r.err.slice(1, 3).sort()).toEqual([`  abcd1111  [strong]  ${'x'.repeat(60)}`, `  abcd2222  [default]  ${'P'.repeat(60)}`].sort());
    expect(r.err[3]).toBe('Use a longer prefix or the full rule_id.');
    expect(r.err).toHaveLength(4);
  });
  it('hard → 거부, exit 1, 상태 그대로', async () => {
    saveRule(rule('hard0001', { strength: 'hard' }));
    expect(await run(() => handleSuppressRule(['hard']))).toEqual({
      out: [],
      err: ['Refusing to suppress hard rule "hard0001" (ADR-002 immutability).', '  Hard rules require explicit removal from the rule source file.'],
      exit: 1,
    });
    expect(loadRule('hard0001')?.status).toBe('active');
  });
  it('이미 꺼짐 → 안내, 종료 코드 없음', async () => {
    saveRule(rule('sup00001', { status: 'suppressed' }));
    expect(await run(() => handleSuppressRule(['sup0']))).toEqual({ out: ['Rule sup00001 is already suppressed.'], err: [], exit: undefined });
  });
  it('성공 → 3줄, by=cli, reason 그대로', async () => {
    saveRule(rule('ok000001'));
    expect(await run(() => handleSuppressRule(['ok00']))).toEqual({
      out: ['✓ Suppressed rule ok000001', `  Policy: ${'P'.repeat(80)}`, '  Re-activate with: forgen activate-rule ok000001'],
      err: [], exit: undefined,
    });
    const h = loadRule('ok000001')?.status_history?.at(-1);
    expect(h).toMatchObject({ from: 'active', to: 'suppressed', reason: 'user: suppress-rule', by: 'cli' });
  });
  it('정확한 id 가 다른 id 의 접두사여도 둘 다 걸리면 모호(기존 동작)', async () => {
    saveRule(rule('same'));
    saveRule(rule('same-longer'));
    const r = await run(() => handleSuppressRule(['same']));
    expect(r.exit).toBe(1);
    expect(r.err[0]).toBe('Ambiguous prefix "same" — 2 rules match:');
  });
});

describe('activate-rule 출력 고정', () => {
  it('인자 없음 → 사용법, exit 2', async () => {
    expect(await run(() => handleActivateRule([]))).toEqual({ out: [], err: ['Usage: forgen activate-rule <rule_id | prefix>'], exit: 2 });
  });
  it('없음 → exit 1', async () => {
    expect(await run(() => handleActivateRule(['zzz']))).toEqual({ out: [], err: ['No rule found matching "zzz".'], exit: 1 });
  });
  it('모호 → 한 줄, exit 1', async () => {
    saveRule(rule('abcd1111')); saveRule(rule('abcd2222'));
    expect(await run(() => handleActivateRule(['abcd']))).toEqual({ out: [], err: ['Ambiguous prefix "abcd" — 2 rules. Use longer prefix.'], exit: 1 });
  });
  it('이미 켜짐', async () => {
    saveRule(rule('act00001'));
    expect(await run(() => handleActivateRule(['act0']))).toEqual({ out: ['Rule act00001 is already active.'], err: [], exit: undefined });
  });
  it.each(['removed', 'superseded'] as const)('%s → 거부, exit 1', async (status) => {
    saveRule(rule('gone0001', { status }));
    expect(await run(() => handleActivateRule(['gone']))).toEqual({ out: [], err: [`Cannot activate rule with status=${status}. Edit the rule file directly.`], exit: 1 });
    expect(loadRule('gone0001')?.status).toBe(status);
  });
  it('hard 룰도 켜기는 허용(기존 동작)', async () => {
    saveRule(rule('hardoff1', { strength: 'hard', status: 'suppressed' }));
    const r = await run(() => handleActivateRule(['hardoff1']));
    expect(r.out[0]).toBe('✓ Activated rule hardoff1');
    expect(loadRule('hardoff1')?.status).toBe('active');
  });
  it('성공 → 2줄, by=cli', async () => {
    saveRule(rule('on000001', { status: 'suppressed' }));
    expect(await run(() => handleActivateRule(['on00']))).toEqual({ out: ['✓ Activated rule on000001', `  Policy: ${'P'.repeat(80)}`], err: [], exit: undefined });
    expect(loadRule('on000001')?.status_history?.at(-1)).toMatchObject({ from: 'suppressed', to: 'active', reason: 'user: activate-rule', by: 'cli' });
  });
});
