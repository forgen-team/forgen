/**
 * Forgen — MCP Solution Reader
 *
 * MCP 도구 핸들러를 위한 비즈니스 로직 파사드.
 * 기존 solution-index, solution-matcher, solution-format 모듈을 조합하여
 * 검색/목록/읽기/통계 기능을 제공합니다.
 *
 * 설계 결정:
 *   - MCP 도구 핸들러가 직접 fs/path를 다루지 않도록 격리
 *   - Hook injection(push)과 독립: 세션 캐시/버짓 적용 안 함
 *   - compound-read는 전문 반환 (축약 없음), compound-search는 요약만
 *   - prompt injection 필터는 동일하게 적용 (보안 일관성)
 *   - 인덱스 캐시는 isIndexStale()에 의존 (resetIndexCache 미사용)
 *     → 디렉토리 mtime이 변하지 않으면 캐시 재사용 (성능)
 */

import * as fs from 'node:fs';
import { ME_SOLUTIONS, PACKS_DIR } from '../core/paths.js';
import { logMatchDecision } from '../engine/match-eval-log.js';
import { maskBlockedTokens } from '../engine/phrase-blocklist.js';
import type { SolutionStatus, SolutionType } from '../engine/solution-format.js';
import {
  expandCompoundTags,
  expandQueryBigrams,
  expandQueryKoreanStems,
  extractSolutionTags,
  parseSolutionV3,
} from '../engine/solution-format.js';
import type { SolutionDirConfig } from '../engine/solution-index.js';
import { getOrBuildIndex, scanSolutionDirs, defaultSolutionDirs as sharedDefaultSolutionDirs } from '../engine/solution-index.js';
import { buildReviewQueue, reviewSummaryLine } from '../engine/solution-review.js';
import { calculateRelevance, shouldRejectByR4T3Rules } from '../engine/solution-matcher.js';
import { mutateSolutionFile } from '../engine/solution-writer.js';
import { solutionInScope, solutionProjectWeight } from '../engine/solution-scope.js';
import { projectKeyFor } from '../store/rule-scope.js';
import { defaultNormalizer } from '../engine/term-normalizer.js';
import { filterSolutionContent } from '../hooks/prompt-injection-filter.js';

// ── 타입 ──

export interface SearchOptions {
  dirs?: SolutionDirConfig[];
  type?: SolutionType;
  status?: SolutionStatus;
  limit?: number;
  /** 프로젝트 범위 판정용 작업 디렉터리 (없으면 프로젝트 밖으로 본다). */
  cwd?: string;
}

export interface ListOptions {
  dirs?: SolutionDirConfig[];
  status?: SolutionStatus;
  type?: SolutionType;
  scope?: 'me' | 'team' | 'project' | 'universal';
  sort?: 'confidence' | 'updated' | 'name';
}

export interface SolutionSummary {
  name: string;
  status: SolutionStatus;
  confidence: number;
  type: SolutionType;
  scope: 'me' | 'team' | 'project' | 'universal';
  tags: string[];
}

export interface SearchResult extends SolutionSummary {
  relevance: number;
  matchedTags: string[];
}

export interface SolutionDetail {
  name: string;
  status: SolutionStatus;
  confidence: number;
  type: SolutionType;
  scope: 'me' | 'team' | 'project' | 'universal';
  tags: string[];
  identifiers: string[];
  context: string;
  content: string;
}

export interface SolutionStats {
  /** 디스크의 활성(은퇴 아님) 솔루션 수. 색인 상한과 무관하다. */
  total: number;
  /** 그중 검색 색인에 들어간 수 (습관 로그·상한 초과분은 빠진다). */
  indexed: number;
  retiredCount: number;
  /**
   * 승인율(approval rate) = (verified + mature) / (활성 + 은퇴), 디스크 기준 %.
   * 0.9.8 까지 "Extraction precision" 으로 표기했고 분모가 색인 상한(500)으로 잘렸다. 정의는 그대로다.
   */
  approvalRate: number | null;
  /** 승인 대기열 크기(근거 세션 최소치 이상인 후보·실험, 3분류 합) — 'me' 스코프 디렉터리 기준. */
  pendingReview: number;
  /** 승인 대기열 3분류 건수와 요약 한 줄. 대표 이름은 분류별 점수순 3개만. */
  reviewQueue: {
    recommend: number; judge: number; leave: number; insufficient: number; summary: string;
    top: { recommend: string[]; judge: string[]; leave: string[] };
  };
  byStatus: Record<SolutionStatus, number>;
  byType: Record<SolutionType, number>;
  byScope: Record<'me' | 'team' | 'project' | 'universal', number>;
}

