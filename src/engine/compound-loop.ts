import * as fs from 'node:fs';
import * as path from 'node:path';
import { ME_SOLUTIONS, ME_RULES } from '../core/paths.js';
import { resolveScope } from '../core/scope-resolver.js';
import { serializeSolutionV3, extractSolutionTags, DEFAULT_EVIDENCE, slugify } from './solution-format.js';
import type { SolutionV3, SolutionType } from './solution-format.js';
import { mutateSolutionFile } from './solution-writer.js';

export interface CompoundInsight {
  id: string;
  type: 'solution' | 'rule' | 'convention' | 'pattern';
  title: string;
  content: string;
  scope: 'me' | 'team';
  /** 자동 분류: personal (개인 스타일) vs team (공통 패턴) */
  classification: 'personal' | 'team';
  /** 분류 근거 */
  reason: string;
  /** session = 예전 경로, manual = 사람이 직접 추가, auto = 자동 추출(러너, 0.8.0 K3) */
  source: 'session' | 'manual' | 'auto';
  /** 적용 조건·출처 (솔루션 `## Context` 칸). 없으면 빈 칸. */
  context?: string;
  /** 적용 프로젝트 키들 (없으면 전역). */
  projects?: string[];
  /** 0.8.0 K2: 추출된 세션 ID (재관측 판정). */
  sessionId?: string;
  /** 0.8.0 K1: 대화 요약에 실제로 있던 근거 인용. */
  grounding?: { kind: 'user' | 'assistant'; quote: string };
}

const MAX_EVIDENCE_SESSIONS = 20;

/**
 * 0.8.0 K2: 같은 이름의 자동 추출 교훈이 다른 세션에서 다시 나오면 새 파일을 만들지 않고 근거 세션을 더한다.
 * 이전에 없던 세션일 때만 재추출 +1. 같은 세션의 증분 추출은 세지 않는다. 상태는 바꾸지 않는다(검증은 오너 승인).
 *
 * "같은 교훈"의 판정은 추출 모델이 기존 이름을 그대로 쓴 것이다(프롬프트가 그렇게 시킨다). 본문 유사도는 쓰지 않는다:
 * 2026-11-25 실측에서 모델이 같은 교훈이라며 이름을 재사용한 쌍의 contentSimilarity 가 0.10·0.13 이었고,
 * 무관한 솔루션 7,140쌍의 상위 1% 가 0.074, 최댓값 0.152 라 어떤 임계로도 가를 수 없었다.
 * 잘못 합쳐도 검증은 오너 승인을 거치고, 승인 화면에 세션별 근거 인용이 나란히 보인다(grounding).
 * 돌려주는 값: 'reobserved' | 'same-session' | null(재관측 대상 아님 — 사람이 추가했거나 세션이 없음, 은퇴).
 */
function recordReobservation(filePath: string, insight: CompoundInsight): 'reobserved' | 'same-session' | null {
  if (insight.source !== 'auto' || !insight.sessionId) return null;
  let outcome: 'reobserved' | 'same-session' | null = null;
  mutateSolutionFile(filePath, (sol) => {
    const fm = sol.frontmatter;
    if (fm.status === 'retired') return false;
    // 0.8.0 이전 솔루션은 세션 기록이 없다. 러너가 Context 에 남긴 "세션 xxxxxxxx" 표식으로 원래 세션을 되살린다
    // (앞 8자리만 남아 있어 'legacy:' 접두로 구분). 같은 세션의 재실행을 재관측으로 세지 않기 위해서다.
    const legacy = /출처: .+ 세션 ([0-9a-f]{8}) \(\d{4}-\d{2}-\d{2}\), auto-compound/.exec(sol.context ?? '')?.[1];
    const sessions = fm.evidenceSessions?.length ? fm.evidenceSessions : legacy ? [`legacy:${legacy}`] : [];
    const sid = insight.sessionId as string;
    const seen = sessions.some((s) => s === sid || (s.startsWith('legacy:') && sid.startsWith(s.slice(7))));
    if (seen) { outcome = 'same-session'; return false; }
    fm.evidenceSessions = [...sessions, sid].slice(-MAX_EVIDENCE_SESSIONS);
    fm.evidence = { ...fm.evidence, reExtracted: (fm.evidence?.reExtracted ?? 0) + 1 };
    if (insight.grounding) fm.grounding = [...(fm.grounding ?? []), { ...insight.grounding, session: insight.sessionId }].slice(-5);
    outcome = 'reobserved';
    return true;
  });
  return outcome;
}

