/**
 * 룰 끄기/켜기 판정 — 순수 함수. `forgen suppress-rule`/`activate-rule`(rule-toggle-cli.ts)과 `forgen ui` 가 같이 쓴다.
 *
 * 규칙(바꾸지 않음):
 *   - 접두사 매칭(정확히 같거나 startsWith). 2개 이상이면 모호.
 *   - hard 룰은 끌 수 없다(ADR-002). 켜기는 막지 않는다.
 *   - removed / superseded 룰은 켤 수 없다(룰 파일을 직접 고쳐야 함).
 *   - 이미 그 상태면 아무것도 쓰지 않는다.
 * 출력·종료 코드는 호출자가 정한다. 여기선 판정만.
 */
import type { Rule } from '../store/types.js';

export type ToggleTarget = 'suppressed' | 'active';

export type ToggleDecision =
  | { kind: 'not-found' }
  | { kind: 'ambiguous'; matches: Rule[] }
  | { kind: 'hard'; rule: Rule }
  | { kind: 'already'; rule: Rule }
  | { kind: 'not-revivable'; rule: Rule; status: 'removed' | 'superseded' }
  | { kind: 'ok'; rule: Rule };

export function matchRules(all: readonly Rule[], partial: string): Rule[] {
  return all.filter((r) => r.rule_id === partial || r.rule_id.startsWith(partial));
}

export function decideToggle(all: readonly Rule[], partial: string, to: ToggleTarget): ToggleDecision {
  const matches = matchRules(all, partial);
  if (matches.length === 0) return { kind: 'not-found' };
  if (matches.length > 1) return { kind: 'ambiguous', matches };
  const rule = matches[0];
  if (to === 'suppressed') {
    if (rule.strength === 'hard') return { kind: 'hard', rule };
    if (rule.status === 'suppressed') return { kind: 'already', rule };
    return { kind: 'ok', rule };
  }
  if (rule.status === 'active') return { kind: 'already', rule };
  if (rule.status === 'removed' || rule.status === 'superseded') return { kind: 'not-revivable', rule, status: rule.status };
  return { kind: 'ok', rule };
}

/** status_history 에 남기는 값. by 는 기존 값 'cli' 만 쓴다(rule-recovery-cli 의 offByUser 가 by·reason 을 본다). */
export function toggleReason(to: ToggleTarget, via: 'cli' | 'ui'): { reason: string; by: 'cli' } {
  const base = to === 'suppressed' ? 'user: suppress-rule' : 'user: activate-rule';
  return { reason: via === 'cli' ? base : `${base} (forgen ui)`, by: 'cli' };
}
