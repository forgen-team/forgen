#!/usr/bin/env node

const nodeVersion = parseInt(process.version.slice(1).split('.')[0], 10);
if (nodeVersion < 20) {
  console.error(`[Forgen] Node.js 20 or higher is required. Current: ${process.version}`);
  process.exit(1);
}

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { helpKo } from './help-ko.js';
import { fileURLToPath } from 'node:url';
import { prepareHarness, isFirstRun } from './core/harness.js';
import { spawnClaudeWithResume } from './core/spawn.js';
import { resolveLaunchContext } from './services/session.js';
import type { DefaultHost } from './store/profile-store.js';
// global-config is used by harness internally

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const pkgJson = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'package.json'), 'utf-8'));
const PKG_VERSION: string = pkgJson.version ?? '0.0.0';

const launchContext = resolveLaunchContext(process.argv.slice(2));
const args = launchContext.args;
const runtime = launchContext.runtime;

// ---------------------------------------------------------------------------
// Command Registry — "쓸수록 나를 더 잘 아는 Claude"에 필요한 것만
// ---------------------------------------------------------------------------

interface Command {
  name: string;
  aliases?: string[];
  description: string;
  handler: (args: string[]) => Promise<void>;
}

const commands: Command[] = [
  {
    name: 'forge',
    description: 'Personalization single entry (--onboarding|--profile|--export|--reset)',
    handler: async (args) => {
      const { handleForge } = await import('./forge/cli.js');
      await handleForge(args);
    },
  },
  {
    name: 'compound',
    description: 'Preview/save compound insights and manage accumulated knowledge (subcmd: sweep)',
    handler: async (args) => {
      // ADR-011: 시간-기반 compound backstop. cron 에서 `forgen compound sweep` 호출.
      if (args[0] === 'sweep') {
        const { compoundSweepCli } = await import('./core/compound-sweep-cli.js');
        compoundSweepCli(args.slice(1));
        return;
      }
      // ADR-012: Haiku 추출 동의 토글. `forgen compound consent on|off|status`
      if (args[0] === 'consent') {
        const { getHaikuConsentState, setHaikuCompoundConsent, HAIKU_SCOPE_TEXT, apiBillingNote } = await import('./core/compound-consent.js');
        const sub = args[1];
        if (sub === 'on' || sub === 'off') {
          setHaikuCompoundConsent(sub === 'on');
          console.log(`[forgen] auto-compound Haiku 추출: ${sub === 'on' ? '활성(ON)' : '비활성(OFF)'}. (결정론 룰 승급은 항상 동작)`);
        } else {
          const s = getHaikuConsentState();
          console.log(
            `[forgen] auto-compound Haiku 추출: ${s.enabled ? 'ON' : 'OFF'} (source: ${s.source})\n` +
            `  ON  (기본값) = ${HAIKU_SCOPE_TEXT}\n` +
            (apiBillingNote() ? `  ! ${apiBillingNote()}\n` : '') +
            '  OFF = 결정론 교정→룰 승급·세션 검색만 (전송 없음)\n' +
            '  변경: forgen compound consent on|off  (env: FORGEN_AUTO_COMPOUND=1 / FORGEN_NO_AUTO_COMPOUND=1)',
          );
        }
        return;
      }
      const { handleCompound } = await import('./engine/compound-loop.js');
      await handleCompound(args);
    },
  },
  {
    name: 'skill',
    description: 'Skill management (promote|list)',
    handler: async (args) => {
      const sub = args[0];
      if (sub === 'promote' && args[1]) {
        const { promoteSolution } = await import('./engine/skill-promoter.js');
        const outIdx = args.indexOf('--out');
        const result = promoteSolution(args[1], {
          install: args.includes('--install'),
          out: outIdx >= 0 ? args[outIdx + 1] : undefined,
          force: args.includes('--force'),
        });
        if (result.success) {
          console.log(`\n  ✓ Promoted: ${args[1]}\n${(result.paths ?? []).map((p) => `    ${p}`).join('\n')}\n`);
        } else {
          console.log(`\n  ✗ ${result.reason}\n`);
          process.exitCode = 1;
        }
      } else if (sub === 'list') {
        const { listSkills } = await import('./engine/skill-promoter.js');
        const skills = listSkills();
        if (skills.length === 0) {
          console.log('\n  No promoted skills yet. Use `forgen skill promote <solution-name>`\n');
        } else {
          console.log(`\n  Promoted Skills (${skills.length}):\n`);
          for (const s of skills) {
            console.log(`    ${s.name} [${s.status}] ${s.description}`);
          }
          console.log('');
        }
      } else {
        console.log('  Usage:\n    forgen skill promote <solution-name> [--install] [--out <dir>] [--force]\n    forgen skill list');
        if (sub) { console.error(`[forgen] Unknown skill subcommand: ${sub}`); process.exitCode = 1; }
      }
    },
  },
  {
    name: 'project',
    description: 'Project keys: group several folders (repos or not) under one key — forgen project add|list|remove',
    handler: async (args) => {
      const { handleProject } = await import('./core/project-cli.js');
      handleProject(args);
    },
  },
  {
    name: 'eval',
    description: 'Measure recall on your own prompts: forgen eval recall-sample|recall-label|recall-score (data stays in ~/.forgen/eval)',
    handler: async (args) => {
      const { handleEval } = await import('./core/recall-eval.js');
      await handleEval(args);
    },
  },
  {
    name: 'way',
    description: 'Your way of working: summary, export to other models, import, collect host memory',
    handler: async (args) => {
      const { handleWay } = await import('./way/cli.js');
      await handleWay(args);
    },
  },
  {
    name: 'block',
    description: 'Judge a block receipt: forgen block <id|prefix> --ok | --fp [--reason "..."] (ADR-017 D1)',
    handler: async (args) => {
      const { handleBlock } = await import('./core/block-cli.js');
      await handleBlock(args);
    },
  },
  {
    name: 'status',
    description: 'Unified status: forgen status [--compound|--profile|--rules|--blocks [N]|--overview|--live|--turn|--health]',
    handler: async (args) => {
      const { handleStatus } = await import('./core/status-cli.js');
      await handleStatus(args);
    },
  },
  {
    name: 'audit',
    description: 'Audit host memory read-only: CLAUDE.md layers, .claude/rules, auto memory, AGENTS.md, forgen rules (forgen audit [tokens|recurrence|baseline|review|score] [--folder p] [--json] [--timing])',
    handler: async (args) => {
      const { handleAudit } = await import('./audit/cli.js');
      await handleAudit(args);
    },
  },
  {
    name: 'fix',
    description: 'Prescriptions from the audit: forgen fix --list | <id> [--apply] | --kind <kind|all> --apply | --undo <id|all> | --report (snapshot first, never commits)',
    handler: async (args) => {
      const { handleFix } = await import('./audit/fix-cli.js');
      await handleFix(args);
    },
  },
  {
    name: 'learn',
    description: 'Solution maintenance: fix-up | quarantine | fitness',
    handler: async (args) => {
      const { handleLearn } = await import('./engine/learn-cli.js');
      await handleLearn(args);
    },
  },
  {
    name: 'statusline',
    description: 'Compact HUD for Claude Code statusLine (reads stdin JSON). `statusline install [--force|--chain]` registers it in settings.json; `statusline --after "<cmd>"` appends the forgen line after another statusline',
    handler: async (args) => {
      if (args[0] === 'install') {
        const { handleStatuslineInstall } = await import('./core/statusline-install.js');
        await handleStatuslineInstall(args.slice(1));
        return;
      }
      const { handleStatusline } = await import('./core/statusline-cli.js');
      await handleStatusline(args);
    },
  },
  {
    name: 'config',
    description: 'Configuration (hooks [--regenerate])',
    handler: async (args) => {
      const sub = args[0];
      if (sub === 'hooks') {
        if (args.includes('--regenerate')) {
          const { writeHooksJson } = await import('./hooks/hooks-generator.js');
          const hooksDir = path.join(process.cwd(), 'hooks');
          const result = writeHooksJson(hooksDir, { cwd: process.cwd(), runtime });
          console.log(`[forgen] hooks.json regenerated: ${result.active} active, ${result.disabled} disabled`);
        } else {
          const { displayHookStatus } = await import('./core/config-hooks.js');
          await displayHookStatus(process.cwd());
        }
      } else if (sub === 'default-host') {
        const value = args[1];
        const valid = new Set(['claude', 'codex', 'ask']);
        if (value === undefined) {
          const { getDefaultHost } = await import('./store/profile-store.js');
          const current = getDefaultHost();
          console.log(`  current default_host: ${current ?? '(unset → claude fallback)'}`);
          console.log('  Usage: forgen config default-host {claude|codex|ask}');
        } else if (!valid.has(value)) {
          console.log(`  Invalid value: ${value}. Use one of: claude, codex, ask`);
          process.exit(1);
        } else {
          const { setDefaultHost } = await import('./store/profile-store.js');
          const ok = setDefaultHost(value as DefaultHost);
          if (!ok) {
            console.log('  ✗ Profile not found. Run `forgen forge --onboarding` first.');
            process.exit(1);
          }
          console.log(`  ✓ default_host set to: ${value}`);
        }
      } else {
        console.log('Usage:\n  forgen config hooks [--regenerate]\n  forgen config default-host [claude|codex|ask]');
        if (sub) { console.error(`[forgen] Unknown config subcommand: ${sub}`); process.exitCode = 1; }
      }
    },
  },
  {
    name: 'mcp',
    description: 'MCP server management (list|templates|add|remove)',
    handler: async (args) => {
      const { handleMcp } = await import('./core/mcp-config.js');
      await handleMcp(args);
    },
  },
  {
    name: 'init',
    description: 'Initialize project',
    handler: async (args) => {
      const { handleInit } = await import('./core/init.js');
      await handleInit(args);
    },
  },
  {
    name: 'install',
    description: 'Install forgen into a host. Usage: forgen install [claude|codex|opencode|both] [--dry-run] [--no-mcp] [--no-notify] [--no-verify-skill]',
    handler: async (args) => {
      const knownSubs = new Set(['claude', 'codex', 'opencode', 'both']);
      const target = args[0] && knownSubs.has(args[0]) ? args[0] : args[0]?.startsWith('--') ? undefined : args[0];
      if (target !== undefined && !knownSubs.has(target)) {
        console.log('Usage:\n  forgen install [claude|codex|opencode|both] [--dry-run] [--no-mcp] [--no-notify] [--no-verify-skill]\n\n  No arg → interactive 3-choice (Claude/Codex/Both). opencode: 명시 타겟(P1 실험적).\n  --no-notify: Codex config.toml 에 notify 폴백을 등록하지 않음.\n  --no-verify-skill: Claude ~/.claude/skills/verify 를 설치하지 않음.');
        console.error(`[forgen] Unknown install target: ${target}`);
        process.exitCode = 1;
        return;
      }
      const dryRun = args.includes('--dry-run');
      const registerMcp = !args.includes('--no-mcp');
      const { runInstall, renderResult, resolvePkgRootFromBinary } = await import('./host/install-orchestrator.js');
      const pkgRoot = resolvePkgRootFromBinary(import.meta.url);
      const result = await runInstall({
        target, pkgRoot, dryRun, registerMcp,
        registerNotify: !args.includes('--no-notify'),
        installVerifySkill: !args.includes('--no-verify-skill'),
      });
      if (result === null) {
        console.log('\n  [forgen] Install skipped.');
        return;
      }
      console.log(renderResult(result, dryRun));
      if (result.claude?.errors.length) process.exitCode = 1;
    },
  },
  {
    name: 'maintenance',
    description: 'Maintenance utilities (--backfill [--phase A|B|all] [--force] [--dry-run])',
    handler: async (args) => {
      if (args.includes('--backfill')) {
        const phaseArg = args[args.indexOf('--phase') + 1] as 'A' | 'B' | 'all' | undefined;
        const phase: 'A' | 'B' | 'all' = (phaseArg === 'A' || phaseArg === 'B' || phaseArg === 'all') ? phaseArg : 'A';
        const force = args.includes('--force');
        const dryRun = args.includes('--dry-run');
        const { runBackfill } = await import('./core/observability-backfill.js');
        try {
          const result = await runBackfill({ phase, force, dryRun });
          const dryTag = dryRun ? ' [dry-run]' : '';
          console.log(`\n  [forgen] Backfill complete${dryTag}:`);
          console.log(`    Phase A — matched: ${result.phaseA.matched}, surfaced: ${result.phaseA.surfaced}, acted_on: ${result.phaseA.acted_on}`);
          if (phase !== 'A') console.log(`    Phase B — acted_on: ${result.phaseB.acted_on}`);
          console.log(`    Total: ${result.total} events, ${result.durationMs}ms\n`);
        } catch (e) {
          console.error(`  [forgen] Backfill 실패: ${e instanceof Error ? e.message : String(e)}`);
          console.error('  --force 플래그로 강행하거나 --dry-run 으로 미리 확인하세요.');
          process.exit(1);
        }
      } else {
        console.log('Usage:\n  forgen maintenance --backfill [--phase A|B|all] [--force] [--dry-run]');
        if (args.length > 0) { console.error(`[forgen] Unknown maintenance option: ${args.join(' ')}`); process.exitCode = 1; }
      }
    },
  },
  {
    name: 'dev',
    description: 'Developer/maintenance utilities: dev <probe-workflow|migrate|regress-map>',
    handler: async (args) => {
      const { handleDev } = await import('./core/dev-cli.js');
      await handleDev(args);
    },
  },
  {
    name: 'notepad',
    description: 'Notepad (show|add|clear)',
    handler: async (args) => {
      const { handleNotepad } = await import('./core/notepad.js');
      await handleNotepad(args);
    },
  },
  {
    name: 'inspect',
    description: 'v1 state inspector (profile|rules|evidence|session)',
    handler: async (args) => {
      (await import('./core/frozen-features.js')).recordFrozenUse('inspect', { notice: true });
      const { handleInspect } = await import('./core/inspect-cli.js');
      await handleInspect(args);
    },
  },
  {
    name: 'doctor',
    description: 'Diagnostics (--quick fast check, --prune-state GC, --repair auto-fix, --reclaim legacy-rules scan)',
    handler: async (args) => {
      const { runDoctor } = await import('./core/doctor.js');
      const failed = await runDoctor({
        pruneState: args.includes('--prune-state'),
        repair: args.includes('--repair'),
        quick: args.includes('--quick'),
        reclaim: args.includes('--reclaim'),
        verbose: args.includes('--verbose'),
      });
      if (failed > 0) process.exitCode = 1;
    },
  },
  // install --plugin 제거됨 — postinstall이 유일한 설치 경로
  // 수동 재설치: node scripts/postinstall.js
  {
    name: 'uninstall',
    description: 'Remove forgen from settings [--force] [--purge (also deletes ~/.forgen/)]',
    handler: async (args) => {
      const { handleUninstall } = await import('./core/uninstall.js');
      await handleUninstall(process.cwd(), {
        force: args.includes('--force'),
        purge: args.includes('--purge'),
      });
    },
  },
  {
    name: 'rule',
    aliases: ['rules'],
    description: 'Rule management (list|suppress|activate|scan|health-scan|classify|merge-mined|unmerge)',
    handler: async (args) => {
      await handleRuleNamespace(args);
    },
  },
  {
    name: 'classify-enforce',
    aliases: ['rule-classify'],
    description: '[alias: rule classify] Propose enforce_via for rules (ADR-001 migration).',
    handler: async (args) => {
      const { handleClassifyEnforce } = await import('./engine/classify-enforce-cli.js');
      await handleClassifyEnforce(args);
    },
  },
  {
    name: 'rule-meta-scan',
    description: '[alias: rule health-scan] Scan drift for stuck-loop events and demote Mech-A rules.',
    handler: async (args) => {
      const { handleRuleMetaScan } = await import('./engine/lifecycle/meta-cli.js');
      await handleRuleMetaScan(args);
    },
  },
  {
    name: 'lifecycle-scan',
    description: '[alias: rule scan] Run all rule lifecycle triggers (T1~T5 + Meta).',
    handler: async (args) => {
      const { handleLifecycleScan } = await import('./engine/lifecycle/lifecycle-cli.js');
      await handleLifecycleScan(args);
    },
  },
  {
    name: 'workflows',
    description: 'Install/list forgen dynamic-workflow templates (install [--project] | list).',
    handler: async (args) => {
      const { handleWorkflows } = await import('./core/workflows-cli.js');
      await handleWorkflows(args);
    },
  },
  {
    name: 'changelog',
    description: 'Auto-summarize changes since last release tag (conventional commits).',
    handler: async () => {
      const { handleChangelog } = await import('./core/changelog-cli.js');
      await handleChangelog();
    },
  },
  {
    name: 'suppress-rule',
    description: '[alias: rule suppress] Disable a rule by id/prefix. Hard rules refused.',
    handler: async (args) => {
      const { handleSuppressRule } = await import('./engine/rule-toggle-cli.js');
      await handleSuppressRule(args);
    },
  },
  {
    name: 'activate-rule',
    description: '[alias: rule activate] Re-activate a suppressed rule by id/prefix.',
    handler: async (args) => {
      const { handleActivateRule } = await import('./engine/rule-toggle-cli.js');
      await handleActivateRule(args);
    },
  },
];

