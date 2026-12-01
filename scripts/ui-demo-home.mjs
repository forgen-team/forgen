#!/usr/bin/env node
/**
 * `forgen ui` 화면 확인용 임시 FORGEN_HOME 만들기(개발용, 패키지에 들어가지 않음).
 *
 *   node scripts/ui-demo-home.mjs [폴더]      # 폴더 생략 시 $TMPDIR/forgen-ui-demo-<시각>
 *   FORGEN_HOME=<출력된 폴더> node dist/cli.js ui --port 4929
 *
 * 실제 ~/.forgen 은 건드리지 않는다. 만드는 것: 규칙 8개(직접 말한·작업에서 찾은·가져온·기타, hard·꺼짐·정리됨 포함),
 * 근거 2개(그중 하나는 비밀처럼 보이는 문자열 — 화면에서 가려져야 함), 최근 차단·우회 기록(세션 id 는 UUID 여야 실제로 센다).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

const home = path.resolve(process.argv[2] ?? path.join(os.tmpdir(), `forgen-ui-demo-${Date.now()}`));
const real = path.join(os.homedir(), '.forgen');
if (home === real) { console.error('실제 ~/.forgen 에는 만들지 않아요.'); process.exit(1); }

const rules = path.join(home, 'me', 'rules');
const behavior = path.join(home, 'me', 'behavior');
const enf = path.join(home, 'state', 'enforcement');
for (const d of [rules, behavior, enf]) fs.mkdirSync(d, { recursive: true });

const now = Date.now();
const iso = (daysAgo) => new Date(now - daysAgo * 86_400_000).toISOString();

const RULES = [
  { id: 'a1000001-demo', policy: '커밋 메시지는 한국어로 쓴다', source: 'explicit_correction', category: 'workflow', inject: 42, ev: ['ev-demo-1'] },
  { id: 'a1000002-demo', policy: '테스트를 돌리기 전에는 완료라고 말하지 않는다', source: 'explicit_correction', category: 'quality', strength: 'strong', inject: 120, ev: ['ev-demo-2'] },
  { id: 'a1000003-demo', policy: 'rm -rf 는 확인 없이 실행하지 않는다', source: 'onboarding', category: 'safety', strength: 'hard', inject: 300 },
  { id: 'a1000004-demo', policy: 'PR 설명에 테스트 방법을 적는다', source: 'behavior_inference', category: 'communication', inject: 8 },
  { id: 'a1000005-demo', policy: '새 의존성은 먼저 물어본다', source: 'imported', category: 'autonomy', inject: 3 },
  { id: 'a1000006-demo', policy: '응답은 짧게 요점부터', source: 'explicit_correction', category: 'communication', status: 'suppressed', inject: 15 },
  { id: 'a1000007-demo', policy: '옛 규칙: 탭 대신 공백 4칸', source: 'behavior_inference', category: 'quality', status: 'removed', inject: 2 },
  { id: 'a1000008-demo', policy: '<b>HTML 처럼 보이는 문장</b> 은 글자 그대로 보여야 한다 <script>alert(1)</script>', source: 'explicit_correction', category: 'quality', inject: 1 },
];

for (const [i, r] of RULES.entries()) {
  const rule = {
    rule_id: r.id, category: r.category, scope: 'me', trigger: r.policy.slice(0, 20), policy: r.policy,
    strength: r.strength ?? 'default', source: r.source, status: r.status ?? 'active', evidence_refs: r.ev ?? [],
    render_key: `demo.${i}`, created_at: iso(40 - i), updated_at: iso(10 - i),
    lifecycle: { phase: 'active', first_active_at: iso(40 - i), inject_count: r.inject, last_inject_at: iso(1), violation_count: 0, bypass_count: 0, meta_promotions: [] },
    ...(r.status === 'suppressed' ? { status_history: [{ at: iso(3), from: 'active', to: 'suppressed', reason: 'user: suppress-rule', by: 'cli' }] } : {}),
  };
  fs.writeFileSync(path.join(rules, `${r.id}.json`), JSON.stringify(rule, null, 2));
}

const ev = (id, quote, daysAgo) => ({
  evidence_id: id, type: 'explicit_correction', session_id: randomUUID(), timestamp: iso(daysAgo),
  source_component: 'user', summary: quote, axis_refs: [], candidate_rule_refs: [], confidence: 0.9, raw_payload: { user_quote: quote },
});
fs.writeFileSync(path.join(behavior, 'ev-demo-1.json'), JSON.stringify(ev('ev-demo-1', '커밋 메시지 영어로 쓰지 마, 한국어로 써', 12)));
fs.writeFileSync(path.join(behavior, 'ev-demo-2.json'), JSON.stringify(ev('ev-demo-2', '테스트 안 돌렸잖아. 토큰 password=hunter2 도 로그에 남기지 말고, 문의는 me@example.com', 5)));

const lines = [];
for (let d = 1; d <= 6; d++) lines.push({ at: iso(d), kind: 'block', rule_id: 'a1000002-demo', session_id: randomUUID(), violation_id: `v-${d}` });
lines.push({ at: iso(2), kind: 'block', rule_id: 'a1000003-demo', session_id: randomUUID(), violation_id: 'v-9' });
lines.push({ at: iso(2), kind: 'bypass_confirmed', rule_id: 'a1000002-demo', session_id: randomUUID(), violation_id: 'v-10' });
fs.writeFileSync(path.join(enf, 'violations.jsonl'), `${lines.map((l) => JSON.stringify(l)).join('\n')}\n`);

console.log(home);
