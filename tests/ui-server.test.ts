/**
 * E2 `forgen ui` — 보안(Host·Origin·CSRF·loopback·본문 크기), 끄기/켜기(CLI 와 같은 판정, by 값),
 * 새 규칙(미리보기 없이 추가 거부·TTL·한 번만), 미리 채우기가 아무것도 쓰지 않음, 쓰기 직렬화.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { IncomingMessage } from 'node:http';
import type { Rule } from '../src/store/types.js';

// 경로 상수는 import 때 굳는다 → FORGEN_HOME 을 먼저 정하고 불러온다.
const HOME = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'forgen-ui-'));
process.env.FORGEN_HOME = HOME;

const { createUiServer } = await import('../src/ui/server.js');
const { CsrfSigner, checkRequest, isLoopbackHost, isSameOrigin } = await import('../src/ui/security.js');
const { WriteGate, BusyError, PREVIEW_TTL_MS } = await import('../src/ui/data.js');
const { saveRule, loadRule } = await import('../src/store/rule-store.js');
const { parseNewHash } = await import('../src/ui/web/app.js');

const ASSETS = path.join(__dirname, '..', 'src', 'ui', 'web');
const RULES = path.join(HOME, 'me', 'rules');

function rule(id: string, o: Partial<Rule> = {}): Rule {
  return {
    rule_id: id, category: 'quality', scope: 'me', trigger: 't', policy: `policy of ${id}`,
    strength: 'default', source: 'explicit_correction', status: 'active', evidence_refs: [],
    render_key: `k.${id}`, created_at: '2026-04-01T00:00:00Z', updated_at: '2026-04-01T00:00:00Z', ...o,
  };
}

let clock = Date.parse('2026-12-01T00:00:00Z');
const ui = createUiServer({ assetsDir: ASSETS, now: () => clock });
let port = 0;

interface Res { status: number; headers: http.IncomingHttpHeaders; body: string; json: () => any }

function req(method: string, p: string, opts: { headers?: Record<string, string>; body?: string } = {}): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = { Host: `127.0.0.1:${port}`, ...opts.headers };
    if (headers.Host === '') delete headers.Host; // Host 헤더 자체를 보내지 않음
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers, setHost: false }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const body = Buffer.concat(chunks).toString('utf-8');
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body, json: () => JSON.parse(body) });
      });
    });
    r.on('error', reject);
    if (opts.body !== undefined) r.write(opts.body);
    r.end();
  });
}

async function token(): Promise<string> {
  const r = await req('GET', '/');
  const m = r.body.match(/name="forgen-csrf" content="([^"]+)"/);
  if (!m) throw new Error('no csrf meta');
  return m[1];
}

async function post(p: string, data: unknown, extra: Record<string, string> = {}): Promise<Res> {
  return req('POST', p, {
    headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'X-Forgen-Csrf': await token(), ...extra },
    body: JSON.stringify(data),
  });
}

/** FORGEN_HOME 의 파일·크기·mtime 전부. 아무것도 안 썼는지 비교용. */
function tree(dir = HOME): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) { out.push(`${f}/`); walk(f); } else { const s = fs.statSync(f); out.push(`${f} ${s.size} ${s.mtimeMs}`); }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

beforeAll(async () => {
  await ui.listen(0);
  port = ui.port();
});
afterAll(async () => { await ui.close(); fs.rmSync(HOME, { recursive: true, force: true }); });
beforeEach(() => {
  fs.rmSync(RULES, { recursive: true, force: true });
  fs.rmSync(path.join(HOME, 'backups'), { recursive: true, force: true });
  clock = Date.parse('2026-12-01T00:00:00Z');
});

