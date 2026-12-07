import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { countUnfinishedHookRuns, recordHookStart } from '../src/hooks/shared/hook-timing.js';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hook-start-')); });
afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

describe('훅 시작 표식', () => {
  it('시작 표식을 pid 와 함께 남긴다', () => {
    const startLog = path.join(tmp, 'starts.jsonl');
    recordHookStart('session-recovery', 'SessionStart', startLog);
    const e = JSON.parse(fs.readFileSync(startLog, 'utf-8').trim());
    expect(e).toMatchObject({ hook: 'session-recovery', event: 'SessionStart', pid: process.pid });
  });

  it('끝 기록이 없는 시작을 시간 초과로 센다(최근 grace 이내 시작은 제외)', () => {
    const startLog = path.join(tmp, 'starts.jsonl');
    const timingLog = path.join(tmp, 'timing.jsonl');
    const now = 1_000_000;
    const line = (o: object) => `${JSON.stringify(o)}\n`;
    fs.writeFileSync(startLog, [
      line({ hook: 'session-recovery', at: now - 300_000, pid: 1 }), // 끝남
      line({ hook: 'session-recovery', at: now - 200_000, pid: 2 }), // 죽음
      line({ hook: 'session-recovery', at: now - 100_000, pid: 1 }), // pid 재사용, 죽음(끝 기록은 앞 호출 것)
      line({ hook: 'session-recovery', at: now - 1_000, pid: 3 }), // 아직 돌 수 있음
      line({ hook: 'other', at: now - 200_000, pid: 4 }),
    ].join(''));
    fs.writeFileSync(timingLog, line({ hook: 'session-recovery', ms: 2000, at: now - 298_000, pid: 1 }));
    expect(countUnfinishedHookRuns('session-recovery', { startLog, timingLog, nowMs: now })).toEqual({ started: 3, unfinished: 2 });
  });
});