// ---------------------------------------------------------------------------
// `forgen rule <subcommand>` — user-facing namespace (R9-IA1)
// Thin dispatcher that routes to existing handlers. Top-level legacy commands
// (suppress-rule, activate-rule, lifecycle-scan, rule-meta-scan, classify-enforce)
// remain as backward-compatible aliases.
// ---------------------------------------------------------------------------
async function handleRuleNamespace(args: string[]): Promise<void> {
  const sub = args[0];
  const rest = args.slice(1);

  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(`
  forgen rule — manage personalization rules

  Usage:
    forgen rule list                       List all rules (alias: inspect rules)
    forgen rule suppress <id-or-prefix>    Disable a rule (hard rules refused)
    forgen rule activate <id-or-prefix>    Re-activate a suppressed rule
    forgen rule scan [--apply]             Run lifecycle triggers (promote/demote/retire)
    forgen rule health-scan [--apply]      Scan drift → Mech downgrade candidates
    forgen rule classify [--apply] [--force]
                                           Propose enforce_via for legacy rules
    forgen rule unmerge-cluster <id>       Undo a W3-2 correction-cluster merge (restore originals)
    forgen rule revive <id-or-prefix> [--reason ".."]   Bring a removed/archived rule back as permanent
    forgen rule snapshot                   Snapshot rules, corrections, solutions
    forgen rule restore [<name> --yes]     List snapshots or restore one
    forgen rule set-project <id> <key>|--global         Limit a rule to one project
    forgen rule classify-projects --project <key> --keywords a,b [--apply]
    forgen rule classify-projects --from-sessions [--apply [id...]] [--no-llm]  Suggest scopes from where each correction happened (+ Haiku content check)
    forgen rule import-pack <pack> [--project <key>] [--apply]
    forgen rule merge-mined [--apply]      ADR-017 D3: merge mined (auto:) rules among themselves,
                                           link same-concept ones to explicit rules (dry-run by default)
    forgen rule unmerge <id>               Restore originals of a merged/linked rule (alias of unmerge-cluster)
    forgen rule recover [--apply <id...>]  Find your corrections that did not survive as active rules
    forgen rule unflag [--apply]           Clear review flags set only by the conflict detector (T5); preview by default
    forgen rule review [--keep|--suppress <id...>]  Review flagged rules by cause (correction / repeated blocks / bypass)
    forgen rule dedupe [--apply]           Merge active rules with the same sentence; preview by default
    forgen rule candidates                 Mined rules waiting for a second session before injection
    forgen rule enforce <id-or-prefix>     Turn on blocking for a rule (semantic rules only record by default)
    forgen rule merge-explicit [--apply <id...>]  list proposed merges (with ids); apply only the listed ids
    forgen rule restore-demoted [--apply]  restore precision-auto-demoted (advise) rules to their previous mode (preview by default)
    forgen rule advise <id-or-prefix>      Record-only mode (no block); hard rules refused
    forgen rule pin <id-or-prefix> [--write]   Pin a must-keep rule (also written to ~/.claude/rules/forgen-pinned.md)
    forgen rule unpin <id-or-prefix> [--write] Unpin a rule
    forgen rule pins [--write]             List pins + candidates; preview (or write) the pinned block
`);
    return;
  }

  if (['restore-demoted', 'revive', 'recover', 'unflag', 'unmerge', 'unmerge-cluster'].includes(sub)) {
    const { recordFrozenUse } = await import('./core/frozen-features.js');
    recordFrozenUse('rule-recovery', { notice: true });
  }
  switch (sub) {
    case 'pin':
    case 'unpin':
    case 'pins': {
      const { handlePinCommand } = await import('./core/pin-cli.js');
      await handlePinCommand(sub, rest);
      return;
    }
    case 'list': {
      if (rest.includes('--json')) {
        const { buildRuleList } = await import('./core/rule-list-json.js');
        console.log(JSON.stringify(buildRuleList({ archive: rest.includes('--archive') }), null, 2));
        return;
      }
      const { handleInspect } = await import('./core/inspect-cli.js');
      await handleInspect(['rules', ...rest]);
      return;
    }
    case 'suppress': {
      const { handleSuppressRule } = await import('./engine/rule-toggle-cli.js');
      await handleSuppressRule(rest);
      return;
    }
    case 'activate': {
      const { handleActivateRule } = await import('./engine/rule-toggle-cli.js');
      await handleActivateRule(rest);
      return;
    }
    case 'scan': {
      const { handleLifecycleScan } = await import('./engine/lifecycle/lifecycle-cli.js');
      await handleLifecycleScan(rest);
      return;
    }
    case 'health-scan': {
      const { handleRuleMetaScan } = await import('./engine/lifecycle/meta-cli.js');
      await handleRuleMetaScan(rest);
      return;
    }
    case 'classify': {
      const { handleClassifyEnforce } = await import('./engine/classify-enforce-cli.js');
      await handleClassifyEnforce(rest);
      return;
    }
    case 'enforce':
    case 'advise': {
      const { handleEnforceMode } = await import('./engine/rule-toggle-cli.js');
      await handleEnforceMode(rest, sub === 'advise' ? 'advise' : 'block');
      return;
    }
    case 'merge-explicit': {
      const { handleMergeExplicit } = await import('./engine/rule-toggle-cli.js');
      await handleMergeExplicit(rest);
      return;
    }
    case 'restore-demoted': {
      const { handleRestoreDemoted } = await import('./engine/rule-toggle-cli.js');
      await handleRestoreDemoted(rest);
      return;
    }
    case 'set-project':
    case 'classify-projects':
    case 'import-pack': {
      const { handleSetProject, handleClassifyProjects, handleImportPack } = await import('./engine/rule-project-cli.js');
      if (sub === 'set-project') handleSetProject(rest);
      else if (sub === 'classify-projects') await handleClassifyProjects(rest);
      else handleImportPack(rest);
      return;
    }
    case 'revive': {
      const { handleRuleRevive } = await import('./engine/rule-recovery-cli.js');
      handleRuleRevive(rest);
      return;
    }
    case 'recover': {
      const { handleRuleRecover } = await import('./engine/rule-recovery-cli.js');
      handleRuleRecover(rest);
      return;
    }
    case 'dedupe': {
      const { handleRuleDedupe } = await import('./engine/rule-dedupe.js');
      handleRuleDedupe(rest);
      return;
    }
    case 'candidates': {
      const { handleRuleCandidates } = await import('./engine/rule-candidates.js');
      handleRuleCandidates(rest);
      return;
    }
    case 'review': {
      const { handleRuleReview } = await import('./engine/rule-review.js');
      handleRuleReview(rest);
      return;
    }
    case 'unflag': {
      const { handleRuleUnflag } = await import('./engine/lifecycle/t5-hygiene.js');
      handleRuleUnflag(rest);
      return;
    }
    case 'snapshot': {
      const { handleRuleSnapshot } = await import('./engine/rule-recovery-cli.js');
      handleRuleSnapshot();
      return;
    }
    case 'restore': {
      const { handleRuleRestore } = await import('./engine/rule-recovery-cli.js');
      handleRuleRestore(rest);
      return;
    }
    case 'merge-mined': {
      // ADR-017 D3: 채굴 룰 병합(채굴끼리) + explicit 동개념 링크. 기본 dry-run.
      const { handleMergeMined } = await import('./engine/mined-rule-merge-cli.js');
      await handleMergeMined(rest);
      return;
    }
    case 'unmerge':
    case 'unmerge-cluster': {
      // W3-2: 교정 클러스터 통합 취소 — 원본 룰 복원 + 재통합 억제.
      // ADR-017 D3: 채굴 통합 룰 / explicit 링크 타깃에도 동일 경로(링크 타깃은 removed 안 됨).
      const mergedId = rest[0];
      if (!mergedId) {
        console.error(`[forgen] usage: forgen rule ${sub} <merged-rule-id>`);
        process.exit(1);
      }
      const { unmergeCluster } = await import('./engine/correction-cluster-runner.js');
      const res = unmergeCluster(mergedId);
      if (res.ok) {
        console.log(`✓ [forgen] 클러스터 통합 취소 — 원본 ${res.restored.length}룰 복원 (재통합 억제됨)`);
      } else {
        console.error(`[forgen] unmerge 실패: ${res.reason}`);
        process.exit(1);
      }
      return;
    }
    default: {
      console.error(`[forgen] Unknown rule subcommand: ${sub}\n  Run "forgen rule help" for options.`);
      process.exit(1);
    }
  }
}