describe('보안', () => {
  it('index: CSP·nosniff·referrer, 인라인 스크립트 없음, 토큰은 meta 로', async () => {
    const r = await req('GET', '/');
    expect(r.status).toBe(200);
    expect(r.headers['content-security-policy']).toContain("default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'");
    expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['referrer-policy']).toBe('no-referrer');
    expect(r.body).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/);
    expect(r.body).not.toContain('{{CSRF}}');
    expect(new CsrfSigner().verify(await token())).toBe(false); // 다른 키로는 검증 안 됨
  });

  it('API 응답에도 보안 헤더', async () => {
    const r = await req('GET', '/api/overview');
    expect(r.status).toBe(200);
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['content-security-policy']).toContain("default-src 'none'");
    expect(r.headers['access-control-allow-origin']).toBeUndefined();
  });

  it.each([
    ['evil.example', 'DNS rebinding 이름'],
    ['evil.example:PORT', '포트만 맞는 다른 이름'],
    ['127.0.0.1:1', '다른 포트'],
    ['127.0.0.1', '포트 없음'],
  ])('Host "%s"(%s) → 403', async (host) => {
    const r = await req('GET', '/api/overview', { headers: { Host: host.replace('PORT', String(port)) } });
    expect(r.status).toBe(403);
    expect(r.json().error).toBe('bad-host');
  });

  it('Host 헤더가 없으면 node 가 먼저 400 으로 거절', async () => {
    const r = await req('GET', '/api/overview', { headers: { Host: '' } });
    expect(r.status).toBe(400);
  });

  it('Host localhost:port 는 허용', async () => {
    expect((await req('GET', '/', { headers: { Host: `localhost:${port}` } })).status).toBe(200);
  });

  it('비 loopback peer 는 거부(검사 함수)', () => {
    const fake = (addr: string, host: string) => ({ socket: { remoteAddress: addr }, headers: { host } }) as unknown as IncomingMessage;
    expect(checkRequest(fake('192.168.0.7', `127.0.0.1:${port}`), port)).toEqual({ status: 403, reason: 'not-loopback' });
    expect(checkRequest(fake('100.64.1.2', `127.0.0.1:${port}`), port)?.reason).toBe('not-loopback');
    expect(checkRequest(fake('::ffff:127.0.0.1', `127.0.0.1:${port}`), port)).toBeNull();
    expect(checkRequest(fake('::1', `localhost:${port}`), port)).toBeNull();
    expect(isLoopbackHost('127.0.0.1.evil.example:80', 80)).toBe(false);
    expect(isSameOrigin('http://localhost:80', '127.0.0.1:80', 80)).toBe(false);
  });

  it('서버는 127.0.0.1 에만 bind', () => {
    expect((ui.server.address() as { address: string }).address).toBe('127.0.0.1');
  });

  it('POST: Origin 없음·다름·http 아닌 것 → 403', async () => {
    saveRule(rule('sec00001'));
    const body = JSON.stringify({ ids: ['sec00001'], to: 'suppressed' });
    const t = await token();
    for (const origin of [undefined, 'http://evil.example', `http://localhost:${port}`, `https://127.0.0.1:${port}`, 'null']) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json', 'X-Forgen-Csrf': t };
      if (origin) headers.Origin = origin;
      const r = await req('POST', '/api/rules/toggle', { headers, body });
      expect(r.status, String(origin)).toBe(403);
      expect(r.json().error).toBe('bad-origin');
    }
    expect(loadRule('sec00001')?.status).toBe('active');
  });

  it('POST: CSRF 없음·위조·다른 키 → 403, JSON 아님 → 415', async () => {
    saveRule(rule('sec00002'));
    const body = JSON.stringify({ ids: ['sec00002'], to: 'suppressed' });
    const base = { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}` };
    expect((await req('POST', '/api/rules/toggle', { headers: base, body })).status).toBe(403);
    expect((await req('POST', '/api/rules/toggle', { headers: { ...base, 'X-Forgen-Csrf': 'abc.def' }, body })).json().error).toBe('bad-csrf');
    expect((await req('POST', '/api/rules/toggle', { headers: { ...base, 'X-Forgen-Csrf': new CsrfSigner().issue() }, body })).status).toBe(403);
    const t = await token();
    const tampered = `${t.split('.')[0]}x.${t.split('.')[1]}`;
    expect((await req('POST', '/api/rules/toggle', { headers: { ...base, 'X-Forgen-Csrf': tampered }, body })).status).toBe(403);
    const form = await req('POST', '/api/rules/toggle', { headers: { ...base, 'Content-Type': 'text/plain', 'X-Forgen-Csrf': t }, body });
    expect(form.status).toBe(415);
    expect(loadRule('sec00002')?.status).toBe('active');
  });

  it('본문이 너무 크면 413, 깨진 JSON 은 400', async () => {
    const big = await post('/api/rules/preview', { text: 'x'.repeat(20_000), category: 'quality' });
    expect(big.status).toBe(413);
    const t = await token();
    const bad = await req('POST', '/api/rules/preview', { headers: { 'Content-Type': 'application/json', Origin: `http://127.0.0.1:${port}`, 'X-Forgen-Csrf': t }, body: '{' });
    expect(bad.status).toBe(400);
  });

  it('GET 외 메서드 405, 모르는 경로 404, 잘못된 id 400', async () => {
    expect((await req('DELETE', '/api/overview')).status).toBe(405);
    expect((await req('GET', '/../../etc/passwd')).status).toBe(404);
    expect((await req('GET', '/api/rules/%E0%A4%A')).status).toBe(400);
    expect((await req('GET', '/api/rules/..%2F..%2Fx')).status).toBe(400);
  });
});

