/**
 * `forgen ui` HTTP 서버 — node:http 만 쓴다(새 의존성 없음). 127.0.0.1 에만 bind.
 *
 *   GET  /                    index.html (CSRF 토큰을 <meta> 로)
 *   GET  /app.js, /app.css    정적 파일(고정 목록, 경로 조합 없음)
 *   GET  /api/overview        규칙 목록 + 건강 요약
 *   GET  /api/rules/:id       규칙 상세
 *   POST /api/rules/toggle    { ids, to: 'suppressed'|'active' }
 *   POST /api/rules/preview   { text, category }        — 읽기만
 *   POST /api/rules/add       { previewId, text, category }
 *
 * 보안 검사는 security.ts. 쓰기는 WriteGate 로 직렬화(진행 중이면 409 busy).
 */
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as path from 'node:path';
import type { AddressInfo } from 'node:net';
import { CsrfSigner, SECURITY_HEADERS, checkRequest, checkWrite } from './security.js';
import { BusyError, MAX_TOGGLE_IDS, RuleAdder, WriteGate, normalizeInput, overview, ruleDetail, toggleRules } from './data.js';

export const DEFAULT_PORT = 4928;
export const MAX_BODY = 16 * 1024;
const RULE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

const STATIC: Record<string, { file: string; type: string }> = {
  '/app.js': { file: 'app.js', type: 'text/javascript; charset=utf-8' },
  '/app.css': { file: 'app.css', type: 'text/css; charset=utf-8' },
};

export interface UiServerOptions {
  assetsDir: string;
  /** 테스트용: 시계·쓰기 잠금 대상. */
  now?: () => number;
  gate?: WriteGate;
}

export interface UiServer {
  server: http.Server;
  /** 실제로 열린 포트(0 을 주면 OS 가 고른 값). listen 뒤에만 의미 있음. */
  port(): number;
  listen(port: number): Promise<string>;
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly code: string, message = code) { super(message); }
}

function send(res: http.ServerResponse, status: number, body: string | Buffer, type: string): void {
  res.writeHead(status, { ...SECURITY_HEADERS, 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function json(res: http.ServerResponse, status: number, data: unknown): void {
  send(res, status, JSON.stringify(data), 'application/json; charset=utf-8');
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY) throw new HttpError(413, 'too-large');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'too-large');
    chunks.push(c as Buffer);
  }
  try {
    const v = JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('not object');
    return v as Record<string, unknown>;
  } catch { throw new HttpError(400, 'bad-json'); }
}

export function createUiServer(opts: UiServerOptions): UiServer {
  const csrf = new CsrfSigner();
  const adder = new RuleAdder(opts.now);
  const gate = opts.gate ?? new WriteGate();
  const now = opts.now ?? Date.now;
  let boundPort = 0;

  const asset = (name: string): Buffer => fs.readFileSync(path.join(opts.assetsDir, name));

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const denied = checkRequest(req, boundPort);
    if (denied) return json(res, denied.status, { error: denied.reason });

    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const p = url.pathname;

    if (req.method === 'GET') {
      if (p === '/' || p === '/index.html') {
        // 토큰은 base64url + '.' 라 HTML 이스케이프가 필요 없다.
        const html = asset('index.html').toString('utf-8').replace('{{CSRF}}', csrf.issue());
        return send(res, 200, html, 'text/html; charset=utf-8');
      }
      const s = STATIC[p];
      if (s) return send(res, 200, asset(s.file), s.type);
      if (p === '/api/overview') return json(res, 200, overview(now()));
      if (p.startsWith('/api/rules/')) {
        let id = '';
        try { id = decodeURIComponent(p.slice('/api/rules/'.length)); } catch { /* 잘못된 % 인코딩 */ }
        if (!RULE_ID.test(id)) return json(res, 400, { error: 'bad-id' });
        const d = ruleDetail(id, now());
        return d ? json(res, 200, d) : json(res, 404, { error: 'not-found' });
      }
      return json(res, 404, { error: 'not-found' });
    }

    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return json(res, 405, { error: 'method' });
    }

    const bad = checkWrite(req, boundPort, csrf);
    if (bad) return json(res, bad.status, { error: bad.reason });
    const body = await readJson(req);

    if (p === '/api/rules/preview') {
      const input = normalizeInput(body);
      if ('error' in input) return json(res, 400, { error: 'invalid', message: input.error });
      return json(res, 200, adder.preview(input.text, input.category));
    }

    if (p === '/api/rules/toggle') {
      const to = body.to;
      const ids = body.ids;
      if (to !== 'suppressed' && to !== 'active') return json(res, 400, { error: 'invalid', message: 'to 는 suppressed 나 active 예요.' });
      if (!Array.isArray(ids) || ids.length === 0 || ids.length > MAX_TOGGLE_IDS || !ids.every((i) => typeof i === 'string' && RULE_ID.test(i))) {
        return json(res, 400, { error: 'invalid', message: `규칙을 1~${MAX_TOGGLE_IDS}개 골라 주세요.` });
      }
      const results = await gate.run(() => toggleRules([...new Set(ids as string[])], to));
      return json(res, 200, { results });
    }

    if (p === '/api/rules/add') {
      const input = normalizeInput(body);
      if ('error' in input) return json(res, 400, { error: 'invalid', message: input.error });
      const r = await gate.run(() => adder.add(body.previewId, input.text, input.category));
      if (!r.ok) return json(res, r.status, { error: r.error, message: r.message, details: r.details ?? [] });
      return json(res, 200, { created: r.created, snapshot: r.snapshot });
    }

    return json(res, 404, { error: 'not-found' });
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      if (res.headersSent) { res.destroy(); return; }
      if (e instanceof BusyError) return json(res, 409, { error: 'busy', message: '다른 변경을 처리하는 중이에요. 잠시 뒤 다시 눌러 주세요.' });
      if (e instanceof HttpError) {
        json(res, e.status, { error: e.code });
        if (e.status === 413) req.destroy();
        return;
      }
      console.error(`[forgen ui] 요청 처리 오류: ${e instanceof Error ? e.message : String(e)}`);
      json(res, 500, { error: 'internal' });
    });
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = 30_000;

  return {
    server,
    port: () => boundPort,
    listen: (port) => new Promise((resolve, reject) => {
      const onError = (e: Error) => { server.off('listening', onListening); reject(e); };
      const onListening = () => {
        server.off('error', onError);
        boundPort = (server.address() as AddressInfo).port;
        resolve(`http://127.0.0.1:${boundPort}/`);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1'); // 다른 인터페이스에는 열지 않는다
    }),
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
