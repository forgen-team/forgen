/**
 * `forgen ui [--port N] [--no-open]` — forgen 자체 로컬 설정 화면(ROADMAP E2).
 * 127.0.0.1 에만 열고, Ctrl-C 로 끈다. 기본 포트 4928(충돌하면 오류 한 줄).
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openInBrowser } from '../core/status-html.js';
import { DEFAULT_PORT, createUiServer } from './server.js';

const USAGE = '사용법: forgen ui [--port <번호>] [--no-open]';

export function parseUiArgs(args: string[]): { port: number; open: boolean } | { error: string } | { help: true } {
  if (args.includes('--help') || args.includes('-h')) return { help: true };
  let port = DEFAULT_PORT;
  let open = true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--no-open') open = false;
    else if (a === '--port' || a.startsWith('--port=')) {
      const v = a === '--port' ? args[++i] : a.slice('--port='.length);
      const n = Number(v);
      if (!v || !Number.isInteger(n) || n < 1 || n > 65535) return { error: `[forgen] --port 는 1~65535 사이 숫자여야 해요 (받은 값: ${v ?? '없음'})` };
      port = n;
    } else return { error: `[forgen] 알 수 없는 옵션: ${a}\n  ${USAGE}` };
  }
  return { port, open };
}

export async function handleUi(args: string[]): Promise<void> {
  const parsed = parseUiArgs(args);
  if ('help' in parsed) {
    console.log(`  ${USAGE}\n  내 컴퓨터(127.0.0.1)에만 규칙 화면을 열어요. 기본 포트 ${DEFAULT_PORT}. 끄려면 Ctrl-C.\n  새 규칙 미리 채우기: http://127.0.0.1:${DEFAULT_PORT}/#/new?text=<문장>&kind=<workflow|quality|autonomy|communication|safety>`);
    return;
  }
  if ('error' in parsed) { console.error(parsed.error); process.exitCode = 1; return; }

  const assetsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), 'web');
  const ui = createUiServer({ assetsDir });
  let url: string;
  try {
    url = await ui.listen(parsed.port);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    console.error(code === 'EADDRINUSE'
      ? `[forgen] 포트 ${parsed.port} 를 이미 다른 프로그램이 쓰고 있어요. 다른 포트로 열어 주세요: forgen ui --port <번호>`
      : `[forgen] 화면 서버를 열 수 없어요: ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }

  console.log(`[forgen] 규칙 화면: ${url}  (내 컴퓨터에서만 열려요. 끄려면 Ctrl-C)`);
  if (parsed.open && !openInBrowser(url)) console.log('[forgen] 브라우저를 열 수 없어요. 위 주소를 직접 열어 주세요.');

  await new Promise<void>((resolve) => {
    const stop = () => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      ui.close().then(() => { console.log('\n[forgen] 규칙 화면을 껐어요.'); resolve(); });
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}
