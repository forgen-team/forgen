/**
 * Forgen — PostToolUse Handlers (extracted from post-tool-use.ts)
 *
 * Compound negative/success 신호 감지, 컨텍스트 실패 카운터,
 * 솔루션 negative evidence 업데이트 등 post-tool 분석 핸들러.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { createLogger } from '../core/logger.js';
import { atomicWriteJSON } from './shared/atomic-write.js';
import { withFileLockSync } from './shared/file-lock.js';
import { sanitizeId } from './shared/sanitize-id.js';
import { incrementEvidence } from '../engine/solution-writer.js';
import { recordSolutionNegative } from '../engine/evidence-events.js';
import { classifyMatch, shouldAttribute } from '../engine/term-matcher.js';
import { detectErrorPattern } from './post-tool-use.js';
import { STATE_DIR } from '../core/paths.js';

const log = createLogger('post-tool-handlers');
const CONTEXT_SIGNALS_PATH = path.join(STATE_DIR, 'context-signals.json');

/** 세션의 실패 카운터 증가 (컨텍스트 신호 수집, lock 보호) */
export function incrementFailureCounter(sessionId: string): void {
  try {
    withFileLockSync(CONTEXT_SIGNALS_PATH, () => {
      let signals: Record<string, unknown> = {};
      if (fs.existsSync(CONTEXT_SIGNALS_PATH)) {
        signals = JSON.parse(fs.readFileSync(CONTEXT_SIGNALS_PATH, 'utf-8'));
        if (signals.sessionId !== sessionId) signals = {};
      }
      signals.sessionId = sessionId;
      signals.previousFailures = ((signals.previousFailures as number) ?? 0) + 1;
      signals.updatedAt = new Date().toISOString();
      atomicWriteJSON(CONTEXT_SIGNALS_PATH, signals);
    });
  } catch (e) { log.debug('context signals write failed — failure count may be lost', e); }
}

/** Compound v3: detect negative signals after tool execution */
export function checkCompoundNegative(toolName: string, toolResponse: string, sessionId: string): void {
  if (toolName !== 'Bash') return;
  if (!toolResponse || toolResponse.length < 5) return;

  const negativePatterns = [
    /error\s*TS\d+/i,
    /BUILD FAILED/i,
    /test.*fail/i,
    /FAIL\s+tests?\//i,
    /npm ERR!/i,
    /exit code [1-9]/i,
    /compilation error/i,
    /SyntaxError/i,
  ];

  const isNegative = negativePatterns.some(p => p.test(toolResponse));
  if (!isNegative) return;

  const cachePath = path.join(STATE_DIR, `injection-cache-${sanitizeId(sessionId)}.json`);
  if (!fs.existsSync(cachePath)) return;

  try {
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf-8'));
    if (!Array.isArray(cache.solutions)) return;

    // PR3: term-matcher로 word-boundary 매칭 + NEGATIVE_TERM_BLOCKLIST +
    // match strength classification. 이전 substring 매칭은 `api` 솔루션이
    // `rapid build failed`에 잘못 매칭되는 등 over-attribution이 심각했다.
    const experiments = cache.solutions.filter((s: { status: string }) => s.status === 'experiment');
    for (const sol of experiments) {
      const classification = classifyMatch(
        toolResponse,
        Array.isArray(sol.identifiers) ? sol.identifiers : [],
        Array.isArray(sol.tags) ? sol.tags : [],
      );
      // 'strong' (identifier 매칭) 또는 'multi' (tag ≥2 매칭)만 attribute.
      // 'weak' (tag 1개)는 귀속 불확실 — 로그에 ok:null 로 남기되 세지 않는다. 'none' 은 기록하지 않는다.
      if (!shouldAttribute(classification)) {
        if (classification.strength === 'weak') recordSolutionNegative(sol.name, sessionId, { uncertain: true });
        continue;
      }

      // 사건 로그(evidence-events.jsonl)가 진실이고 frontmatter 는 캐시다. 같은 세션·해법은 한 번만 센다 —
      // 이전에는 Bash 실패마다 +1 이라 주입 2회인 해법에 negative 413 이 쌓였다.
      if (recordSolutionNegative(sol.name, sessionId)) updateNegativeEvidence(sol.name);
    }
  } catch (e) {
    log.debug('compound negative 체크 실패', e);
  }
}

/** Compound v3: Micro-extraction — detect success moments and return hint */
export function getCompoundSuccessHint(toolName: string, toolResponse: string, sessionId: string): string {
  if (toolName !== 'Bash' || !toolResponse) return '';
  if (detectErrorPattern(toolResponse)) return '';

  const hints: string[] = [];

  if (/\d+\s*(passed|tests?\s*passed)|all\s*tests?\s*pass/i.test(toolResponse) && !/fail|error/i.test(toolResponse)) {
    hints.push('Tests passed — record effective patterns with /compound');
  }
  if (/build\s*(succeeded|success|done)|compiled?\s*successfully/i.test(toolResponse)) {
    hints.push('Build success — record implementation patterns with /compound');
  }

  try {
    if (fs.existsSync(CONTEXT_SIGNALS_PATH)) {
      const signals = JSON.parse(fs.readFileSync(CONTEXT_SIGNALS_PATH, 'utf-8'));
      if (signals.sessionId === sessionId && ((signals.previousFailures as number) ?? 0) >= 2) {
        hints.push('Error resolved after multiple failures — record the root cause and fix with /compound');
        signals.previousFailures = 0;
        atomicWriteJSON(CONTEXT_SIGNALS_PATH, signals);
      }
    }
  } catch (e) { log.debug('error resolution detection failed', e); }

  if (hints.length === 0) return '';
  return `<compound-success-hint>\n${hints.map(h => `- ${h}`).join('\n')}\n</compound-success-hint>`;
}

/**
 * negative 캐시(frontmatter) +1. 사건 로그에 새로 세어진 사건(recordSolutionNegative → true)일 때만 부른다.
 * PR2b: solution-writer.incrementEvidence로 위임. lock + fresh re-read + atomic write.
 */
export function updateNegativeEvidence(solutionName: string): void {
  incrementEvidence(solutionName, 'negative');
}
