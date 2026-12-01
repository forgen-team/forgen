/**
 * E2: forgen ui 의 끄기/켜기(toggleRules)가 CLI(suppress-rule/activate-rule)와 같은 판정을 내리는지 —
 * 같은 저장소 상태에서 양쪽을 돌려 결과 분류와 결과 파일(상태·이력의 by)을 비교한다.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Rule } from '../src/store/types.js';

const HOME = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'forgen-toggle-parity-'));
process.env.FORGEN_HOME = HOME;

const { handleSuppressRule, handleActivateRule } = await import('../src/engine/rule-toggle-cli.js');
const { toggleRules } = await import('../src/ui/data.js');
const { decideToggle } = await import('../src/engine/rule-toggle.js');
const { saveRule, loadRule } = await import('../src/store/rule-store.js');

const RULES = path.join(HOME, 'me', 'rules');

function rule(id: string, o: Partial<Rule> = {}): Rule {
  return {
    rule_id: id, category: 'quality', scope: 'me', trigger: 't', policy: `p ${id}`, strength: 'default',
    source: 'explicit_correction', status: 'active', evidence_refs: [], render_key: 'k',
    created_at: '2026-04-01T00:00:00Z', updated_at: '2026-04-01T00:00:00Z', ...o,
  };
}

/** CLI 결과를 UI 결과 분류로 옮긴다. */
async function cliOutcome(to: 'suppressed' | 'active', id: string): Promise<string> {
  const out: string[] = []; const err: string[] = [];
  const log = console.log; const error = console.error; const exit = process.exit;
  let code: number | undefined;
  console.log = (m: unknown) => { out.push(String(m)); };
  console.error = (m: unknown) => { err.push(String(m)); };
  process.exit = ((c?: number) => { code = c; throw new Error('__exit__'); }) as typeof process.exit;
  try { await (to === 'suppressed' ? handleSuppressRule : handleActivateRule)([id]); } catch { /* exit */ } finally {
    console.log = log; console.error = error; process.exit = exit;
  }
  if (code === undefined) return out[0]?.startsWith('✓') ? 'done' : 'already';
  const e = err[0] ?? '';
  if (e.startsWith('No rule found')) return 'not-found';
  if (e.startsWith('Ambiguous')) return 'ambiguous';
  if (e.startsWith('Refusing')) return 'hard';
  if (e.startsWith('Cannot activate')) return 'not-revivable';
  return `exit ${code}`;
}

const SCENARIOS: Array<{ name: string; rules: Rule[]; id: string }> = [
  { name: '켜진 보통', rules: [rule('aaaa0001')], id: 'aaaa0001' },
  { name: '꺼진 보통', rules: [rule('aaaa0001', { status: 'suppressed' })], id: 'aaaa0001' },
  { name: '후보', rules: [rule('aaaa0001', { status: 'candidate' })], id: 'aaaa0001' },
  { name: '켜진 hard', rules: [rule('aaaa0001', { strength: 'hard' })], id: 'aaaa0001' },
  { name: '꺼진 hard', rules: [rule('aaaa0001', { strength: 'hard', status: 'suppressed' })], id: 'aaaa0001' },
  { name: 'removed', rules: [rule('aaaa0001', { status: 'removed' })], id: 'aaaa0001' },
  { name: 'superseded', rules: [rule('aaaa0001', { status: 'superseded' })], id: 'aaaa0001' },
  { name: '없음', rules: [rule('bbbb0001')], id: 'aaaa0001' },
  { name: '모호한 접두사', rules: [rule('aaaa0001'), rule('aaaa0002')], id: 'aaaa' },
  { name: '접두사 하나', rules: [rule('aaaa0001'), rule('bbbb0002')], id: 'aaaa' },
];

const reset = (rules: Rule[]) => { fs.rmSync(RULES, { recursive: true, force: true }); for (const r of rules) saveRule(r); };
const state = (rules: Rule[]) => rules.map((r) => {
  const x = loadRule(r.rule_id);
  return { id: r.rule_id, status: x?.status, hist: (x?.status_history ?? []).map((h) => `${h.from}>${h.to}:${h.by}`) };
});

describe('UI 판정 = CLI 판정', () => {
  for (const to of ['suppressed', 'active'] as const) {
    for (const s of SCENARIOS) {
      it(`${to} · ${s.name}`, async () => {
        reset(s.rules);
        const cli = await cliOutcome(to, s.id);
        const cliState = state(s.rules);
        reset(s.rules);
        const ui = toggleRules([s.id], to)[0].outcome;
        expect(ui).toBe(cli);
        expect(state(s.rules)).toEqual(cliState); // 같은 파일 결과, by 도 'cli' 로 같음
        reset(s.rules);
        expect(decideToggle(s.rules, s.id, to).kind).toBe(ui === 'done' ? 'ok' : ui);
      });
    }
  }
});
