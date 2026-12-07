/**
 * `forgen rule pin <id>` / `unpin <id>` / `pins [--write]` — 고정 규칙 관리.
 * 고정 목록은 소유자만 바꾼다. 규칙 파일(~/.claude/rules/forgen-pinned.md)은 --write 일 때만 쓴다.
 */
import { loadAllRules } from '../store/rule-store.js';
import {
  addPin, applySync, latestPinCandidates, loadPins, pinnedFilePath, planSync, previewLines, removePin,
} from './pinned-rules.js';

function resolvePrefix(prefix: string, ids: string[]): { id?: string; error?: string } {
  const exact = ids.find((id) => id === prefix);
  if (exact) return { id: exact };
  const matches = ids.filter((id) => id.startsWith(prefix));
  if (matches.length === 1) return { id: matches[0] };
  if (matches.length === 0) return { error: `"${prefix}" 로 시작하는 룰이 없습니다` };
  return { error: `"${prefix}" 가 여러 룰과 맞습니다: ${matches.slice(0, 5).map((m) => m.slice(0, 8)).join(', ')} — 더 길게 쓰세요` };
}

function printSync(write: boolean): void {
  const plan = planSync();
  console.log(`\n  ${pinnedFilePath()} ${write ? '' : '(미리보기 — 쓰려면 --write)'}`);
  for (const l of previewLines(plan)) console.log(`    ${l}`);
  if (plan.corrupt) { process.exitCode = 1; return; }
  if (write && applySync(plan)) console.log('  ✓ 썼습니다');
}

export async function handlePinCommand(sub: 'pin' | 'unpin' | 'pins', args: string[]): Promise<void> {
  const write = args.includes('--write');
  const target = args.find((a) => !a.startsWith('--'));

  if (sub === 'pin') {
    if (!target) { console.log('사용법: forgen rule pin <id-or-prefix> [--write]'); process.exitCode = 1; return; }
    const rules = loadAllRules();
    const r = resolvePrefix(target, rules.map((x) => x.rule_id));
    if (!r.id) { console.log(`  ${r.error}`); process.exitCode = 1; return; }
    const rule = rules.find((x) => x.rule_id === r.id);
    const added = addPin(r.id);
    console.log(added ? `  고정: ${r.id.slice(0, 8)} — ${rule?.policy.slice(0, 80) ?? ''}` : `  이미 고정됨: ${r.id.slice(0, 8)}`);
    if (rule && rule.status !== 'active') console.log(`  주의: 지금 상태가 ${rule.status} 라 활성화(forgen rule ${rule.status === 'suppressed' ? 'activate' : 'revive'} ${r.id.slice(0, 8)}) 전까지 블록에 들어가지 않습니다`);
    printSync(write);
    return;
  }

  if (sub === 'unpin') {
    if (!target) { console.log('사용법: forgen rule unpin <id-or-prefix> [--write]'); process.exitCode = 1; return; }
    const r = resolvePrefix(target, loadPins().map((p) => p.rule_id));
    if (!r.id) { console.log(`  고정 목록에서: ${r.error}`); process.exitCode = 1; return; }
    removePin(r.id);
    console.log(`  고정 해제: ${r.id.slice(0, 8)}`);
    printSync(write);
    return;
  }

  // pins
  const pins = loadPins();
  const plan = planSync();
  console.log(`\n  고정한 규칙 ${pins.length}개`);
  const why = new Map(plan.excluded.map((e) => [e.rule_id, e.why]));
  for (const p of pins) {
    const rule = plan.included.find((x) => x.rule_id === p.rule_id);
    console.log(`    ${p.rule_id.slice(0, 8)}  ${rule ? rule.policy.slice(0, 70) : `(블록에서 빠짐: ${why.get(p.rule_id) ?? '?'})`}`);
  }
  try {
    const cand = await latestPinCandidates(new Set(pins.map((p) => p.rule_id)));
    if (cand && (cand.active.length || cand.retired.length)) {
      console.log(`\n  고정 후보 (재생 감사 ${cand.runId} 에서 같은 룰로 3번 이상 다시 말함 — 제안만, 고정은 직접)`);
      for (const c of cand.active) console.log(`    ${c.count}번  ${c.rule_id.slice(0, 8)}  ${c.policy.slice(0, 60)}  → forgen rule pin ${c.rule_id.slice(0, 8)}`);
      if (cand.retired.length) console.log(`    은퇴한 룰 ${cand.retired.length}개도 3번 이상 다시 나왔습니다(${cand.retired.map((c) => `${c.rule_id.slice(0, 8)}:${c.count}`).join(', ')}) — 되살리려면 forgen rule revive <id>`);
    }
  } catch { /* 감사 결과 없음·읽기 실패 — 후보 없이 진행 */ }
  printSync(write);
}