describe('읽기', () => {
  it('목록: 분류·선택 가능 여부(hard·비활성 불가)', async () => {
    saveRule(rule('said0001'));
    saveRule(rule('mine0001', { source: 'behavior_inference' }));
    saveRule(rule('impo0001', { source: 'imported' }));
    saveRule(rule('onbo0001', { source: 'onboarding' }));
    saveRule(rule('hard0001', { strength: 'hard' }));
    saveRule(rule('off00001', { status: 'suppressed' }));
    const { rules, health } = (await req('GET', '/api/overview')).json();
    const by = Object.fromEntries(rules.map((r: { id: string }) => [r.id, r]));
    expect(by.said0001).toMatchObject({ group: 'said', selectable: true, statement: 'policy of said0001', blocks30: 0 });
    expect(by.mine0001.group).toBe('found');
    expect(by.impo0001.group).toBe('imported');
    expect(by.onbo0001.group).toBe('other');
    expect(by.hard0001.selectable).toBe(false);
    expect(by.off00001.selectable).toBe(false);
    expect(health).toMatchObject({ windowDays: 30 });
    expect(typeof health.active).toBe('number');
  });

  it('상세: 근거 인용은 가린 값과 원문을 따로', async () => {
    fs.mkdirSync(path.join(HOME, 'me', 'behavior'), { recursive: true });
    fs.writeFileSync(path.join(HOME, 'me', 'behavior', 'ev-1.json'), JSON.stringify({
      evidence_id: 'ev-1', type: 'explicit_correction', timestamp: '2026-11-20T00:00:00Z', summary: 's',
      raw_payload: { user_quote: '토큰은 password=hunter2 로 넣지 마' },
    }));
    saveRule(rule('det00001', { evidence_refs: ['ev-1'] }));
    const d = (await req('GET', '/api/rules/det00001')).json();
    expect(d.evidence[0].masked).toContain('••••');
    expect(d.evidence[0].masked).not.toContain('hunter2');
    expect(d.evidence[0].full).toContain('hunter2');
    expect((await req('GET', '/api/rules/nope0000')).status).toBe(404);
  });
});

describe('끄기/켜기', () => {
  it('끄기: by=cli, reason 은 forgen ui 표시, 새 by 값 없음', async () => {
    saveRule(rule('tog00001'));
    const r = await post('/api/rules/toggle', { ids: ['tog00001'], to: 'suppressed' });
    expect(r.json().results).toEqual([{ id: 'tog00001', outcome: 'done' }]);
    const last = loadRule('tog00001')?.status_history?.at(-1);
    expect(last).toMatchObject({ from: 'active', to: 'suppressed', by: 'cli', reason: 'user: suppress-rule (forgen ui)' });
    const back = await post('/api/rules/toggle', { ids: ['tog00001'], to: 'active' });
    expect(back.json().results[0].outcome).toBe('done');
    expect(loadRule('tog00001')?.status_history?.at(-1)).toMatchObject({ to: 'active', by: 'cli', reason: 'user: activate-rule (forgen ui)' });
  });

  it('여러 개: hard 는 거부되고 나머지만 꺼짐', async () => {
    saveRule(rule('many0001')); saveRule(rule('many0002')); saveRule(rule('hard0002', { strength: 'hard' }));
    const r = await post('/api/rules/toggle', { ids: ['many0001', 'hard0002', 'many0002', 'gone0000'], to: 'suppressed' });
    expect(r.json().results.map((x: { outcome: string }) => x.outcome)).toEqual(['done', 'hard', 'done', 'not-found']);
    expect(loadRule('hard0002')?.status).toBe('active');
    expect(loadRule('many0002')?.status).toBe('suppressed');
  });

  it('removed·superseded 는 켜지 않음', async () => {
    saveRule(rule('rem00001', { status: 'removed' })); saveRule(rule('sup00001', { status: 'superseded' }));
    const r = await post('/api/rules/toggle', { ids: ['rem00001', 'sup00001'], to: 'active' });
    expect(r.json().results.map((x: { outcome: string }) => x.outcome)).toEqual(['not-revivable', 'not-revivable']);
    expect(loadRule('rem00001')?.status).toBe('removed');
  });

  it('잘못된 요청은 400', async () => {
    expect((await post('/api/rules/toggle', { ids: [], to: 'suppressed' })).status).toBe(400);
    expect((await post('/api/rules/toggle', { ids: ['a'], to: 'removed' })).status).toBe(400);
    expect((await post('/api/rules/toggle', { ids: ['../x'], to: 'suppressed' })).status).toBe(400);
  });
});