/** 키워드 기반으로 인사이트를 개인/팀으로 자동 분류 */
export function classifyInsight(title: string, content: string): { classification: 'personal' | 'team'; reason: string } {
  const teamKeywords = [
    'API', 'DB', 'database', 'migration', 'schema', 'deploy', 'CI', 'CD',
    'security', 'auth', 'permission', 'error handling', 'logging', 'monitoring',
    'convention', 'standard', 'guideline', 'rule', 'pattern', 'architecture',
    'naming', 'structure', 'review', 'test strategy', 'documentation',
    '에러 처리', '네이밍', '규칙', '규약', '표준', '패턴', '보안', '인증',
    '배포', '마이그레이션', '아키텍처', '로깅', '모니터링', '구조',
  ];

  const personalKeywords = [
    'shortcut', 'preference', 'my style', 'editor', 'workflow tip',
    'vim', 'vscode', 'alias', 'snippet', 'dotfile',
    '단축키', '내 스타일', '편의', '습관',
  ];

  const text = `${title} ${content}`.toLowerCase();
  const teamScore = teamKeywords.filter(kw => text.includes(kw.toLowerCase())).length;
  const personalScore = personalKeywords.filter(kw => text.includes(kw.toLowerCase())).length;

  if (teamScore > personalScore) {
    return { classification: 'team', reason: `team pattern (${teamScore} keyword matches)` };
  }
  if (personalScore > teamScore) {
    return { classification: 'personal', reason: `personal style (${personalScore} keyword matches)` };
  }
  return { classification: 'personal', reason: 'default (personal)' };
}

/**
 * Compound Loop — 이미 추출된 인사이트를 저장
 */
export async function runCompoundLoop(cwd: string, insights: CompoundInsight[]): Promise<{ saved: string[]; skipped: string[] }> {
  const saved: string[] = [];
  const skipped: string[] = [];
  const scope = resolveScope(cwd);

  for (const insight of insights) {
    try {
      const destPath = getDestPath(insight, scope.team?.name);
      if (!destPath) {
        skipped.push(`${insight.title}: cannot determine save path`);
        continue;
      }

      // 중복 체크
      let target = destPath;
      if (fs.existsSync(destPath)) {
        // 은퇴한 같은 이름의 솔루션: 내용이 비슷할 때만 복귀시킨다 (D6). 내용이 다르면 새 추출을 버리지 않고 다른 이름으로 저장한다.
        let differentFromRetired = false;
        if (insight.type === 'solution' || insight.type === 'pattern') {
          const { reopenIfReExtracted } = await import('./compound-lifecycle.js');
          const outcome = reopenIfReExtracted(path.basename(destPath, '.md'), insight.content, cwd);
          if (outcome === 'reopened') {
            saved.push(`${insight.scope}/${insight.type}: ${insight.title} (reopened from retired)`);
            continue;
          }
          if (outcome === 'different') {
            differentFromRetired = true;
            const base = destPath.replace(/\.md$/, '');
            let n = 2;
            while (fs.existsSync(`${base}-${n}.md`)) n++;
            target = `${base}-${n}.md`;
          }
        }
        if (!differentFromRetired) {
          const re = recordReobservation(destPath, insight);
          if (re === 'reobserved') { saved.push(`${insight.scope}/${insight.type}: ${insight.title} (re-observed in another session)`); continue; }
          skipped.push(`${insight.title}: already exists`);
          continue;
        }
      }

      // 디렉토리 생성
      fs.mkdirSync(path.dirname(target), { recursive: true });

      // 파일 저장
      const fileContent = formatInsight(insight, path.basename(target, '.md'));
      fs.writeFileSync(target, fileContent);
      saved.push(`${insight.scope}/${insight.type}: ${insight.title}`);
    } catch (err) {
      skipped.push(`${insight.title}: ${(err as Error).message}`);
    }
  }

  return { saved, skipped };
}

function getDestPath(insight: CompoundInsight, _teamPackName?: string): string | null {
  const fileName = `${slugify(insight.title)}.md`;

  if (insight.scope === 'me') {
    const dir = insight.type === 'rule' || insight.type === 'convention'
      ? ME_RULES
      : ME_SOLUTIONS;
    return path.join(dir, fileName);
  }

  // v1: 팀 scope 제거 — 모든 인사이트를 개인으로 저장
  const dir = insight.type === 'rule' || insight.type === 'convention'
    ? ME_RULES
    : ME_SOLUTIONS;
  return path.join(dir, fileName);
}

/** Map v1 CompoundInsight type to v3 SolutionType */
function mapInsightType(type: CompoundInsight['type']): SolutionType {
  switch (type) {
    case 'solution': return 'pattern';
    case 'pattern': return 'pattern';
    case 'rule': return 'decision';
    case 'convention': return 'decision';
    default: return 'pattern';
  }
}