// ── 디렉토리 해석 ──

/** 기본 솔루션 디렉토리 목록 — hook 매칭과 같은 함수(solution-index)를 쓴다. */
export const defaultSolutionDirs = sharedDefaultSolutionDirs;

// ── 검색 ──

/**
 * 쿼리 텍스트로 솔루션을 검색합니다.
 * 태그 기반 Jaccard 매칭 + confidence 가중치.
 * Hook injection과 달리 세션 캐시/버짓 없이 순수 검색.
 *
 * 인덱스 캐시: getOrBuildIndex() 내부의 isIndexStale()이
 * 디렉토리 mtime을 비교하여 변경 시에만 재구축합니다.
 */
export function searchSolutions(query: string, options?: SearchOptions): SearchResult[] {
  const dirs = options?.dirs ?? defaultSolutionDirs();
  const limit = options?.limit ?? 10;

  const index = getOrBuildIndex(dirs);

  const queryTagsRaw = extractSolutionTags(query);
  if (queryTagsRaw.length === 0) return [];

  // R4-T2: mask query tokens that belong to blocked English compounds
  // ("performance review", "system architecture", etc.) BEFORE bigram
  // expansion or canonical normalization runs. See `phrase-blocklist.ts`
  // for the rationale and `solution-matcher.rankCandidates` for the
  // mirror of this same step in the hook path. If every prompt tag
  // gets masked, the query carries no dev-context signal and we return
  // an empty result list.
  const queryTags = maskBlockedTokens(query.toLowerCase(), queryTagsRaw);
  if (queryTags.length === 0) return [];

  // T2: normalize query ONCE outside the per-entry loop and reuse for every
  // calculateRelevance call. Matches the same hot-path optimization in
  // solution-matcher.rankCandidates.
  //
  // R4-T1: layer adjacent-token bigram expansion BEFORE canonical
  // normalization so compound query phrases like "api keys" produce the
  // `api-key`/`apikey`/`api-keys` candidates that hit hyphenated solution
  // tags via direct intersection. This mirrors the same change in
  // solution-matcher.rankCandidates so hook and MCP paths stay consistent.
  // hook(rankCandidates)과 같은 확장 순서 — 한국어 활용형 어간 회복 포함.
  const queryTagsWithBigrams = expandQueryKoreanStems(expandQueryBigrams(queryTags));
  const normalizedPromptTags = defaultNormalizer.normalizeTerms(queryTagsWithBigrams);

  const results: SearchResult[] = [];

  const projectKey = options?.cwd ? projectKeyFor(options.cwd) : null;

  for (const entry of index.entries) {
    if (options?.type && entry.type !== options.type) continue;
    if (options?.status && entry.status !== options.status) continue;
    if (!solutionInScope(entry.projects, projectKey)) continue;

    // R4-T1: solution-side compound expansion. See the matching block in
    // solution-matcher.rankCandidates for the rationale (separation of
    // matching set from Jaccard union for normalization stability).
    const entryTagsExpanded = expandCompoundTags(entry.tags);

    // R4-T2: pass `queryTags` (already masked above) so the union
    // denominator inside calculateRelevance uses the post-mask set, in
    // sync with the matching step.
    const result = calculateRelevance(queryTags, entry.tags, entry.confidence, {
      normalizedPromptTags,
      solutionTagsExpanded: entryTagsExpanded,
    }) as {
      relevance: number;
      matchedTags: string[];
    };

    // 태그 매칭 + 이름 매칭: 솔루션 이름에 쿼리 단어가 포함되면 boost
    // Compute name match FIRST so R4-T3 cannot silently drop a candidate
    // with strong name-match evidence.
    const nameWords = entry.name.toLowerCase().split(/[-_]/);
    const nameMatchCount = queryTags.filter((t) => nameWords.includes(t)).length;
    const nameBoost = nameMatchCount * 0.1;

    // R4-T3: orchestration-layer specificity guards (mirror of the
    // matching block in solution-matcher.rankCandidates). Reject single-
    // tag matches that lack a corroborating signal. Name-match hits are
    // the MCP-path equivalent of the hook path's identifier boost and
    // bypass the R4-T3 gate — a nameMatchCount > 0 is strong evidence.
    let tagRelevance = result.relevance;
    let tagMatches = result.matchedTags;
    if (
      nameMatchCount === 0 &&
      tagMatches.length > 0 &&
      shouldRejectByR4T3Rules(queryTags, tagMatches)
    ) {
      tagRelevance = 0;
      tagMatches = [];
    }

    if (tagMatches.length === 0 && nameMatchCount === 0) continue;

    results.push({
      name: entry.name,
      status: entry.status,
      confidence: entry.confidence,
      type: entry.type,
      scope: entry.scope,
      tags: entry.tags,
      relevance: (tagRelevance + nameBoost) * solutionProjectWeight(entry.projects, projectKey),
      matchedTags: [
        ...tagMatches,
        ...queryTags.filter((t) => nameWords.includes(t) && !tagMatches.includes(t)),
      ],
    });
  }

  results.sort((a, b) => b.relevance - a.relevance);
  const top = results.slice(0, limit);

  // T3: ranking-decision log for offline analysis. Fail-open via logger's
  // own try/catch. `source: 'mcp'` distinguishes this from the hook path.
  // `rankedTopN` here equals the post-`limit` slice the caller receives —
  // MCP path has no further filtering, so for this source ranked == returned.
  // Skip when limit is 0 (caller doesn't care about results).
  if (limit > 0) {
    logMatchDecision({
      source: 'mcp',
      rawQuery: query,
      normalizedQuery: normalizedPromptTags,
      candidates: top.map((r) => ({
        name: r.name,
        relevance: r.relevance,
        matchedTerms: r.matchedTags,
      })),
      rankedTopN: top.slice(0, 5).map((r) => r.name),
    });
  }

  return top;
}