/** 최소 편집 거리 (유사 명령 제안용) */
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1]
        ? dp[i - 1][j - 1]
        : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}

function findCommand(name: string): Command | undefined {
  return commands.find(
    (c) => c.name === name || (c.aliases?.includes(name)),
  );
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  if (args[0] === 'help' || args[0] === '--help' || args[0] === '-h') {
    printHelp();
    return;
  }
  if (args[0] === '--version' || args[0] === '-V') {
    console.log(PKG_VERSION);
    return;
  }
  // npm 이 설치 스크립트를 건너뛴 설치·업그레이드 안내 (hook 이 아직 없으면 SessionStart 자동 보완도 못 돈다).
  if (args[0] !== 'statusline' && args[0] !== 'doctor' && args[0] !== 'install' && process.stderr.isTTY) {
    try {
      const { setupState } = await import('./core/install-marker.js');
      const st = setupState();
      if (st.pending) console.error(`[forgen] ${st.pkgVersion} 설치 마무리가 실행되지 않았습니다 (npm 이 설치 스크립트를 건너뜀). 실행: forgen doctor --repair`);
    } catch { /* 안내일 뿐 */ }
  }
  if (args[0] !== 'statusline') {
    const { nodeEngineWarning } = await import('./core/node-engine.js');
    const w = nodeEngineWarning();
    if (w) console.error(w);
  }
  // W3-3: OpenCode plugin 슬림이 per-tool-call 로 호출하는 경량 브릿지 (heavy init 우회).
  if (args[0] === 'opencode-guard') {
    const { runOpencodeGuard } = await import('./host/opencode/guard-cli.js');
    await runOpencodeGuard();
    return;
  }
  // W3-3: OpenCode plugin 이 compaction 시 주입할 forgen context (forge-loop 상태) 출력.
  if (args[0] === 'opencode-context') {
    const { runOpencodeContext } = await import('./host/opencode/context-cli.js');
    runOpencodeContext();
    return;
  }

  const cmd = findCommand(args[0]);
  if (cmd) {
    await cmd.handler(args.slice(1));
    return;
  }

  // 등록되지 않은 서브커맨드는 에러 처리
  // 플래그(--resume 등), 따옴표 프롬프트, 인자 없는 실행은 하네스로 통과
  if (args[0] && !args[0].startsWith('-') && !args[0].startsWith('"') && !args[0].startsWith("'")) {
    // Wave 1 통합(feature-audit): 제거된 명령 → 새 위치 명시 매핑 (levenshtein 오유도 방지).
    const RENAMED: Record<string, string> = {
      stats: 'status', health: 'status', dashboard: 'status --overview', me: 'status --profile',
      recall: 'status --compound', explain: 'status --blocks', 'last-block': 'status --blocks',
      watch: 'status --live', 'probe-workflow': 'dev probe-workflow',
      migrate: 'dev migrate', 'regress-map': 'dev regress-map', onboarding: 'forge --onboarding',
    };
    let hint: string;
    if (RENAMED[args[0]]) {
      hint = `\n  → moved: forgen ${RENAMED[args[0]]}`;
    } else {
      const suggestion = commands
        .map(c => ({ name: c.name, dist: levenshtein(args[0], c.name) }))
        .filter(c => c.dist <= 3)
        .sort((a, b) => a.dist - b.dist)[0];
      hint = suggestion ? `\n  Did you mean: forgen ${suggestion.name}` : '';
    }
    console.error(`[forgen] Unknown command: ${args[0]}${hint}\n  Run "forgen help" for available commands.`);
    process.exit(1);
  }

  // Default: run Claude Code with harness
  try {
    const firstRun = isFirstRun();

    if (firstRun) {
      console.log(`
  ╔══════════════════════════════════════════════╗
  ║  Welcome to Forgen                          ║
  ╚══════════════════════════════════════════════╝

  The more you use Claude with Forgen,
  the better Claude gets at helping YOU.

  Setting up...`);
    }

    let context = await prepareHarness(process.cwd(), { runtime });

    // 첫 실행 또는 프로필 없음 → 자동 온보딩 (interactive 환경)
    if (context.v1.needsOnboarding && process.stdin.isTTY) {
      console.log('\n  프로필이 없습니다. 온보딩을 시작합니다.\n');
      const { runOnboarding } = await import('./forge/onboarding-cli.js');
      await runOnboarding();
      // 온보딩 후 harness 재실행 (프로필 반영)
      context = await prepareHarness(process.cwd(), { runtime });
    }

    if (firstRun && !context.v1.needsOnboarding) {
      console.log(`
  Setup complete!
`);
    }

    const bold = '\x1b[1m';
    const cyan = '\x1b[36m';
    const dim = '\x1b[2m';
    const reset = '\x1b[0m';
    console.log(`
  ${bold}${cyan}█▀▀ █▀█ █▀█ █▀▀ █▀▀ █▄░█${reset}
  ${bold}${cyan}█▀▀ █▄█ █▀▄ █▄█ ██▄ █░▀█${reset}  ${dim}v${PKG_VERSION}${reset}

  ${dim}Code, forged for you.${reset}
  ${dim}Scope: v1(${context.v1.session?.quality_pack ?? 'onboarding needed'})${reset}
`);
    const { getHostRuntime } = await import('./host/host-runtime.js');
    const runtimeLabel = getHostRuntime(runtime).displayName;
    console.log(`[forgen] Starting ${runtimeLabel}...\n`);

    await spawnClaudeWithResume(args, context, () => prepareHarness(process.cwd(), { runtime }), runtime);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Codex is not installed')) {
      console.error('[forgen] Codex is not installed.');
    } else if (msg.includes('Claude Code is not installed')) {
      console.error('[forgen] Claude Code not found. Install: npm install -g @anthropic-ai/claude-code');
    } else {
      console.error('[forgen] Error:', msg);
    }
    process.exit(1);
  }
}

