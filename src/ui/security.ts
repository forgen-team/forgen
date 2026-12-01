/**
 * `forgen ui` 요청 검사 — 내 컴퓨터의 내 브라우저에서 온 요청만 받는다.
 *
 *  - peer 주소가 loopback 이고 Host 헤더도 loopback(127.0.0.1/localhost + 이 포트)일 때만 응답한다.
 *    Host 검사는 DNS rebinding(공격 도메인이 127.0.0.1 로 풀리게 해 같은 출처처럼 보이는 것)을 막는다.
 *  - 쓰기(POST)는 Origin 이 이 서버 출처와 정확히 같고, 시작 때 만든 키로 서명한 CSRF 토큰 헤더가 맞아야 한다.
 *    토큰은 index.html 의 <meta> 로만 내려가고 CORS 를 열지 않으므로 다른 출처 페이지는 읽을 수 없다.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

export const CSRF_HEADER = 'x-forgen-csrf';

const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOOPBACK_NAMES = ['127.0.0.1', 'localhost'];

export function isLoopbackPeer(address: string | undefined): boolean {
  return !!address && LOOPBACK_PEERS.has(address);
}

/** Host 헤더가 이 서버의 loopback 이름 중 하나인지(포트까지 정확히). */
export function isLoopbackHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return LOOPBACK_NAMES.some((n) => host === `${n}:${port}`);
}

/** POST 의 Origin 은 요청의 Host 로 만든 출처와 정확히 같아야 한다(Host 는 이미 loopback 으로 검사됨). */
export function isSameOrigin(origin: string | undefined, host: string | undefined, port: number): boolean {
  if (!origin || !isLoopbackHost(host, port)) return false;
  return origin === `http://${host}`;
}

export class CsrfSigner {
  private readonly key: Buffer;
  constructor(key: Buffer = randomBytes(32)) { this.key = key; }

  /** 페이지마다 새 토큰: nonce.HMAC(key, nonce). 서버는 저장하지 않고 서명만 다시 계산한다. */
  issue(): string {
    const nonce = randomBytes(16).toString('base64url');
    return `${nonce}.${this.sign(nonce)}`;
  }

  verify(token: string | undefined): boolean {
    if (!token || token.length > 200) return false;
    const dot = token.indexOf('.');
    if (dot <= 0) return false;
    const nonce = token.slice(0, dot);
    const given = Buffer.from(token.slice(dot + 1));
    const want = Buffer.from(this.sign(nonce));
    return given.length === want.length && timingSafeEqual(given, want);
  }

  private sign(nonce: string): string {
    return createHmac('sha256', this.key).update(`forgen-ui:${nonce}`).digest('base64url');
  }
}

export type Rejection = { status: number; reason: string };

/** 모든 요청에 공통: loopback peer + loopback Host. 통과하면 null. */
export function checkRequest(req: IncomingMessage, port: number): Rejection | null {
  if (!isLoopbackPeer(req.socket.remoteAddress)) return { status: 403, reason: 'not-loopback' };
  if (!isLoopbackHost(req.headers.host, port)) return { status: 403, reason: 'bad-host' };
  return null;
}

/** 쓰기 요청에 추가: Origin 정확 일치 + JSON 본문 + CSRF 토큰. 통과하면 null. */
export function checkWrite(req: IncomingMessage, port: number, csrf: CsrfSigner): Rejection | null {
  if (!isSameOrigin(header(req, 'origin'), req.headers.host, port)) return { status: 403, reason: 'bad-origin' };
  if (!(header(req, 'content-type') ?? '').toLowerCase().startsWith('application/json')) return { status: 415, reason: 'json-only' };
  if (!csrf.verify(header(req, CSRF_HEADER))) return { status: 403, reason: 'bad-csrf' };
  return null;
}

function header(req: IncomingMessage, name: string): string | undefined {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
}

/** 모든 응답에 붙는 헤더. 인라인 스크립트·외부 리소스·프레임 삽입을 막는다. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cache-Control': 'no-store',
};
