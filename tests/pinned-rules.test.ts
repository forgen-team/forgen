/**
 * 필수 규칙 전달 이중화 — 고정 규칙 블록(~/.claude/rules/forgen-pinned.md).
 * 모든 경로는 임시 폴더로 넘긴다(실제 ~/.claude·~/.forgen 을 쓰지 않음).
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
  PIN_BEGIN, PIN_END, addPin, applySync, checkPinnedBlock, countRecurrenceByRule, loadPins, parseBlock,
  pinCandidates, pinnedFilePath, planSync, refreshPinnedBlockIfPresent, removePin, renderBlock, upsertBlock,
} from '../src/core/pinned-rules.js';
import type { Rule } from '../src/store/types.js';

function rule(id: string, policy: string, status: Rule['status'] = 'active', projects?: string[]): Rule {
  return { rule_id: id, policy, status, projects } as unknown as Rule;
}

let tmp: string;
let home: string;
let pinsFile: string;
let rules: Map<string, Rule>;
const deps = () => ({ home, pinsFile, getRule: (id: string) => rules.get(id) ?? null });
const target = () => pinnedFilePath(home);

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pinned-rules-'));
  home = path.join(tmp, 'home');
  pinsFile = path.join(tmp, 'forgen', 'me', 'pinned-rules.json');
  rules = new Map([
    ['rule-ko', rule('rule-ko', '사용자에게 보이는 모든 답변은 한국어로 쓴다.')],
    ['rule-ask', rule('rule-ask', '되돌리기 어려운 작업은\n먼저 묻는다 <!-- x -->')],
  ]);
});
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('pin / unpin', () => {
  it('고정·해제가 목록 파일에 반영되고, 같은 고정을 두 번 해도 하나만 남는다', () => {
    expect(addPin('rule-ko', pinsFile)).toBe(true);
    expect(addPin('rule-ko', pinsFile)).toBe(false);
    expect(addPin('rule-ask', pinsFile)).toBe(true);
    expect(loadPins(pinsFile).map((p) => p.rule_id)).toEqual(['rule-ko', 'rule-ask']);
    expect(removePin('rule-ko', pinsFile)).toBe(true);
    expect(removePin('rule-ko', pinsFile)).toBe(false);
    expect(loadPins(pinsFile).map((p) => p.rule_id)).toEqual(['rule-ask']);
  });

  it('pin 은 규칙 파일(~/.claude/rules)을 쓰지 않는다', () => {
    addPin('rule-ko', pinsFile);
    expect(fs.existsSync(target())).toBe(false);
  });
});

describe('블록 upsert', () => {
  it('dry-run(planSync)은 파일을 쓰지 않는다', () => {
    addPin('rule-ko', pinsFile);
    const plan = planSync(deps());
    expect(plan.changed).toBe(true);
    expect(plan.after).toContain('한국어로 쓴다');
    expect(fs.existsSync(target())).toBe(false);
  });

  it('블록 밖 내용을 그대로 두고, 여러 번 돌려도 결과가 같다(멱등)', () => {
    const outside = '# 내 규칙\n\n- 직접 쓴 줄\n';
    const tail = '\n## 뒤에 쓴 절\n- 뒤 내용\n';
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    fs.writeFileSync(target(), outside);
    addPin('rule-ko', pinsFile);
    expect(applySync(planSync(deps()))).toBe(true);
    // 사용자가 블록 뒤에 내용을 더 씀
    fs.appendFileSync(target(), tail);
    addPin('rule-ask', pinsFile);
    expect(applySync(planSync(deps()))).toBe(true);
    const once = fs.readFileSync(target(), 'utf-8');
    expect(once.startsWith(outside)).toBe(true);
    expect(once.endsWith(tail)).toBe(true);
    // 다시 돌려도 바뀌지 않는다
    const again = planSync(deps());
    expect(again.changed).toBe(false);
    expect(applySync(again)).toBe(false);
    expect(fs.readFileSync(target(), 'utf-8')).toBe(once);
    expect(upsertBlock(once, renderBlock([rules.get('rule-ko') as Rule, rules.get('rule-ask') as Rule]))).toBe(once);
  });

  it('줄바꿈·HTML 주석이 든 문장도 한 줄로 들어가 블록을 깨지 않는다', () => {
    const content = upsertBlock(null, renderBlock([rules.get('rule-ask') as Rule])) as string;
    const st = parseBlock(content);
    expect(st.kind).toBe('ok');
    if (st.kind === 'ok') expect(st.ruleIds).toEqual(['rule-ask']);
    expect(content).toContain('- 되돌리기 어려운 작업은 먼저 묻는다');
  });

  it('은퇴(removed)한 고정 규칙은 블록에서 빠진다', () => {
    addPin('rule-ko', pinsFile);
    addPin('rule-ask', pinsFile);
    applySync(planSync(deps()));
    rules.set('rule-ask', rule('rule-ask', '되돌리기 어려운 작업은 먼저 묻는다', 'removed'));
    const plan = planSync(deps());
    expect(plan.excluded).toEqual([{ rule_id: 'rule-ask', why: '상태 removed' }]);
    applySync(plan);
    const st = parseBlock(fs.readFileSync(target(), 'utf-8'));
    expect(st.kind === 'ok' && st.ruleIds).toEqual(['rule-ko']);
  });

  it('손상된 블록(표시줄 하나 없음)이면 쓰지 않는다', () => {
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    const broken = `앞\n${PIN_BEGIN}\n- 옛 줄\n뒤\n`;
    fs.writeFileSync(target(), broken);
    addPin('rule-ko', pinsFile);
    const plan = planSync(deps());
    expect(plan.corrupt).toBeTruthy();
    expect(applySync(plan)).toBe(false);
    expect(fs.readFileSync(target(), 'utf-8')).toBe(broken);
    expect(parseBlock(`${PIN_END}\n${PIN_BEGIN}`).kind).toBe('corrupt');
    expect(parseBlock(`${PIN_BEGIN}${PIN_END}${PIN_BEGIN}${PIN_END}`).kind).toBe('corrupt');
  });

  it('고정이 없고 파일도 없으면 아무것도 만들지 않는다', () => {
    const plan = planSync(deps());
    expect(plan.changed).toBe(false);
    expect(applySync(plan)).toBe(false);
    expect(fs.existsSync(target())).toBe(false);
  });
});

describe('SessionStart 갱신', () => {
  it('블록이 없는 파일·없는 파일은 만들거나 고치지 않는다', () => {
    addPin('rule-ko', pinsFile);
    expect(refreshPinnedBlockIfPresent(deps())).toBe(false);
    expect(fs.existsSync(target())).toBe(false);
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    fs.writeFileSync(target(), '직접 쓴 파일\n');
    expect(refreshPinnedBlockIfPresent(deps())).toBe(false);
    expect(fs.readFileSync(target(), 'utf-8')).toBe('직접 쓴 파일\n');
  });

  it('블록이 있으면 본문 변경·은퇴를 반영한다', () => {
    addPin('rule-ko', pinsFile);
    applySync(planSync(deps()));
    rules.set('rule-ko', rule('rule-ko', '모든 답변은 예외 없이 한국어로 쓴다.'));
    expect(refreshPinnedBlockIfPresent(deps())).toBe(true);
    expect(fs.readFileSync(target(), 'utf-8')).toContain('예외 없이 한국어로');
    expect(refreshPinnedBlockIfPresent(deps())).toBe(false);
  });
});

describe('doctor 검사', () => {
  const failing = () => checkPinnedBlock(deps()).filter((c) => !c.ok && !c.info);

  it('고정이 없으면 정보만 낸다', () => {
    const cs = checkPinnedBlock(deps());
    expect(cs).toHaveLength(1);
    expect(cs[0].info).toBe(true);
  });

  it('고정했는데 블록이 없으면 실패하고 고치는 방법을 준다', () => {
    addPin('rule-ko', pinsFile);
    const f = failing();
    expect(f).toHaveLength(1);
    expect(f[0].label).toContain('블록 없음');
    expect(f[0].hint).toContain('forgen rule pins --write');
  });

  it('블록에 빠진 고정 규칙을 찾는다', () => {
    addPin('rule-ko', pinsFile);
    applySync(planSync(deps()));
    addPin('rule-ask', pinsFile);
    expect(failing().map((c) => c.label).join('\n')).toContain('블록에 빠짐 (rule-ask');
  });

  it('은퇴했거나 해제된 규칙이 블록에 남은 것을 찾는다', () => {
    addPin('rule-ko', pinsFile);
    addPin('rule-ask', pinsFile);
    applySync(planSync(deps()));
    rules.set('rule-ask', rule('rule-ask', 'x', 'removed'));
    expect(failing().map((c) => c.label).join('\n')).toContain('블록에 남음 (rule-ask');
    applySync(planSync(deps()));
    expect(failing()).toEqual([]);
  });

  it('블록 손상을 찾는다', () => {
    fs.mkdirSync(path.dirname(target()), { recursive: true });
    fs.writeFileSync(target(), `${PIN_BEGIN}\n`);
    addPin('rule-ko', pinsFile);
    const f = failing();
    expect(f).toHaveLength(1);
    expect(f[0].label).toContain('손상');
  });

  it('문장이 바뀐 블록을 찾는다', () => {
    addPin('rule-ko', pinsFile);
    applySync(planSync(deps()));
    expect(failing()).toEqual([]);
    rules.set('rule-ko', rule('rule-ko', '바뀐 문장'));
    expect(failing().map((c) => c.label)).toContain('블록의 규칙 문장이 현재 룰과 다름');
  });
});

describe('고정 후보(제안만)', () => {
  it('재발 3번 이상인 룰만, 이미 고정한 것은 빼고, 활성/은퇴로 나눈다', () => {
    const items = [
      ...Array(4).fill({ branch: 'not-loaded', match: { ruleId: 'rule-ko' } }),
      ...Array(3).fill({ branch: 'ignored', match: { ruleId: 'rule-old' } }),
      ...Array(2).fill({ branch: 'ignored', match: { ruleId: 'rule-ask' } }),
      ...Array(5).fill({ branch: 'unwritten-repeat', match: { ruleId: 'rule-ask' } }),
    ];
    rules.set('rule-old', rule('rule-old', '옛 룰', 'removed'));
    const counts = countRecurrenceByRule(items);
    expect(counts.get('rule-ask')).toBe(2);
    const c = pinCandidates(counts, { getRule: (id) => rules.get(id) ?? null });
    expect(c.active.map((x) => [x.rule_id, x.count])).toEqual([['rule-ko', 4]]);
    expect(c.retired.map((x) => x.rule_id)).toEqual(['rule-old']);
    expect(pinCandidates(counts, { getRule: (id) => rules.get(id) ?? null, pinned: new Set(['rule-ko']) }).active).toEqual([]);
  });
});