/** Infer identifiers from title and content for Code Reflection matching */
function inferIdentifiers(title: string, content: string): string[] {
  const text = `${title} ${content}`;
  // Extract PascalCase words (likely class/component names)
  const pascalCase = text.match(/\b[A-Z][a-zA-Z0-9]{3,}\b/g) ?? [];
  // Extract camelCase words starting with lowercase (likely function names)
  const camelCase = text.match(/\b[a-z][a-zA-Z0-9]{3,}(?=[A-Z])\w*/g) ?? [];
  // Extract quoted strings that look like identifiers
  const quoted = text.match(/['"`]([a-zA-Z][a-zA-Z0-9-]{3,})['"`]/g)?.map(s => s.slice(1, -1)) ?? [];

  const all = [...new Set([...pascalCase, ...camelCase, ...quoted])]
    .filter(id => id.length >= 4 && id.length <= 50);

  return all.slice(0, 10); // max 10 identifiers
}

function formatInsight(insight: CompoundInsight, name?: string): string {
  const today = new Date().toISOString().split('T')[0];
  const solution: SolutionV3 = {
    frontmatter: {
      name: name ?? slugify(insight.title),
      version: 1,
      status: 'candidate',
      confidence: 0.5,
      type: mapInsightType(insight.type),
      scope: insight.scope as 'me' | 'team' | 'project',
      tags: extractSolutionTags(`${insight.title} ${insight.content}`),
      identifiers: inferIdentifiers(insight.title, insight.content),
      evidence: { ...DEFAULT_EVIDENCE },
      created: today,
      updated: today,
      statusSince: today,
      supersedes: null,
      extractedBy: insight.source === 'manual' ? 'manual' : 'auto',
      ...(insight.projects?.length ? { projects: insight.projects } : {}),
      ...(insight.sessionId ? { evidenceSessions: [insight.sessionId] } : {}),
      ...(insight.grounding ? { grounding: [{ ...insight.grounding, ...(insight.sessionId ? { session: insight.sessionId } : {}) }] } : {}),
    },
    context: insight.context ?? '',
    content: insight.content,
  };
  return serializeSolutionV3(solution);
}

// slugify is imported from solution-format.ts (single source of truth)

/** 팀 제안으로 저장 (.compound/proposals/) */
export function saveTeamProposals(insights: CompoundInsight[], cwd: string): void {
  const proposalsDir = path.join(cwd, '.compound', 'proposals');
  fs.mkdirSync(proposalsDir, { recursive: true });

  const date = new Date().toISOString().split('T')[0];
  const filename = `${date}-${Date.now()}.json`;
  fs.writeFileSync(
    path.join(proposalsDir, filename),
    JSON.stringify(insights, null, 2),
  );
}

/** .compound/proposals/ 에서 제안 파일 로드 */
export function loadProposals(proposalsDir: string): CompoundInsight[] {
  if (!fs.existsSync(proposalsDir)) return [];

  const files = fs.readdirSync(proposalsDir).filter(f => f.endsWith('.json'));
  const all: CompoundInsight[] = [];

  for (const file of files) {
    try {
      const content = fs.readFileSync(path.join(proposalsDir, file), 'utf-8');
      const parsed = JSON.parse(content);
      if (Array.isArray(parsed)) {
        all.push(...parsed);
      }
    } catch {
      // skip malformed files
    }
  }

  return all;
}

/** 제안 파일 정리 */
export function cleanProposals(proposalsDir: string): void {
  if (!fs.existsSync(proposalsDir)) return;

  const files = fs.readdirSync(proposalsDir).filter(f => f.endsWith('.json'));
  for (const file of files) {
    fs.unlinkSync(path.join(proposalsDir, file));
  }
}

/** CLI 핸들러: forgen compound */
export async function handleCompound(args: string[]): Promise<void> {
  const cwd = process.cwd();
  const scope = resolveScope(cwd);

  // --help 처리
  if (args.includes('--help') || args.includes('-h')) {
    console.log(`
  Usage: forgen compound [options]

  Default:
    forgen compound             Preview auto analysis from recent session/code changes
    forgen compound --save      Persist previewed insights

  Manual add:
    forgen compound --solution "title" "content"
    forgen compound --rule "title" "content"
    forgen compound --convention "title" "content"
    forgen compound --to team        Save to team scope

  Inspect & manage:
    forgen compound list             List saved entries (solutions and rules)
    forgen compound inspect <name>   Show saved entry details
    forgen compound remove <name>    Remove a saved entry
    forgen compound clean-stale      Retire solutions from removed extractors (C4 cleanup)
    forgen compound rollback --since 2026-03-20
                                     Rollback unused auto-extracted solutions since date

  Lifecycle:
    forgen compound --lifecycle [--apply]
                                     Preview promotion/demotion/circuit-breaker changes (--apply to write)
    forgen compound --verify <name>  Manually promote solution to verified
    forgen compound review [--approve <name...>]
                                     Lessons re-observed in 2+ sessions, waiting for your approval (only approval makes verified)
    forgen compound relabel [--apply|--undo]
                                     Fix auto-extracted solutions that were labelled manual (preview by default)

  Export/Import (whole store, tar.gz):
    forgen compound export [--output path]
                                     Export knowledge to tar.gz archive
    forgen compound import <path>    Import knowledge from archive (skip existing)

  Export/Import (per-pattern, JSON — with confidence + provenance):
    forgen compound export <name...> [--out file]
                                     Export named solutions/rules as a portable bundle
    forgen compound import <bundle.json> [--dry-run]
                                     Import a bundle (probation trust, never overwrites)

  Auto-extraction:
    forgen compound --pause-auto     Pause auto-extraction
    forgen compound --resume-auto    Resume auto-extraction

  Interactive:
    forgen compound interactive
`);
    return;
  }

  // --- manual add (defense-in-depth, 2026-08-20) ---
  // manual add(--solution/--rule/--convention/--pattern)를 아래 서브커맨드 dispatch 보다
  // 먼저 처리한다. dispatch 는 args.includes('remove'|'clean-stale'|...) 로 전체 인자를
  // 스캔하므로, add 의 위치인자(title/content)에 그런 토큰이 섞이면 삭제·정리 분기를
  // 탈취할 수 있다(argument confusion — auto-compound 러너가 untrusted 모델 출력을 넘기던
  // 경로에서 실증). type flag 는 add 전용이라 우선 처리해도 legit 동작 불변이며, 이렇게
  // 하면 title/content 가 dispatch 스캔에 아예 닿지 않는다. (러너측 대시-선두 가드에 더한 2중 방어)
  if (['--solution', '--rule', '--convention', '--pattern'].some(f => args.includes(f))) {
    await handleManualAdd(args, cwd, scope);
    return;
  }

  // --- export command ---
  // 통짜 tar.gz export(플래그만, positional 없음) vs 이름 지정 패턴 export를
  // positional 인자 유무로 구분한다. `compound export foo` = 패턴 export,
  // `compound export --output x` = 기존 whole-store export.
  if (args[0] === 'export') {
    const rest = args.slice(1);
    const hasPatternNames = rest.length > 0 && !rest[0].startsWith('--');
    if (hasPatternNames) {
      const { handleShareExport } = await import('./compound-share.js');
      await handleShareExport(rest);
    } else {
      const { handleExport } = await import('./compound-export.js');
      await handleExport(rest);
    }
    return;
  }

  // --- import command ---
  // 대상 파일이 JSON 패턴 번들인지 tar.gz 아카이브인지 확장자/매직바이트로
  // sniff해서 라우팅한다 (looksLikeShareBundle). 기존 tar.gz import 동작은
  // 그대로 유지.
  if (args[0] === 'import') {
    const rest = args.slice(1);
    const filePath = rest.find(a => !a.startsWith('--'));
    const { looksLikeShareBundle } = await import('./compound-share.js');
    if (filePath && looksLikeShareBundle(path.resolve(filePath))) {
      const { handleShareImport } = await import('./compound-share.js');
      await handleShareImport(rest);
    } else {
      const { handleImport } = await import('./compound-export.js');
      await handleImport(rest);
    }
    return;
  }

  // --pause-auto / --resume-auto
  if (args.includes('--pause-auto') || args.includes('pause-auto')) {
    const { pauseExtraction } = await import('./compound-extractor.js');
    pauseExtraction();
    console.log('  자동 추출이 중단되었습니다. resume-auto로 재개할 수 있습니다.\n');
    return;
  }

  if (args.includes('--resume-auto') || args.includes('resume-auto')) {
    const { resumeExtraction } = await import('./compound-extractor.js');
    resumeExtraction();
    console.log('  자동 추출이 재개되었습니다.\n');
    return;
  }

  // --- lifecycle command ---
  if (args.includes('--lifecycle') || args.includes('lifecycle')) {
    const { runLifecycleCheck } = await import('./compound-lifecycle.js');
    // 상태를 바꾸는 명령이라 기본은 미리보기. --apply 를 줘야 실제로 승급·강등·폐기한다.
    const apply = args.includes('--apply');
    const result = runLifecycleCheck('system', { dryRun: !apply });
    console.log(`\n  Compound Lifecycle Check${apply ? '' : ' (미리보기 — 아무것도 바꾸지 않았습니다)'}\n`);
    if (result.promoted.length) {
      console.log('  Promoted:');
      for (const p of result.promoted) console.log(`    ↑ ${p}`);
    }
    if (result.demoted.length) {
      console.log('  Demoted:');
      for (const d of result.demoted) console.log(`    ↓ ${d}`);
    }
    if (result.retired.length) {
      console.log('  Retired:');
      for (const r of result.retired) console.log(`    ✗ ${r}`);
    }
    if (result.contradictions.length) {
      console.log('  Contradictions:');
      for (const c of result.contradictions) console.log(`    ⚠ ${c}`);
    }
    if (!result.promoted.length && !result.demoted.length && !result.retired.length && !result.contradictions.length) {
      console.log('  No lifecycle changes needed.\n');
    } else if (!apply) {
      console.log('\n  적용하려면: forgen compound --lifecycle --apply');
    }
    console.log();
    return;
  }

  // --- verify command ---
  if (args.includes('--verify')) {
    const nameIdx = args.indexOf('--verify') + 1;
    const name = args[nameIdx];
    if (!name || name.startsWith('--')) {
      console.log('  Usage: forgen compound --verify <solution-name>\n');
      return;
    }
    const { verifySolution } = await import('./compound-lifecycle.js');
    if (verifySolution(name)) {
      console.log(`  ✓ "${name}" verified 상태로 승격됨\n`);
    } else {
      console.log(`  ✗ "${name}" 솔루션을 찾을 수 없거나 업데이트 실패\n`);
    }
    return;
  }

  // --- list command ---
  if (args.includes('list') || args.includes('--list')) {
    const { listSolutions } = await import('./compound-cli.js');
    listSolutions();
    return;
  }

  // --- inspect command ---
  if (args.includes('inspect') || args.includes('--inspect')) {
    const nameIdx = Math.max(args.indexOf('inspect'), args.indexOf('--inspect')) + 1;
    const name = args[nameIdx];
    if (!name || name.startsWith('--')) {
      console.log('  Usage: forgen compound inspect <solution-name>\n');
      return;
    }
    const { inspectSolution } = await import('./compound-cli.js');
    inspectSolution(name);
    return;
  }

  // --- clean-stale command (M-3 migration) ---
  if (args.includes('clean-stale') || args.includes('--clean-stale')) {
    const { cleanStaleSolutions } = await import('./compound-cli.js');
    cleanStaleSolutions();
    return;
  }

  // --- remove command ---
  if (args.includes('remove') || args.includes('--remove')) {
    const nameIdx = Math.max(args.indexOf('remove'), args.indexOf('--remove')) + 1;
    const name = args[nameIdx];
    if (!name || name.startsWith('--')) {
      console.log('  Usage: forgen compound remove <solution-name>\n');
      return;
    }
    const { removeSolution } = await import('./compound-cli.js');
    removeSolution(name);
    return;
  }

  // --- reopen / retired (D6: 은퇴 복귀 경로) ---
  if (args[0] === 'reopen') {
    const name = args[1];
    if (!name || name.startsWith('--')) { console.log('  Usage: forgen compound reopen <solution-name>\n'); return; }
    const { reopenSolution } = await import('./compound-lifecycle.js');
    const r = reopenSolution(name, process.cwd(), { keepLevel: true }); // 오너가 직접 친 명령 — 은퇴 전 수준 유지
    if (r.ok) console.log(`\n  ✓ Reopened: ${name} (이전 은퇴 사유: ${r.previous}) → ${r.status ?? 'candidate'}\n`);
    else console.log(`\n  Reopen 실패: ${name} (${r.reason})\n`);
    return;
  }
  if (args[0] === 'deactivate') {
    const name = args[1];
    if (!name || name.startsWith('--')) { console.log('  Usage: forgen compound deactivate <solution-name>   (사용자가 끔 — retiredReason=manual, 자동 복귀 없음)\n'); return; }
    const { deactivateSolution } = await import('./compound-lifecycle.js');
    console.log(deactivateSolution(name) ? `\n  ✓ Deactivated: ${name} (manual). 되돌리기: forgen compound reopen ${name}\n` : `\n  Deactivate 실패: ${name} (없거나 이미 은퇴)\n`);
    return;
  }
  if (args[0] === 'review') {
    (await import('./solution-review.js')).handleReview(args.slice(1));
    return;
  }
  if (args[0] === 'relabel') {
    (await import('./solution-review.js')).handleRelabel(args.slice(1));
    return;
  }
  if (args[0] === 'retired') {
    const { listRetired } = await import('./compound-cli.js');
    listRetired();
    return;
  }

  // --- retag command ---
  if (args.includes('retag') || args.includes('--retag')) {
    const { retagSolutions } = await import('./compound-cli.js');
    retagSolutions(args.includes('--apply')); // 상태를 바꾸므로 기본은 미리보기
    return;
  }

  // --- evidence command (negative 캐시를 사건 로그 계산값에 맞춤, 기본은 미리보기) ---
  if (args[0] === 'evidence') {
    const { reconcileSolutionEvidence } = await import('./evidence-events.js');
    const apply = args.includes('--apply');
    const rows = reconcileSolutionEvidence({ apply });
    console.log(`\n  negative 증거: 저장값과 사건 로그 계산값이 다른 해법 ${rows.length}개 (${apply ? '적용함' : '미리보기'})`);
    for (const r of rows) {
      const base = r.baseline !== undefined ? `  [기준선 ${r.baseline} = min(저장값, 주입 ${r.injected})]` : '';
      console.log(`    ${r.solution} [${r.status}]  ${r.stored} → ${r.computed}${base}`);
    }
    if (!apply && rows.length > 0) console.log('  적용하려면: forgen compound evidence --apply');
    console.log('');
    return;
  }

  // --- habits command (습관 로그를 솔루션에서 behavior 로 분리) ---
  if (args[0] === 'habits' || args.includes('--habits')) {
    const { migrateHabitLogs } = await import('./compound-cli.js');
    migrateHabitLogs(args.includes('--apply'));
    return;
  }

  // --- rollback command ---
  if (args.includes('rollback') || args.includes('--rollback')) {
    const sinceIdx = args.indexOf('--since');
    const since = sinceIdx !== -1 ? args[sinceIdx + 1] : undefined;
    if (!since) {
      console.log('  Usage: forgen compound rollback --since YYYY-MM-DD [--dry-run]\n');
      return;
    }
    const dryRun = args.includes('--dry-run');
    const { rollbackSolutions } = await import('./compound-cli.js');
    rollbackSolutions(since, { dryRun });
    return;
  }

  // --- retire command (P3: dead 솔루션 archive) ---
  if (args.includes('retire') || args.includes('--retire')) {
    const { handleCompoundRetire } = await import('./compound-retire.js');
    await handleCompoundRetire(args);
    return;
  }

  // --- explicit interactive command ---
  if (args.includes('interactive') || args.includes('--interactive')) {
    await interactiveCompound(cwd, scope);
    return;
  }

  // --- preview-first default mode ---
  if (args.length === 0) {
    const { previewExtraction } = await import('./compound-extractor.js');
    const result = await previewExtraction(cwd);

    console.log('\n  Compound Preview\n');
    console.log(`  Scope: ${scope.summary}`);
    console.log();

    if (result.preview.length === 0) {
      console.log(`  No auto-analysis preview available${result.reason ? `: ${result.reason}` : '.'}`);
      console.log('  Run `forgen compound --save` after meaningful code changes, or `forgen compound interactive` for manual capture.\n');
      return;
    }

    console.log('  Preview only — nothing was saved.\n');
    for (const [index, insight] of result.preview.entries()) {
      console.log(`  ${index + 1}. [${insight.type}] ${insight.name}`);
      console.log(`     ${insight.content.split('\n')[0]}`);
    }

    if (result.skipped.length > 0) {
      console.log('\n  Skipped:');
      for (const entry of result.skipped.slice(0, 5)) {
        console.log(`    - ${entry}`);
      }
    }

    console.log('\n  Run `forgen compound --save` to persist this preview.\n');
    return;
  }

  // --- auto save mode ---
  if (args.includes('--save')) {
    (await import('../core/frozen-features.js')).recordFrozenUse('compound-save', { notice: true });
    const { runExtraction } = await import('./compound-extractor.js');
    const sessionId = `compound-cli-${Date.now()}`;
    const result = await runExtraction(cwd, sessionId);

    console.log('\n  Compound Save\n');
    console.log(`  Scope: ${scope.summary}`);
    console.log();

    if (result.extracted.length === 0 && result.skipped.length === 0) {
      console.log(`  No insights saved${result.reason ? `: ${result.reason}` : '.'}\n`);
      return;
    }

    for (const saved of result.extracted) {
      console.log(`  ✓ Saved: ${saved}`);
    }
    for (const skipped of result.skipped) {
      console.log(`  ─ Skipped: ${skipped}`);
    }
    if (result.reason) {
      console.log(`  Reason: ${result.reason}`);
    }
    console.log();
    return;
  }

  // 인자가 없거나 알 수 없는 플래그만 있으면 수동 추가/interactive가 아닌 것으로 간주
  const knownFlags = [
    '--solution', '--rule', '--convention', '--pattern', '--to', '--pause-auto', '--resume-auto',
    '--lifecycle', '--apply', '--verify', '--save', '--interactive', '--project',
    'list', 'inspect', 'remove', 'rollback', 'retag', 'lifecycle', 'habits', '--habits', 'reopen', 'retired', 'deactivate', 'review', 'relabel',
    '--list', '--inspect', '--remove', '--rollback', '--retag', '--since', 'interactive',
    'export', 'import', '--output', '--out', '--dry-run',
  ];
  const hasTypeFlag = knownFlags.some(f => args.includes(f));

  if (!hasTypeFlag) {
    console.error(`  Unknown compound arguments: ${args.join(' ')}\n  Run \`forgen compound --help\` for usage.\n`);
    process.exitCode = 1;
    return;
  }

  await handleManualAdd(args, cwd, scope);
}

/**
 * 수동 인사이트 추가 (--solution/--rule/--convention/--pattern).
 * handleCompound 에서 두 경로로 호출된다:
 *  (1) hoisted early-dispatch — type flag 가 있으면 서브커맨드 스캔 전에 즉시(arg-confusion 방어).
 *  (2) fallthrough — type flag 없이 다른 known flag(예: --to)만 있는 legacy 경로(동작 보존).
 */
async function handleManualAdd(
  args: string[],
  cwd: string,
  scope: ReturnType<typeof resolveScope>,
): Promise<void> {
  console.log('\n  Compound Loop — Accumulating insights\n');
  console.log(`  Scope: ${scope.summary}`);
  console.log();

  const type = args.includes('--solution') ? 'solution' as const
    : args.includes('--rule') ? 'rule' as const
    : args.includes('--convention') ? 'convention' as const
    : 'pattern' as const;

  const scopeTarget = args.includes('--to')
    ? (args[args.indexOf('--to') + 1] === 'team' ? 'team' as const : 'me' as const)
    : 'me' as const;

  // --solution/--rule 다음 인자들이 제목과 내용 (-- 접두사 인자 필터)
  const typeFlag = `--${type}`;
  const flagIdx = args.indexOf(typeFlag);
  // --context <text>: 값이 위치 인자로 새지 않도록 플래그와 함께 제거.
  const ctxIdx = args.indexOf('--context');
  const context = ctxIdx !== -1 ? args[ctxIdx + 1] : undefined;
  // 0.8.0 K1~K3: 러너가 넘기는 값 — 출처(--source auto), 세션(--session), 근거 인용(--quote-kind, --quote). 값과 함께 뺀다.
  let rest = args;
  const takeOpt = (name: string): string | undefined => {
    const i = rest.indexOf(name);
    if (i === -1) return undefined;
    const v = rest[i + 1];
    if (v === undefined || v.startsWith('--')) { rest = [...rest.slice(0, i), ...rest.slice(i + 1)]; return undefined; }
    rest = [...rest.slice(0, i), ...rest.slice(i + 2)];
    return v;
  };
  const sourceOpt = takeOpt('--source');
  const sessionOpt = takeOpt('--session');
  const quoteKind = takeOpt('--quote-kind');
  const quoteOpt = takeOpt('--quote');
  const prjIdx = rest.indexOf('--project');
  const projectOpt = prjIdx !== -1 && rest[prjIdx + 1] && !rest[prjIdx + 1].startsWith('--') ? rest[prjIdx + 1].toLowerCase() : undefined;
  const argsNoPrj = prjIdx !== -1 ? [...rest.slice(0, prjIdx), ...rest.slice(prjIdx + 2)] : rest;
  const ctxIdx2 = argsNoPrj.indexOf('--context');
  const argsNoCtx = ctxIdx2 !== -1 ? [...argsNoPrj.slice(0, ctxIdx2), ...argsNoPrj.slice(ctxIdx2 + 2)] : argsNoPrj;
  const positionalArgs = argsNoCtx.slice(argsNoCtx.indexOf(typeFlag) + 1).filter(a => !a.startsWith('--'));
  const title = positionalArgs[0];
  const content = positionalArgs.slice(1).join(' ');

  if (!title) {
    console.log('  A title is required.');
    console.log('  Usage: forgen compound --solution "title" "content"');
    return;
  }

  const { classification, reason } = classifyInsight(title, content || title);

  const insight: CompoundInsight = {
    id: `c-${Date.now()}`,
    type,
    title,
    content: content || title,
    scope: scopeTarget,
    classification,
    reason,
    source: sourceOpt === 'auto' ? 'auto' : 'manual',
    ...(context && !context.startsWith('--') ? { context: context.slice(0, 600) } : {}),
    ...(projectOpt ? { projects: [projectOpt] } : {}),
    ...(sessionOpt && /^[A-Za-z0-9._-]{1,128}$/.test(sessionOpt) ? { sessionId: sessionOpt } : {}),
    ...(quoteOpt && (quoteKind === 'user' || quoteKind === 'assistant') ? { grounding: { kind: quoteKind, quote: quoteOpt.slice(0, 300) } } : {}),
  };

  const result = await runCompoundLoop(cwd, [insight]);

  for (const s of result.saved) {
    console.log(`  ✓ Saved: ${s}`);
  }
  for (const s of result.skipped) {
    console.log(`  ─ Skipped: ${s}`);
  }
  console.log();
}

async function interactiveCompound(cwd: string, scope: ReturnType<typeof resolveScope>): Promise<void> {
  console.log("\n  Forgen Compound — Today's insights\n");
  console.log(`  Scope: ${scope.summary}`);
  console.log();

  // Non-interactive mode: 대화 없이 안내만 출력
  if (!process.stdin.isTTY) {
    console.log('  Non-interactive environment. Add insights via manual mode.\n');
    console.log('  Usage:');
    console.log('    forgen compound --solution "title" "content"');
    console.log('    forgen compound --rule "title" "content"');
    console.log('    forgen compound --convention "title" "content"');
    console.log('    forgen compound --to team          Save to team scope\n');
    console.log('  Interactive mode: run `forgen compound interactive` in a TTY environment\n');
    return;
  }

  const readline = await import('node:readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const prompt = (q: string) => new Promise<string>(resolve => rl.question(q, resolve));

  const insights: CompoundInsight[] = [];

  console.log('  Enter insights. Press enter on empty line to finish.\n');

  let idx = 1;
  while (true) {
    const title = await prompt(`  [${idx}] Title (empty=quit): `);
    if (!title.trim()) break;

    const content = await prompt('      Content: ');
    const typeChoiceStr = await prompt('      Type (1=solution 2=rule 3=convention 4=pattern) [1]: ');
    const typeMap = { '1': 'solution', '2': 'rule', '3': 'convention', '4': 'pattern' } as const;
    const insightType = typeMap[typeChoiceStr.trim() as keyof typeof typeMap] ?? 'solution';
    const { classification, reason } = classifyInsight(title, content);

    const insight: CompoundInsight = {
      id: `c-${Date.now()}-${idx}`,
      type: insightType,
      title: title.trim(),
      content: content.trim(),
      classification,
      reason,
      scope: classification === 'team' ? 'team' : 'me',
      source: 'manual',
    };
    insights.push(insight);

    const icon = classification === 'team' ? '👥' : '👤';
    console.log(`      → ${icon} ${classification} (${reason})\n`);
    idx++;
  }

  if (insights.length === 0) {
    console.log('  No insights.\n');
    rl.close();
    return;
  }

  // Show summary and let user adjust
  console.log('\n  ── Classification results ──\n');
  for (let i = 0; i < insights.length; i++) {
    const ins = insights[i];
    const icon = ins.classification === 'team' ? '👥 Team' : '👤 Personal';
    console.log(`  ${i + 1}. [${icon}] ${ins.title}`);
  }

  console.log('\n  Enter number to toggle classification (e.g. 2=team→personal), enter to confirm');
  const changes = await prompt('  > ');
  if (changes.trim()) {
    for (const num of changes.split(/[,\s]+/)) {
      const changeIdx = parseInt(num, 10) - 1;
      if (changeIdx >= 0 && changeIdx < insights.length) {
        insights[changeIdx].classification = insights[changeIdx].classification === 'team' ? 'personal' : 'team';
        insights[changeIdx].scope = insights[changeIdx].classification === 'team' ? 'team' : 'me';
      }
    }
  }

  // Save — runCompoundLoop을 통해 타입별 올바른 경로에 저장
  const personal = insights.filter(i => i.classification === 'personal');
  const team = insights.filter(i => i.classification === 'team');

  if (personal.length > 0) {
    const result = await runCompoundLoop(cwd, personal);
    for (const s of result.saved) console.log(`\n  ✓ Saved: ${s}`);
    for (const s of result.skipped) console.log(`  ─ Skipped: ${s}`);
  }

  // Save team to .compound/proposals/ (for later propose)
  if (team.length > 0) {
    saveTeamProposals(team, cwd);
    console.log(`  ✓ ${team.length} team rule candidate(s) saved (.compound/proposals/)`);
    console.log('  → Run forgen propose to share with the team.\n');
  }

  rl.close();
}