// ---------------------------------------------------------------------------
// printHelp
// ---------------------------------------------------------------------------

function printHelp() {
  // 0.9.1 #10: 설정 locale 이 ko 면 한국어 도움말
  try {
    const cfg = JSON.parse(fs.readFileSync(path.join(process.env.FORGEN_HOME ? path.resolve(process.env.FORGEN_HOME) : path.join(os.homedir(), '.forgen'), 'config.json'), 'utf-8')) as { locale?: string };
    if (cfg.locale === 'ko') { console.log(helpKo(PKG_VERSION)); return; }
  } catch { /* 설정 없음 = 영어 */ }
  console.log(`
  Forgen v${PKG_VERSION}
  The more you use Claude, the better it knows you.

  Usage:
    forgen                          Start runtime launcher (harness mode)
    forgen "prompt"                 Start with a prompt
    forgen --resume                 Resume previous session
    forgen --runtime claude|codex   Select launch runtime

  Commands:
    forgen forge [--onboarding|--profile|--reset]
                                    Personalization single entry (first run = 4-question onboarding)
    forgen inspect [profile|rules|corrections|session]
                                    Inspect v1 state (alias: evidence → corrections)
    forgen rule <list|suppress|activate|scan|health-scan|classify>
                                    Rule management (see: forgen rule help)
    forgen status [view]            Unified status — one screen; views:
                                      --compound  compound health + recent recalls
                                      --profile   4-axis profile + recent corrections
                                      --rules     active rules
                                      --blocks [N] recent block(s): rule/reason/fix
                                      --overview  rich dashboard (hooks·history·curve)
                                      --live      real-time hook event stream
                                      --turn      this turn's relevant rules + their origin corrections
                                      --health    rule health: corrections→rules→injections→checks, review queues, daily table (--json)
    forgen audit [--folder p] [--json] [--timing] [--no-model]
                                    Read-only memory audit (truncation·tokens·same sentence·stale·cross-project·unscoped rules + model: same meaning·conflict·mix)
                                    → ~/.forgen/audit/<run>/audit.html + manifest.json
    forgen audit tokens [--folder p]  Always-loaded memory tokens per folder and layer (writes nothing)
    forgen audit recurrence [--since d] [--until d] [--lookback 30d] [--limit N] [--no-model]
                                    Replay transcripts: corrections you had to repeat (per 1,000 prompts; local claude CLI judge, cached)
    forgen audit review [--kind dup|conflict|mix] [--import f] · forgen audit score   Owner check of 25 judged pairs (local page) → judge/owner agreement
    forgen fix --list | <id> [--apply] | --kind <kind|all> --apply | --undo <id|all> | --report
                                    Prescriptions (merge·remove·move·scope·rewrite·index·add-memory·overlap·plugin-off), snapshot → ~/.forgen/backups/fix-<time>/
    forgen audit baseline [--freeze [--force]]  Fix the N4 baseline (last 6 weeks + 12 weeks) → ~/.forgen/audit/baseline.json
    forgen workflows install|list   Install forgen dynamic-workflow templates to .claude/workflows/
    forgen changelog                Auto-summarize commits since last release tag
    forgen compound                 Manage accumulated knowledge
    forgen init                     Initialize project (+ starter-pack solutions)
    forgen config hooks             Hook management
    forgen mcp                      MCP server management
    forgen skill promote|list       Skill management (promote writes a standard SKILL.md; --install → ~/.claude/skills)
    forgen project add <key> <folder...> [--alias old]   Group folders (repos or not) under one project key
    forgen eval recall-sample [--n 100] | recall-label | recall-score   Gold sample of your own prompts for the solution gate (local only)
    forgen project list|remove <key>|which [folder]      Show / drop keys, or which key a folder resolves to
    forgen way [--all|--json]       Your way of working in one screen: rules you said vs inferred, enforced vs advisory
    forgen way export --target <agents-md|claude-rules|skill|system-prompt|gemini|cursor|workflow|json>
                                    [--project k] [--budget n] [--out dir] [--force]  (stdout preview unless --out)
    forgen way import <file.json> [--apply]       Round-trip edits back into rules (preview by default)
    forgen way collect-memory [--dir path] [--apply]   Read Claude memory feedback_*.md as rule candidates
    forgen way draft <skill|workflow> "<topic>" [--project k] [--out dir] [--no-llm]
                                    Gather related rules/solutions/corrections and draft a SKILL.md or host-neutral workflow checklist
                                    with an isolated Haiku call (preview unless --out; evidence ids go in a sidecar file)
    forgen notepad show|add|clear   Session notepad
    forgen doctor [--quick|--prune-state|--repair]   System diagnostics (runs hooks/MCP/statusLine for real; exit 1 on failure)
    forgen uninstall                Remove forgen
    forgen install [claude|codex|opencode|both]   Register forgen into a host (hooks·MCP·statusLine)
    forgen statusline [install]     Claude Code HUD; \`install\` registers it in settings.json
    forgen block <id> --ok|--fp     Judge a block receipt (correct / false positive)
    forgen learn fix-up|quarantine|fitness   Solution maintenance
    forgen maintenance --backfill   Observability backfill
    forgen dev <probe-workflow|migrate|regress-map>   Developer/maintenance utilities

  Rule shortcuts (same as \`forgen rule <sub>\`; kept for scripts):
    forgen classify-enforce         = rule classify
    forgen rule-meta-scan           = rule health-scan
    forgen lifecycle-scan           = rule scan
    forgen suppress-rule <id>       = rule suppress
    forgen activate-rule <id>       = rule activate

  Host bridges (called by editors/plugins, not by hand):
    forgen opencode-guard           OpenCode per-tool-call guard
    forgen opencode-context         OpenCode compaction context

  Harness mode (default):
    Wraps Claude (or Codex) with personalization, auto-compound, and safety hooks.
`);
}

main().catch((err) => {
  // 이전에는 사유 없이 exit 1 만 해서 권한·파싱 오류가 "출력 0바이트 실패" 로 보였다.
  const msg = err instanceof Error ? (process.env.FORGEN_DEBUG ? (err.stack ?? err.message) : err.message) : String(err);
  console.error(`[forgen] 오류: ${msg}`);
  console.error('  자세한 스택: FORGEN_DEBUG=1 forgen <명령>   진단: forgen doctor');
  process.exit(1);
});
