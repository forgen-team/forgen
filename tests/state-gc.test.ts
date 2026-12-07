/**
 * Invariant: state-gc prunes session-scoped files older than the retention
 * window and leaves aggregate jsonl logs / recent files untouched.
 *
 * Motivation (2026-04-21 audit): STATE_DIR accumulated 10,802 files across
 * 12 prefixes (checkpoint-, injection-cache-, modified-files-, etc.) with
 * no cleanup path. SessionStart hook scanned them linearly every session.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { pruneState, countSessionScopedFiles } from '../src/core/state-gc.js';

let sandbox: string;
let stateDir: string;
let outcomesDir: string;

function writeFileAt(p: string, mtimeMs: number, content = '{}'): void {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  fs.utimesSync(p, mtimeMs / 1000, mtimeMs / 1000);
}

describe('state-gc pruneState', () => {
  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'forgen-gc-test-'));
    stateDir = path.join(sandbox, 'state');
    outcomesDir = path.join(stateDir, 'outcomes');
    fs.mkdirSync(outcomesDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  it('7일보다 오래된 session-scoped 파일만 삭제한다', () => {
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60 * 1000;
    const recent = now - 2 * 24 * 60 * 60 * 1000;

    writeFileAt(path.join(stateDir, 'checkpoint-old.json'), old);
    writeFileAt(path.join(stateDir, 'injection-cache-old.json'), old);
    writeFileAt(path.join(stateDir, 'checkpoint-recent.json'), recent);

    const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
    expect(report.pruned).toBe(2);
    expect(fs.existsSync(path.join(stateDir, 'checkpoint-recent.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'checkpoint-old.json'))).toBe(false);
  });

  it('aggregate jsonl 로그(hook-errors, match-eval-log 등)는 건드리지 않는다', () => {
    const now = Date.now();
    const old = now - 30 * 24 * 60 * 60 * 1000;

    writeFileAt(path.join(stateDir, 'hook-errors.jsonl'), old);
    writeFileAt(path.join(stateDir, 'hook-timing.jsonl'), old);
    writeFileAt(path.join(stateDir, 'match-eval-log.jsonl'), old);
    writeFileAt(path.join(stateDir, 'implicit-feedback.jsonl'), old);
    writeFileAt(path.join(stateDir, 'solution-quarantine.jsonl'), old);

    const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
    expect(report.pruned).toBe(0);
    // 전체 5개 파일 모두 보존
    for (const f of ['hook-errors', 'hook-timing', 'match-eval-log', 'implicit-feedback', 'solution-quarantine']) {
      expect(fs.existsSync(path.join(stateDir, `${f}.jsonl`))).toBe(true);
    }
  });

  it('outcomes/*.jsonl (session-per-file)은 retention 적용 대상', () => {
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60 * 1000;
    const recent = now - 1 * 24 * 60 * 60 * 1000;

    writeFileAt(path.join(outcomesDir, 'session-old.jsonl'), old);
    writeFileAt(path.join(outcomesDir, 'session-recent.jsonl'), recent);

    const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
    expect(report.pruned).toBe(1);
    expect(fs.existsSync(path.join(outcomesDir, 'session-recent.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(outcomesDir, 'session-old.jsonl'))).toBe(false);
  });

  it('dry-run은 파일을 실제로 삭제하지 않는다 (default behavior)', () => {
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60 * 1000;
    writeFileAt(path.join(stateDir, 'checkpoint-old.json'), old);

    const report = pruneState({ stateDir, outcomesDir, now });
    expect(report.dryRun).toBe(true);
    expect(report.pruned).toBe(1); // pruned count counted, but not deleted
    expect(fs.existsSync(path.join(stateDir, 'checkpoint-old.json'))).toBe(true);
  });

  it('session-scoped prefix가 아닌 파일은 건드리지 않는다', () => {
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60 * 1000;

    writeFileAt(path.join(stateDir, 'agent-hashes.json'), old);
    writeFileAt(path.join(stateDir, 'context-guard.json'), old); // context- prefix included
    writeFileAt(path.join(stateDir, 'some-random-config.json'), old);

    const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
    // context- 파일은 prune. agent-hashes.json / some-random-config.json 은 보존
    expect(fs.existsSync(path.join(stateDir, 'agent-hashes.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'some-random-config.json'))).toBe(true);
    expect(fs.existsSync(path.join(stateDir, 'context-guard.json'))).toBe(false);
    expect(report.pruned).toBe(1);
  });

  it('countSessionScopedFiles는 삭제 없이 개수만 센다', () => {
    const now = Date.now();
    writeFileAt(path.join(stateDir, 'checkpoint-a.json'), now);
    writeFileAt(path.join(stateDir, 'injection-cache-b.json'), now);
    writeFileAt(path.join(stateDir, 'hook-errors.jsonl'), now);

    expect(countSessionScopedFiles(stateDir)).toBe(2);
  });

  it('bytesFreed는 실제 삭제된 파일 크기의 합', () => {
    const now = Date.now();
    const old = now - 10 * 24 * 60 * 60 * 1000;
    writeFileAt(path.join(stateDir, 'checkpoint-x.json'), old, 'x'.repeat(100));
    writeFileAt(path.join(stateDir, 'checkpoint-y.json'), old, 'y'.repeat(250));

    const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
    expect(report.bytesFreed).toBe(350);
  });

  describe('solution-cache-* / state/sessions/* (2026-12 실측 누적분)', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const sid = (n: number) => `${String(n).padStart(8, '0')}-aaaa-4bbb-8ccc-dddddddddddd`;
    let sessionsDir: string;

    beforeEach(() => {
      sessionsDir = path.join(stateDir, 'sessions');
    });

    it('solution-cache-* 는 14일 넘은 것만 지우고 최근 것은 남긴다 (비-UUID id 포함)', () => {
      const now = Date.now();
      writeFileAt(path.join(stateDir, `solution-cache-${sid(1)}.json`), now - 20 * DAY);
      writeFileAt(path.join(stateDir, 'solution-cache-ses_oldCodexId.json'), now - 20 * DAY);
      writeFileAt(path.join(stateDir, `solution-cache-${sid(2)}.json`), now - 1 * DAY);

      const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
      expect(report.breakdown.solutionCache).toBe(2);
      expect(fs.existsSync(path.join(stateDir, `solution-cache-${sid(1)}.json`))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, 'solution-cache-ses_oldCodexId.json'))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, `solution-cache-${sid(2)}.json`))).toBe(true);
    });

    it('state/sessions/*.json 은 오래된 것만 지우고, 최신 10개와 최근 파일은 남긴다', () => {
      const now = Date.now();
      // 오래된 15개 (30일 전부터 하루 간격 → 모두 14일 초과) + 최근 2개
      for (let i = 0; i < 15; i++) writeFileAt(path.join(sessionsDir, `${sid(i)}.json`), now - (30 - i) * DAY);
      writeFileAt(path.join(sessionsDir, `${sid(100)}.json`), now - 2 * DAY);
      writeFileAt(path.join(sessionsDir, `${sid(101)}.json`), now - 1 * DAY);

      const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
      const left = fs.readdirSync(sessionsDir);
      // 17개 중 최신 10개(최근 2 + 오래된 것 중 최신 8) 보존 → 7개 삭제
      expect(report.breakdown.sessionStates).toBe(7);
      expect(left).toHaveLength(10);
      expect(left).toContain(`${sid(100)}.json`);
      expect(left).toContain(`${sid(101)}.json`);
      expect(left).not.toContain(`${sid(0)}.json`); // 가장 오래된 것
      expect(left).toContain(`${sid(14)}.json`); // 오래된 것 중 가장 최신
    });

    it('활성 세션(최근 갱신된 세션 파일에 id 가 보임)의 state/sessions 파일은 오래돼도 남긴다', () => {
      const now = Date.now();
      // 최신 10개 보호를 넘기도록 오래된 파일 12개
      for (let i = 0; i < 12; i++) writeFileAt(path.join(sessionsDir, `${sid(i)}.json`), now - (40 - i) * DAY);
      // sid(0) 은 가장 오래됐지만 진행 중: 오늘도 checkpoint 가 갱신되고 있다
      writeFileAt(path.join(stateDir, `checkpoint-${sid(0)}.json`), now - 60 * 1000);
      // sid(1) 의 checkpoint 는 오래됨 → 활성 아님
      writeFileAt(path.join(stateDir, `checkpoint-${sid(1)}.json`), now - 20 * DAY);

      pruneState({ stateDir, outcomesDir, now, dryRun: false });
      expect(fs.existsSync(path.join(sessionsDir, `${sid(0)}.json`))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, `${sid(1)}.json`))).toBe(false);
    });

    it('state/sessions 안의 .json 이 아닌 파일·하위 디렉토리는 건드리지 않는다', () => {
      const now = Date.now();
      for (let i = 0; i < 12; i++) writeFileAt(path.join(sessionsDir, `${sid(i)}.json`), now - 30 * DAY);
      writeFileAt(path.join(sessionsDir, 'README.txt'), now - 30 * DAY);
      fs.mkdirSync(path.join(sessionsDir, 'sub.json'), { recursive: true });

      pruneState({ stateDir, outcomesDir, now, dryRun: false });
      expect(fs.existsSync(path.join(sessionsDir, 'README.txt'))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, 'sub.json'))).toBe(true);
    });

    it('dry-run 은 solution-cache·state/sessions 를 실제로 지우지 않고 대상만 센다', () => {
      const now = Date.now();
      writeFileAt(path.join(stateDir, `solution-cache-${sid(1)}.json`), now - 20 * DAY, 'x'.repeat(10));
      for (let i = 0; i < 12; i++) writeFileAt(path.join(sessionsDir, `${sid(i)}.json`), now - 30 * DAY, 'y'.repeat(5));

      const report = pruneState({ stateDir, outcomesDir, now });
      expect(report.dryRun).toBe(true);
      expect(report.breakdown.solutionCache).toBe(1);
      expect(report.breakdown.sessionStates).toBe(2);
      expect(report.bytesFreed).toBe(10 + 2 * 5);
      expect(fs.readdirSync(sessionsDir)).toHaveLength(12);
      expect(fs.existsSync(path.join(stateDir, `solution-cache-${sid(1)}.json`))).toBe(true);
    });

    it('이미 없는 디렉토리·파일에서도 오류 없이 0건으로 끝난다', () => {
      const emptySandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'forgen-gc-missing-'));
      try {
        const missingState = path.join(emptySandbox, 'nope');
        const report = pruneState({ stateDir: missingState, outcomesDir: path.join(missingState, 'outcomes'), dryRun: false });
        expect(report.pruned).toBe(0);
        expect(report.breakdown.sessionStates).toBe(0);
      } finally {
        fs.rmSync(emptySandbox, { recursive: true, force: true });
      }
    });

    it('목록에는 있으나 stat 이 실패하는 항목(끊어진 심볼릭 링크 = 스캔 직후 사라진 파일)도 오류 없이 건너뛴다', () => {
      const now = Date.now();
      for (let i = 0; i < 12; i++) writeFileAt(path.join(sessionsDir, `${sid(i)}.json`), now - 30 * DAY);
      fs.symlinkSync(path.join(sandbox, 'gone-target'), path.join(sessionsDir, `${sid(900)}.json`));
      fs.symlinkSync(path.join(sandbox, 'gone-target'), path.join(stateDir, `solution-cache-${sid(900)}.json`));
      writeFileAt(path.join(stateDir, `solution-cache-${sid(1)}.json`), now - 20 * DAY);

      let report: ReturnType<typeof pruneState> | undefined;
      expect(() => {
        report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
      }).not.toThrow();
      expect(report?.breakdown.sessionStates).toBe(2);
      expect(report?.breakdown.solutionCache).toBe(1);
    });

    it('7일과 14일 사이의 solution-cache·state/sessions 는 남기고, 기존 prefix 는 여전히 7일로 지운다', () => {
      const now = Date.now();
      // 14일 초과 파일이 최신 10개 보호에 걸리지 않도록, 더 새로운 파일 10개(7~14일)를 깐다
      for (let i = 0; i < 10; i++) writeFileAt(path.join(sessionsDir, `${sid(i)}.json`), now - 12 * DAY);
      writeFileAt(path.join(sessionsDir, `${sid(50)}.json`), now - 10 * DAY); // 7~14일 → 남김
      writeFileAt(path.join(sessionsDir, `${sid(51)}.json`), now - 15 * DAY); // 14일 초과, 최신 10개 밖 → 삭제
      writeFileAt(path.join(stateDir, `solution-cache-${sid(50)}.json`), now - 10 * DAY); // 7~14일 → 남김
      writeFileAt(path.join(stateDir, `solution-cache-${sid(51)}.json`), now - 15 * DAY); // 14일 초과 → 삭제
      writeFileAt(path.join(stateDir, `checkpoint-${sid(52)}.json`), now - 10 * DAY); // 기존 prefix: 7일 → 삭제

      const report = pruneState({ stateDir, outcomesDir, now, dryRun: false });
      expect(report.retentionDays).toBe(7);
      expect(report.sessionArtifactRetentionDays).toBe(14);
      expect(fs.existsSync(path.join(sessionsDir, `${sid(50)}.json`))).toBe(true);
      expect(fs.existsSync(path.join(sessionsDir, `${sid(51)}.json`))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, `solution-cache-${sid(50)}.json`))).toBe(true);
      expect(fs.existsSync(path.join(stateDir, `solution-cache-${sid(51)}.json`))).toBe(false);
      expect(fs.existsSync(path.join(stateDir, `checkpoint-${sid(52)}.json`))).toBe(false);
      expect(report.breakdown.stateFiles).toBe(1);
    });
  });
});