describe('새 규칙: 미리보기 → 추가', () => {
  const ruleFiles = () => (fs.existsSync(RULES) ? fs.readdirSync(RULES) : []);

  it('미리보기는 아무것도 쓰지 않고, 추가는 미리보기를 본 것만', async () => {
    saveRule(rule('base0001'));
    const before = tree();
    const p = (await post('/api/rules/preview', { text: '커밋 메시지는 한국어로 쓴다', category: 'workflow' })).json();
    expect(p).toMatchObject({ canAdd: true, added: ['커밋 메시지는 한국어로 쓴다'], errors: [] });
    expect(typeof p.previewId).toBe('string');
    expect(tree()).toEqual(before);

    const none = await post('/api/rules/add', { text: '커밋 메시지는 한국어로 쓴다', category: 'workflow' });
    expect(none.status).toBe(409);
    expect(none.json().error).toBe('preview-required');
    const forged = await post('/api/rules/add', { previewId: 'made-up', text: '커밋 메시지는 한국어로 쓴다', category: 'workflow' });
    expect(forged.status).toBe(409);
    const changed = await post('/api/rules/add', { previewId: p.previewId, text: '커밋 메시지는 영어로 쓴다', category: 'workflow' });
    expect(changed.json().error).toBe('preview-mismatch');
    const otherCat = await post('/api/rules/add', { previewId: p.previewId, text: '커밋 메시지는 한국어로 쓴다', category: 'quality' });
    expect(otherCat.json().error).toBe('preview-mismatch');
    expect(ruleFiles()).toEqual(['base0001.json']);

    const ok = await post('/api/rules/add', { previewId: p.previewId, text: '커밋 메시지는 한국어로 쓴다', category: 'workflow' });
    expect(ok.status).toBe(200);
    const created = loadRule(ok.json().created);
    expect(created).toMatchObject({ policy: '커밋 메시지는 한국어로 쓴다', source: 'imported', category: 'workflow', strength: 'default', status: 'active', imported_from: 'forgen-ui' });
    expect(ok.json().snapshot).toMatch(/pre-way-import$/);
    expect(fs.existsSync(path.join(HOME, 'backups', ok.json().snapshot, 'snapshot.json'))).toBe(true);

    const again = await post('/api/rules/add', { previewId: p.previewId, text: '커밋 메시지는 한국어로 쓴다', category: 'workflow' });
    expect(again.status).toBe(409); // 한 번만
    expect(ruleFiles()).toHaveLength(2);
  });

  it('TTL 이 지나면 409', async () => {
    const p = (await post('/api/rules/preview', { text: 'PR 설명에 테스트 방법을 적는다', category: 'quality' })).json();
    clock += PREVIEW_TTL_MS + 1;
    const r = await post('/api/rules/add', { previewId: p.previewId, text: 'PR 설명에 테스트 방법을 적는다', category: 'quality' });
    expect(r.status).toBe(409);
    expect(r.json().error).toBe('preview-expired');
    expect(ruleFiles()).toEqual([]);
  });

  it('비밀 문자열·중복은 미리보기에서 막히고 previewId 가 없다', async () => {
    const s = (await post('/api/rules/preview', { text: 'API 키는 sk-abcdefghijklmnopqrstuvwx 로 쓴다', category: 'safety' })).json();
    expect(s.canAdd).toBe(false);
    expect(s.previewId).toBeNull();
    expect(s.errors.join(' ')).toContain('비밀');
    expect(s.errors.join(' ')).not.toContain('forgen-ui-');
    saveRule(rule('dup00001', { policy: '테스트를 먼저 돌린다' }));
    const d = (await post('/api/rules/preview', { text: '테스트를 먼저 돌린다', category: 'quality' })).json();
    expect(d.canAdd).toBe(false);
    expect(d.ignored[0]).toContain('중복');
  });

  it('미리보기 뒤 같은 규칙이 생기면 추가하지 않음', async () => {
    const p = (await post('/api/rules/preview', { text: '배포 전에 변경 로그를 확인한다', category: 'workflow' })).json();
    saveRule(rule('race0001', { policy: '배포 전에 변경 로그를 확인한다' }));
    const r = await post('/api/rules/add', { previewId: p.previewId, text: '배포 전에 변경 로그를 확인한다', category: 'workflow' });
    expect(r.status).toBe(409);
    expect(r.json().error).toBe('nothing-to-add');
    expect(ruleFiles()).toEqual(['race0001.json']);
  });

  it('입력 검증: 빈 문장·모르는 분류 → 400', async () => {
    expect((await post('/api/rules/preview', { text: '   ', category: 'quality' })).status).toBe(400);
    expect((await post('/api/rules/preview', { text: '무엇', category: 'evil' })).status).toBe(400);
  });
});