// ── 목록 ──

/** 솔루션 요약 목록을 반환합니다 (필터/정렬 지원). */
export function listSolutions(options?: ListOptions): SolutionSummary[] {
  const dirs = options?.dirs ?? defaultSolutionDirs();

  const index = getOrBuildIndex(dirs);

  let entries = index.entries.map((e) => ({
    name: e.name,
    status: e.status,
    confidence: e.confidence,
    type: e.type,
    scope: e.scope,
    tags: e.tags,
  }));

  if (options?.status) entries = entries.filter((e) => e.status === options.status);
  if (options?.type) entries = entries.filter((e) => e.type === options.type);
  if (options?.scope) entries = entries.filter((e) => e.scope === options.scope);

  const sort = options?.sort ?? 'confidence';
  if (sort === 'confidence') {
    entries.sort((a, b) => b.confidence - a.confidence);
  } else if (sort === 'name') {
    entries.sort((a, b) => a.name.localeCompare(b.name));
  }

  return entries;
}

// ── 읽기 ──

/**
 * 이름으로 솔루션 전문을 읽습니다.
 *
 * MCP는 온디맨드이므로 truncation 없이 전문을 반환합니다.
 * 이것이 hook injection(1500자 캡)과의 핵심 차이입니다.
 * Prompt injection 필터만 적용합니다.
 */
