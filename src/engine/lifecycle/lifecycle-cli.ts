/**
 * CLI handler for `forgen lifecycle-scan`.
 *
 * 전체 lifecycle 트리거(T1~T5 + Meta) 를 쓴 집계 데이터 기반으로 실행.
 * default dry-run, --apply 시 rule 파일에 상태 전이 반영.
 */

import { filterNewT5Events, recentT5PairKeys } from './t5-hygiene.js';
import * as path from 'node:path';
import { loadAllRules, saveRule, syncRuleCounters } from '../../store/rule-store.js';
import { STATE_DIR } from '../../core/paths.js';
import { enforceability } from '../rule-detectability.js';
import { collectSignals, ruleCountersFromLog, passCountsByRule, readViolationsWindow, isConfirmedBypass, isSyntheticEntry } from './signals.js';
import { detect as detectT2 } from './trigger-t2-violation.js';
import { detect as detectT3 } from './trigger-t3-bypass.js';
import { detect as detectT4 } from './trigger-t4-decay.js';
import { detect as detectT5 } from './trigger-t5-conflict.js';
import {
  scanDriftForDemotion,
  applyDemotion,
  scanSignalsForPromotion,
  applyPromotion,
  readDriftEntries,
  appendLifecycleEvents,
} from './meta-reclassifier.js';
import { foldEvents } from './orchestrator.js';
import type { LifecycleEvent, RuleSignals } from './types.js';

const LIFECYCLE_DIR = path.join(STATE_DIR, 'lifecycle');