describe('미리 채우기(#/new?text=..&kind=..)', () => {
  it('주소에서 값만 읽는다(모르는 분류는 비움)', () => {
    expect(parseNewHash('#/new?text=%EC%BB%A4%EB%B0%8B%EC%9D%80%20%EC%9E%91%EA%B2%8C&kind=workflow')).toEqual({ text: '커밋은 작게', kind: 'workflow' });
    expect(parseNewHash('#/new?text=a&kind=<script>')).toEqual({ text: 'a', kind: '' });
    expect(parseNewHash('#/new?text=a&category=safety')).toEqual({ text: 'a', kind: 'safety' });
    expect(parseNewHash('#/new')).toEqual({ text: '', kind: '' });
    expect(parseNewHash(`#/new?text=${'x'.repeat(900)}`).text).toHaveLength(500);
  });

  it('화면을 열고 데이터를 읽는 것만으로는 아무것도 쓰지 않는다', async () => {
    saveRule(rule('pre00001'));
    fs.mkdirSync(path.join(HOME, 'state'), { recursive: true });
    const before = tree();
    // 해시는 서버로 가지 않는다 — 브라우저가 여는 요청은 /, /app.css, /app.js, /api/overview 뿐.
    expect((await req('GET', '/')).status).toBe(200);
    expect((await req('GET', '/app.css')).status).toBe(200);
    expect((await req('GET', '/api/overview')).status).toBe(200);
    expect((await req('GET', '/api/rules/pre00001')).status).toBe(200);
    expect(tree()).toEqual(before);
  });

  it('화면 코드는 미리 채우기에서 미리보기·추가를 부르지 않는다', () => {
    const src = fs.readFileSync(path.join(ASSETS, 'app.ts'), 'utf-8');
    const body = src.slice(src.indexOf('function renderNew'), src.indexOf('// ── 라우터'));
    const beforeClick = body.slice(0, body.indexOf("previewBtn.addEventListener('click'"));
    expect(beforeClick).not.toMatch(/api[<(]/);
    expect(src).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });
});

describe('쓰기 직렬화', () => {
  it('같은 프로세스에서 진행 중이면 BusyError', async () => {
    const gate = new WriteGate(path.join(HOME, 'state', 'gate-a'));
    let release: () => void = () => {};
    const first = gate.run(() => new Promise<void>((r) => { release = r; }));
    await new Promise((r) => setTimeout(r, 20));
    await expect(gate.run(() => 1)).rejects.toBeInstanceOf(BusyError);
    release();
    await first;
    await expect(gate.run(() => 2)).resolves.toBe(2);
  });

  it('다른 프로세스가 잠금을 쥐고 있으면 409 busy, 아무것도 안 바뀜', async () => {
    saveRule(rule('lock0001'));
    const lock = path.join(HOME, 'state', 'ui-write.lock');
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'other' }));
    try {
      const r = await post('/api/rules/toggle', { ids: ['lock0001'], to: 'suppressed' });
      expect(r.status).toBe(409);
      expect(r.json().error).toBe('busy');
      expect(loadRule('lock0001')?.status).toBe('active');
    } finally { fs.rmSync(lock, { force: true }); }
    expect((await post('/api/rules/toggle', { ids: ['lock0001'], to: 'suppressed' })).status).toBe(200);
  });

  it('동시에 두 번 누르면 하나는 409', async () => {
    saveRule(rule('race0002')); saveRule(rule('race0003'));
    const lock = path.join(HOME, 'state', 'ui-write.lock');
    // 첫 요청이 잠금을 기다리는 동안 두 번째가 들어오게 외부 잠금을 잠깐 쥔다.
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, ts: Date.now(), token: 'other' }));
    const a = post('/api/rules/toggle', { ids: ['race0002'], to: 'suppressed' });
    await new Promise((r) => setTimeout(r, 150));
    const b = await post('/api/rules/toggle', { ids: ['race0003'], to: 'suppressed' });
    fs.rmSync(lock, { force: true });
    expect(b.status).toBe(409);
    expect(b.json().error).toBe('busy');
    await a;
    expect(loadRule('race0003')?.status).toBe('active');
  });
});