export function readSolution(
  name: string,
  options?: { dirs?: SolutionDirConfig[]; skipEvidence?: boolean },
): SolutionDetail | null {
  const dirs = options?.dirs ?? defaultSolutionDirs();

  const index = getOrBuildIndex(dirs);

  const entry = index.entries.find((e) => e.name === name);
  if (!entry) return null;

  let fileContent: string;
  try {
    // Security: symlink을 통한 임의 파일 읽기 방지
    const fstat = fs.lstatSync(entry.filePath);
    if (fstat.isSymbolicLink()) return null;
    // Safety: 비정상적으로 큰 파일 거부 (100KB)
    if (fstat.size > 100 * 1024) return null;
    fileContent = fs.readFileSync(entry.filePath, 'utf-8');
  } catch {
    return null;
  }

  const parsed = parseSolutionV3(fileContent);
  if (!parsed) return null;

  // 보안: prompt injection 필터
  const contentFilter = filterSolutionContent(parsed.content);
  if (contentFilter.verdict === 'block') return null;

  const contextFilter = filterSolutionContent(parsed.context);
  if (contextFilter.verdict === 'block') return null;

  // Pull(MCP) 경로: evidence에 기여 — sessions + reflected 카운트 증가
  // PR2b: solution-writer.mutateSolutionFile로 통합. lock + fresh re-read로 race 방지.
  if (!options?.skipEvidence) {
    mutateSolutionFile(entry.filePath, (sol) => {
      sol.frontmatter.evidence.sessions += 1;
      sol.frontmatter.evidence.reflected += 1;
      return true;
    });
  }

  return {
    name: entry.name,
    status: entry.status,
    confidence: entry.confidence,
    type: entry.type,
    scope: entry.scope,
    tags: entry.tags,
    identifiers: entry.identifiers,
    context: contextFilter.sanitized,
    content: contentFilter.sanitized,
  };
}

// ── 통계 ──

/** 솔루션 통계 (status별, type별, scope별 카운트). 색인이 아니라 디스크의 실제 파일을 센다. */
export function getSolutionStats(options?: { dirs?: SolutionDirConfig[] }): SolutionStats {
  const dirs = options?.dirs ?? defaultSolutionDirs();
  const stats: SolutionStats = {
    total: 0,
    indexed: getOrBuildIndex(dirs).entries.length,
    retiredCount: 0,
    approvalRate: null,
    pendingReview: 0,
    reviewQueue: { recommend: 0, judge: 0, leave: 0, insufficient: 0, summary: '', top: { recommend: [], judge: [], leave: [] } },
    byStatus: { experiment: 0, candidate: 0, verified: 0, mature: 0, retired: 0 },
    byType: {
      pattern: 0,
      solution: 0,
      decision: 0,
      troubleshoot: 0,
      'anti-pattern': 0,
      convention: 0,
    },
    byScope: { me: 0, team: 0, project: 0, universal: 0 },
  };

  // 색인과 같은 파일별 파싱 캐시를 쓴다 (바뀐 파일만 다시 읽음). 깨진 frontmatter 는 세지 않는다.
  for (const { scope, files } of scanSolutionDirs(dirs)) {
    for (const { record } of files) {
      if (record.kind === 'malformed' || !record.status) continue;
      if (record.status in stats.byStatus) stats.byStatus[record.status]++;
      if (record.kind === 'retired') {
        stats.retiredCount++;
        continue;
      }
      stats.total++;
      if (record.type && record.type in stats.byType) stats.byType[record.type]++;
      if (scope in stats.byScope) stats.byScope[scope]++;
    }
  }
  for (const { dir, scope } of dirs) {
    if (scope !== 'me' || !fs.existsSync(dir)) continue;
    try {
      const q = buildReviewQueue(dir);
      const rq = stats.reviewQueue;
      rq.recommend += q.recommend.length; rq.judge += q.judge.length; rq.leave += q.leave.length; rq.insufficient += q.insufficient;
      for (const c of ['recommend', 'judge', 'leave'] as const) rq.top[c].push(...q[c].slice(0, 3).map((e) => e.name));
    } catch { /* 폴더 문제는 0으로 */ }
  }
  {
    const rq = stats.reviewQueue;
    stats.pendingReview = rq.recommend + rq.judge + rq.leave;
    for (const c of ['recommend', 'judge', 'leave'] as const) rq.top[c] = rq.top[c].slice(0, 3);
    rq.summary = reviewSummaryLine(rq);
  }

  const approved = stats.byStatus.verified + stats.byStatus.mature;
  const denominator = stats.total + stats.retiredCount;
  if (denominator > 0) stats.approvalRate = Math.round((approved / denominator) * 100);
  return stats;
}