export async function handleLifecycleScan(args: string[]): Promise<void> {
  const apply = args.includes('--apply');
  const now = Date.now();

  const rules = loadAllRules();
  if (rules.length === 0) {
    console.log('\n  No rules in ~/.forgen/me/rules. Nothing to scan.\n');
    return;
  }

  // 현재 파일 + 30일 창 안의 회전본 (rotateIfBig 직후에도 창 기록이 사라지지 않게).
  const violations = readViolationsWindow(30, now);
  // ADR-017 D1: bypass.jsonl(자연어 휴리스틱, 전량 오탐)은 더 이상 읽지 않는다. T3 입력은
  // violations 의 kind:'bypass_confirmed'(사용자 명시 우회) 뿐이며 collectSignals 가 거기서 뽑는다.
  const bypassConfirmed = violations.filter(isConfirmedBypass).length;
  const syntheticExcluded = violations.filter((v) => isSyntheticEntry(v)).length;
  const drift = readDriftEntries();

  const signals = new Map<string, RuleSignals>();
  for (const r of rules) signals.set(r.rule_id, collectSignals(r, { violations, now }));

  const events: LifecycleEvent[] = [
    ...detectT2({ rules, signals, ts: now }),
    ...detectT3({ rules, signals, ts: now }),
    ...detectT4({ rules, signals, ts: now }),
    // D1: 최근 7일 안에 기록된 T5 쌍은 다시 기록하지 않는다(스캔마다 같은 쌍이 쌓이던 문제).
    ...filterNewT5Events(detectT5({ rules, ts: now }), recentT5PairKeys(now)),
  ];

  const demotionCandidates = scanDriftForDemotion({ rules, drift, now });
  const promotionCandidates = scanSignalsForPromotion({ rules, signals, ts: now, passCounts: passCountsByRule() });

  console.log(`\n  Lifecycle Scan — ${rules.length} rule(s)  (${apply ? 'APPLY' : 'dry-run'})\n`);
  console.log(`  Signals: violations.jsonl=${violations.length} (synthetic-session excluded ${syntheticExcluded})  bypass_confirmed=${bypassConfirmed}  drift.jsonl=${drift.length}\n`);

  // 카운터 재계산 — 룰 JSON 의 violation_count/bypass_count 는 훅 경로가 갱신하지 않는 캐시라
  // 로그(보존 범위 전체, 회전본 포함)에서 다시 계산한다. dry-run 은 차이만 보여준다.
  // 읽는 쪽은 이미 ruleCountersFromLog 계산값을 쓴다 — 여기서 쓰는 JSON 값은 외부 도구용 캐시다.
  const counters = ruleCountersFromLog(now);
  const counterDiffs = rules.filter((r) => {
    const c = counters.get(r.rule_id);
    return (r.lifecycle?.violation_count ?? 0) !== (c?.violation_count ?? 0)
      || (r.lifecycle?.bypass_count ?? 0) !== (c?.bypass_count ?? 0)
      || (r.lifecycle?.accept_count ?? 0) !== (c?.accept_count ?? 0);
  });
  console.log(`  Counters: ${counterDiffs.length} rule(s) cache differs from logs (violation/bypass/accept)${apply ? '' : ' — --apply 로 캐시 동기화'}\n`);
  // Meta apply 가 원본 rule 객체로 다시 저장하므로 카운터 동기화는 항상 마지막에 한다.
  const applyCounters = (): number => {
    let n = 0;
    for (const r of counterDiffs) if (syncRuleCounters(r.rule_id, counters.get(r.rule_id) ?? { violation_count: 0, bypass_count: 0, accept_count: 0 })) n++;
    return n;
  };

  if (events.length === 0 && demotionCandidates.length === 0 && promotionCandidates.length === 0) {
    // "System stable" 은 오해 소지가 있었다: 위반을 볼 수 없는 자문 룰이 있으면 '이벤트 없음'은 '문제 없음'이 아니다.
    const advisoryN = rules.filter((r) => r.status === 'active' && enforceability(r) === 'advisory').length;
    console.log(`  이벤트 없음 (이 스캔이 본 신호 기준).`);
    if (advisoryN > 0) console.log(`  ※ 활성 룰 ${advisoryN}개는 자문(위반 탐지 불가) — '위반 0'이 준수를 뜻하지 않으며 승급 근거로도 쓰지 않습니다.\n`);
    else console.log('');
    if (apply) console.log(`  Counters synced: ${applyCounters()} rule(s).\n`);
    return;
  }

  console.log(`  Rule health events: ${events.length}`);
  const byKind = new Map<string, number>();
  for (const e of events) byKind.set(e.kind, (byKind.get(e.kind) ?? 0) + 1);
  for (const [k, n] of byKind.entries()) console.log(`    ${k}: ${n}`);

  console.log(`\n  Meta candidates: promote=${promotionCandidates.length}  demote=${demotionCandidates.length}`);

  if (!apply) {
    for (const e of events) {
      console.log(`    → ${e.kind.padEnd(24)} rule=${e.rule_id.slice(0, 8)} action=${e.suggested_action}`);
    }
    for (const c of demotionCandidates) {
      console.log(`    → meta_demote              rule=${c.rule_id.slice(0, 8)} events=${c.event_count}`);
    }
    for (const c of promotionCandidates) {
      console.log(`    → meta_promote             rule=${c.rule_id.slice(0, 8)} injects=${c.injects_rolling_n}`);
    }
    console.log('\n  Run with --apply to persist.\n');
    return;
  }

  // APPLY path: fold T2~T5 events into rules, save, then do Meta.
  const byId = foldEvents(rules, events, now);
  let saved = 0;
  for (const [ruleId, updated] of byId.entries()) {
    const original = rules.find((r) => r.rule_id === ruleId);
    if (!original) continue;
    if (updated === original) continue;
    saveRule(updated);
    saved += 1;
  }
  if (events.length > 0) appendLifecycleEvents(events, now);

  // Meta apply
  const metaEvents: LifecycleEvent[] = [];
  for (const c of demotionCandidates) {
    const rule = rules.find((r) => r.rule_id === c.rule_id);
    if (!rule) continue;
    const result = applyDemotion(rule, c, now);
    if (result.applied) metaEvents.push(...result.events);
  }
  for (const c of promotionCandidates) {
    const rule = rules.find((r) => r.rule_id === c.rule_id);
    if (!rule) continue;
    const result = applyPromotion(rule, c, now);
    if (result.applied) metaEvents.push(...result.events);
  }
  if (metaEvents.length > 0) appendLifecycleEvents(metaEvents, now);

  const countersSynced = applyCounters();
  console.log(`\n  Applied: ${saved} rule(s) updated, ${metaEvents.length} health event(s), ${countersSynced} counter sync(s).`);
  console.log(`  Log: ${LIFECYCLE_DIR}/${new Date(now).toISOString().slice(0, 10)}.jsonl\n`);
}
