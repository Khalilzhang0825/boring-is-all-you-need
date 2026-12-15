#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  applyInstall,
  formatPlanDiff,
  inspectAllStatus,
  parseTargets,
  resolvePaths,
  runDoctor,
  runRollback,
} = require('../adapters/installer');
const {
  BRAND_NAME,
  CLI_PREFIX,
  PACKAGE_NAME,
  VERSION,
} = require('../core/constants');
const { REPO_ROOT } = require('../adapters/shared');

const HELP_TEXT = `${BRAND_NAME} (${PACKAGE_NAME} v${VERSION})

Usage:
  harness <command> [options]

Commands:
  status [--home <dir>] [--targets claude,antigravity,codex,pi|all] [--rules en|zh-CN|<path>] [--json]
  diff   [--home <dir>] [--targets claude,antigravity,codex,pi|all] [--rules en|zh-CN|<path>] [--json]
  install [--dry-run | --apply] [--home <dir>] [--targets claude,antigravity,codex,pi|all] [--rules en|zh-CN|<path>] [--json]
  rollback [--home <dir>] [--json]
  doctor [--home <dir>] [--targets claude,antigravity,codex,pi|all] [--rules en|zh-CN|<path>] [--json]
  hud    [--home <dir>] [--targets claude,antigravity,codex,pi|all] [--rules en|zh-CN|<path>] [--json]
  evolve <observe|propose|list|diff|eval|review|promote|reject|rollback> [options]
  skills dedupe [--home <dir>] [--apply] [--force] [--json]
  git-pre-commit
  memory <init|remember|forget|ignore|rollback|snapshots|promotions|explain|distill|import|save|search|read|handoff|ack|doctor|instincts|promote|prune> [options]

Global Options:
  --home <dir>       Override target home & default HARNESS_DATA_DIR (sandbox safe)
  --targets <list>   Comma-separated targets (claude,antigravity,codex,pi or all)
  --rules <spec>     Rule pack: en (default), zh-CN, or custom markdown file path
  --apply            Apply changes (with \`install\` or \`skills dedupe\`)
  --force            Also remove diverged duplicates (with \`skills dedupe --apply\`)
  --all              Acknowledge all pending handoffs (with \`memory ack\`)
  --json             Print JSON output where supported
  -h, --help         Show this help
`;

/**
 * Parse CLI arguments into subcommand, positionals, and named options.
 * @param {string[]} argv
 * @returns {{ cmd: string, positionals: string[], opts: Record<string, string | boolean> }}
 */
function parseBooleanFlag(value, defaultValue = false) {
  if (value === undefined || value === null) return defaultValue;
  if (typeof value === 'boolean') return value;
  const norm = String(value).trim().toLowerCase();
  if (norm === '' || norm === 'true' || norm === '1' || norm === 'yes' || norm === 'on') return true;
  if (norm === 'false' || norm === '0' || norm === 'no' || norm === 'off') return false;
  return Boolean(value);
}

function parseArgs(argv) {
  const opts = {};
  const positionals = [];
  const valueFlags = new Set([
    '--home',
    '--targets',
    '--rules',
    '--title',
    '--body',
    '--kind',
    '--scope',
    '--tags',
    '--host',
    '--target',
    '--from',
    '--to',
    '--days',
    '--limit',
    '--type',
    '--summary',
    '--rule',
    '--pattern',
    '--tokens',
    '--fix',
    '--min-count',
    '--status',
    '--reason',
    '--category',
    '--project',
    '--query',
    '--file',
    '--source',
    '--path',
  ]);

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
      continue;
    }
    if (valueFlags.has(arg)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`Option ${arg} requires a value`);
      }
      opts[arg.slice(2)] = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--') && arg.includes('=')) {
      const eqIdx = arg.indexOf('=');
      opts[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      continue;
    }
    if (arg.startsWith('--')) {
      opts[arg.slice(2)] = true;
      continue;
    }
    positionals.push(arg);
  }

  const cmd = positionals.shift() || '';
  return { cmd, positionals, opts };
}

/**
 * Execute `harness memory <subcmd>` subcommands against core/memory/index.js.
 * @param {string[]} positionals
 * @param {Record<string, string | boolean>} opts
 * @param {NodeJS.ProcessEnv} env
 */
function handleMemoryCommand(positionals, opts, env) {
  const sub = positionals[0] || '';
  const memory = require(path.join(REPO_ROOT, 'core', 'memory'));
  const cwd = process.cwd();

  if (!sub) {
    throw new Error('Missing memory subcommand: init|remember|forget|ignore|rollback|snapshots|promotions|explain|distill|import|save|search|read|handoff|ack|doctor|instincts|promote|prune');
  }

  if (sub === 'init') {
    const initialized = memory.initTwoTierStorage({ cwd, env });
    const dataDir = initialized.dataDir;
    const doctorRes = memory.vaultDoctor({ cwd, env });
    let coldStart = null;
    if (opts['cold-start'] || opts.bootstrap) {
      coldStart = opts.apply
        ? memory.applyColdStartActivityMap({ env })
        : memory.previewColdStartActivityMap({ env });
    }
    if (opts.json) {
      console.log(JSON.stringify({ dataDir, initialized, coldStart, doctor: doctorRes }, null, 2));
    } else {
      console.log(`Initialized harness memory at ${dataDir} (ok=${doctorRes.ok})`);
      if (coldStart) {
        console.log(`Cold-Start Activity Map (${coldStart.applied ? 'APPLIED' : 'DRY-RUN preview — re-run with --apply to write'}):`);
        console.log(`  Included (${coldStart.included.length}): ${coldStart.included.map((r) => r.projectName).join(', ') || 'none'}`);
        console.log(`  Excluded Private (${coldStart.excluded.length}): ${coldStart.excluded.map((r) => `${r.projectName} (${r.reason})`).join(', ') || 'none'}`);
      }
    }
    if (!doctorRes.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'remember') {
    const textPos = positionals.slice(1).join(' ').trim();
    const title = String(opts.title || '').trim();
    const body = String(opts.body || textPos).trim();
    if (!body) {
      throw new Error('memory remember requires <text> or --body <text>');
    }
    const rawScope = typeof opts.scope === 'string' ? opts.scope : 'auto';
    const scope = rawScope === 'global' ? 'user' : rawScope;
    const tags = typeof opts.tags === 'string'
      ? opts.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];
    const saved = memory.rememberMemory(
      {
        title,
        body,
        scope,
        category: typeof opts.category === 'string' ? opts.category : undefined,
        kind: typeof opts.kind === 'string' ? opts.kind : undefined,
        tags,
        sourceHost: typeof opts.host === 'string' ? opts.host : 'cli',
        pinned: parseBooleanFlag(opts.pin, true),
      },
      { cwd, env }
    );
    if (opts.json) {
      console.log(JSON.stringify(saved, null, 2));
    } else {
      console.log(`Remembered [${saved.scope}${saved.pinned ? '/pinned' : ''}] ${saved.id}: ${saved.title}`);
    }
    return;
  }

  if (sub === 'forget' || sub === 'archive') {
    const target = positionals.slice(1).join(' ').trim();
    if (!target) {
      throw new Error(`memory ${sub} requires <id|query>`);
    }
    const rawScope = typeof opts.scope === 'string' ? opts.scope : 'all';
    const scope = rawScope === 'global' ? 'user' : rawScope;
    const res = memory.forgetMemory(target, {
      cwd,
      scope,
      deleteFile: Boolean(opts.delete),
      reason: typeof opts.reason === 'string' ? opts.reason : 'Forgotten via CLI',
      env,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      throw new Error(res.error || `Failed to forget "${target}"`);
    }
    console.log(`Archived ${res.archivedCount} memory entr${res.archivedCount === 1 ? 'y' : 'ies'}: ${res.forgottenIds.join(', ')}`);
    return;
  }

  if (sub === 'ignore') {
    if (opts.list) {
      const listed = memory.listPrivateWorkspaces({ env });
      if (opts.json) {
        console.log(JSON.stringify(listed, null, 2));
      } else if (listed.workspaces.length === 0) {
        console.log('No Private Workspaces configured.');
      } else {
        for (const ws of listed.workspaces) {
          console.log(`- ${ws.projectName} (${ws.projectHash}): ${ws.projectRoot}${ws.reason ? ` — ${ws.reason}` : ''}`);
        }
      }
      return;
    }
    const targetPath = positionals[1] ? path.resolve(cwd, positionals[1]) : cwd;
    if (opts.remove) {
      const res = memory.removePrivateWorkspace(targetPath, { env });
      console.log(opts.json ? JSON.stringify(res, null, 2) : `Removed Private Workspace entries: ${res.removed}`);
      return;
    }
    const res = memory.addPrivateWorkspace(targetPath, {
      env,
      reason: typeof opts.reason === 'string' ? opts.reason : 'Marked Private Workspace via CLI',
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Marked Private Workspace (local config only): ${res.workspace.projectName} (${res.workspace.projectHash})`);
    }
    return;
  }

  if (sub === 'rollback') {
    const snapshotId = positionals[1] || 'latest';
    const hasExplicitScope = typeof opts.scope === 'string' && opts.scope.trim().length > 0;
    let resolvedScope = hasExplicitScope ? opts.scope.trim().toLowerCase() : 'all';
    if (resolvedScope === 'global') resolvedScope = 'user';

    let res;
    if (hasExplicitScope) {
      res = memory.rollbackMemorySnapshot(snapshotId, { scope: resolvedScope, cwd, env });
    } else if (snapshotId === 'latest') {
      res = memory.rollbackPreWriteSnapshot('latest', { scope: 'all', cwd, env });
    } else {
      let matchedScope = null;
      for (const candidateScope of ['all', 'user', 'project']) {
        const candidates = memory.listMemorySnapshots({ scope: candidateScope, cwd, env });
        if (candidates.some((s) => s.snapshotId === snapshotId || s.snapshotId.startsWith(snapshotId))) {
          matchedScope = candidateScope;
          break;
        }
      }
      if (matchedScope) {
        resolvedScope = matchedScope;
        res = memory.rollbackPreWriteSnapshot(snapshotId, { scope: matchedScope, cwd, env });
      } else {
        res = { ok: false, error: `Snapshot not found across scopes (all, user, project): ${snapshotId}` };
      }
    }

    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      throw new Error(res.error || `Failed to rollback memory snapshot "${snapshotId}"`);
    }
    const restoredCount = Array.isArray(res.restoredFiles) ? res.restoredFiles.length : (res.restoredFiles || 0);
    const removedCount = Array.isArray(res.removedFiles) ? res.removedFiles.length : (res.removedFiles || 0);
    console.log(`Rolled back ${res.scope || resolvedScope} memory to snapshot ${res.snapshotId} (restored=${restoredCount}, removed=${removedCount})`);
    return;
  }

  if (sub === 'snapshots') {
    const hasExplicitScope = typeof opts.scope === 'string' && opts.scope.trim().length > 0;
    let scopeLabel = 'all, user, project';
    let list;
    if (hasExplicitScope) {
      const rawScope = opts.scope.trim().toLowerCase();
      const scope = rawScope === 'global' ? 'user' : rawScope;
      scopeLabel = scope;
      list = memory.listMemorySnapshots({ scope, cwd, env });
    } else {
      list = [
        ...memory.listMemorySnapshots({ scope: 'all', cwd, env }),
        ...memory.listMemorySnapshots({ scope: 'user', cwd, env }),
        ...memory.listMemorySnapshots({ scope: 'project', cwd, env }),
      ].sort((a, b) => String(b.createdAt || b.snapshotId).localeCompare(String(a.createdAt || a.snapshotId)));
    }
    if (opts.json) {
      console.log(JSON.stringify(list, null, 2));
    } else if (list.length === 0) {
      console.log(`No memory snapshots found for scope "${scopeLabel}".`);
    } else {
      for (const s of list) {
        console.log(`- ${s.snapshotId} [${s.scope}] files=${s.fileCount} reason=${s.reason || 'n/a'} at=${s.createdAt}`);
      }
    }
    return;
  }

  if (sub === 'promotions') {
    const list = memory.detectPromotionCandidates({ env });
    if (opts.json) {
      console.log(JSON.stringify(list, null, 2));
    } else if (list.length === 0) {
      console.log('No cross-project promotion candidates found.');
    } else {
      for (const c of list) {
        console.log(`- [${c.count} projects] ${c.title} -> suggestedScope=${c.suggestedScope}`);
      }
    }
    return;
  }

  if (sub === 'save') {
    const title = String(opts.title || positionals[1] || '').trim();
    const body = String(opts.body || positionals[2] || '').trim();
    if (!title || !body) {
      throw new Error('memory save requires --title <title> and --body <body>');
    }
    const rawScope = typeof opts.scope === 'string' ? opts.scope : 'project';
    const scope = rawScope === 'global' ? 'user' : rawScope;
    const tags = typeof opts.tags === 'string'
      ? opts.tags.split(',').map((t) => t.trim()).filter(Boolean)
      : [];
    const targetHosts = typeof opts.target === 'string'
      ? opts.target.split(',').map((t) => t.trim()).filter(Boolean)
      : ['all'];
    const saved = memory.vaultSave(
      {
        title,
        body,
        kind: typeof opts.kind === 'string' ? opts.kind : 'note',
        scope,
        tags,
        sourceHost: typeof opts.host === 'string' ? opts.host : 'cli',
        targetHosts,
      },
      { cwd, env }
    );
    console.log(JSON.stringify(saved, null, 2));
    return;
  }

  if (sub === 'search') {
    const query = positionals.slice(1).join(' ').trim();
    const rawScope = typeof opts.scope === 'string' ? opts.scope : 'all';
    const scope = rawScope === 'global' ? 'user' : rawScope;
    let limit = 20;
    if (opts.limit !== undefined) {
      limit = Number(opts.limit);
      if (!Number.isFinite(limit) || limit <= 0) {
        throw new Error(`Invalid --limit value: ${opts.limit}`);
      }
    }
    if (!query) {
      const results = opts.all || opts.project
        ? memory.queryCrossProjectMemory('', {
            cwd,
            project: typeof opts.project === 'string' ? opts.project : '',
            all: Boolean(opts.all),
            limit,
            env,
          })
        : memory.listMemoryEntries({
            cwd,
            scope,
            kind: typeof opts.kind === 'string' ? opts.kind : '',
            env,
          }).slice(0, limit);
      console.log(JSON.stringify(results, null, 2));
      return;
    }
    const recalled = memory.recall(query, {
      cwd,
      scope,
      targetHost: typeof opts.target === 'string' ? opts.target : '',
      kind: typeof opts.kind === 'string' ? opts.kind : '',
      includeAllProjects: Boolean(opts.all),
      projectFilter: typeof opts.project === 'string' ? opts.project : '',
      maxItems: limit,
      maxTokens: 100000,
      minScore: 0.01,
      recordReceipt: false,
      persistIndex: !opts.all && !opts.project && scope === 'project',
      env,
    });
    console.log(JSON.stringify(recalled.emitted, null, 2));
    return;
  }

  if (sub === 'explain') {
    const query = typeof opts.query === 'string' ? opts.query : positionals.slice(1).join(' ').trim();
    const useLast = Boolean(opts.last) || !query;
    let limit = 5;
    if (opts.limit !== undefined) {
      limit = Number(opts.limit);
      if (!Number.isFinite(limit) || limit <= 0) {
        throw new Error(`Invalid --limit value: ${opts.limit}`);
      }
    }
    const res = memory.explainRecall(
      {
        last: useLast,
        query,
        scope: typeof opts.scope === 'string' ? opts.scope : 'project',
        includeAllProjects: Boolean(opts.all),
        limit,
      },
      { cwd, env }
    );
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.mode === 'last') {
      if (!res.receipt) {
        console.log('No Recall Receipts recorded yet for this project.');
        return;
      }
      const r = res.receipt;
      console.log(`Latest Recall Receipt (${r.receiptId} | ${r.hookEvent} | ${r.timestamp}):`);
      console.log(`  Query: ${r.query}`);
      console.log(`  Selected: ${r.selected.length} | Emitted: ${r.emitted.length} | Omitted: ${r.omitted.length} | Tokens: ${r.budget.usedTokens}/${r.budget.maxTokens}`);
      for (const item of r.emitted) {
        console.log(`  + [emitted] [mem:${item.id}] (${item.scope}, score=${item.score}) ${item.title}`);
      }
      for (const item of r.omitted) {
        console.log(`  - [omitted:${item.reason || 'trimmed'}] [mem:${item.id}] (${item.scope}, score=${item.score}) ${item.title}`);
      }
      return;
    }
    console.log(`Explain Recall for "${res.query}": selected=${res.selected.length}, emitted=${res.emitted.length}, omitted=${res.omitted.length}`);
    for (const item of res.emitted) {
      console.log(`  + [mem:${item.id}] score=${item.score} (bm25=${item.bm25Raw}, path=${item.pathBoost}, trust=${item.trustWeight}, decay=${item.timeDecay}) ${item.title}`);
    }
    return;
  }

  if (sub === 'distill') {
    const applyFile = typeof opts.apply === 'string'
      ? opts.apply
      : (typeof opts.file === 'string' ? opts.file : (opts.apply ? positionals[1] : ''));
    if (opts.apply || opts.file) {
      if (!applyFile) {
        throw new Error('memory distill --apply requires a JSON payload file path');
      }
      const rawJson = fs.readFileSync(path.resolve(cwd, applyFile), 'utf8');
      const payload = JSON.parse(rawJson);
      const res = memory.applyDistillationOutput(payload, {
        cwd,
        source: typeof opts.host === 'string' ? opts.host : 'host-agent',
        dryRun: Boolean(opts['dry-run']),
        env,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (!res.ok) {
        console.log(`Distillation rejected: ${(res.errors || []).join('; ')}`);
      } else if (res.dryRun) {
        console.log(`Distillation dry-run valid: digests=${res.planned.digests}, user=${res.planned.userMemories}, project=${res.planned.projectMemories}, rsiCandidates=${res.planned.rsiCandidates || 0}`);
      } else {
        const rsiCount = Array.isArray(res.applied.rsiCandidates) ? res.applied.rsiCandidates.length : 0;
        console.log(`Distillation applied (digests=${res.applied.digests.length}, user=${res.applied.userMemories.length}, project=${res.applied.projectMemories.length}, rsiCandidates=${rsiCount}, pendingSessions=${res.pendingSessions})`);
      }
      if (!res.ok) process.exitCode = 1;
      return;
    }

    const pack = memory.packageDistillationInput({ cwd, env });
    if (opts.json || opts.pack) {
      console.log(JSON.stringify(pack, null, 2));
    } else {
      console.log(`Distillation Pack (pendingSessions=${pack.pendingSessions}, observations=${pack.observations.length}, pinned=${pack.pinnedMemories.length})`);
    }
    return;
  }

  if (sub === 'read') {
    const id = positionals[1];
    if (!id) throw new Error('memory read requires <id>');
    const doc = memory.readMemoryEntry(id, { cwd, env }) || memory.vaultRead(id, { cwd, env });
    if (!doc) {
      throw new Error(`Memory entry not found: ${id}`);
    }
    if (opts.json) {
      console.log(JSON.stringify(doc, null, 2));
    } else {
      console.log(typeof doc === 'string' ? doc : JSON.stringify(doc, null, 2));
    }
    return;
  }

  if (sub === 'handoff') {
    const fromHost = String(opts.from || 'cli');
    const toHost = String(opts.to || 'all');
    const title = String(opts.title || positionals[1] || '').trim();
    const body = String(opts.body || positionals[2] || '').trim();
    if (!title || !body) {
      throw new Error('memory handoff requires --title <title> and --body <body>');
    }
    const res = memory.vaultHandoff(
      { fromHost, toHost, title, body, appendDocsHandoff: Boolean(opts['append-docs']) },
      { cwd, env }
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'ack') {
    const target = opts.all ? '--all' : String(positionals[1] || '').trim();
    if (!target) {
      throw new Error('memory ack requires <id> or --all');
    }
    const res = memory.vaultAckHandoff(target, { cwd, env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.ok) {
      throw new Error(res.error || `Failed to acknowledge handoff "${target}"`);
    }
    if (res.updatedCount === 0) {
      console.log('No pending handoffs to acknowledge.');
    } else {
      console.log(`Acknowledged ${res.updatedCount} handoff(s): ${res.updatedIds.join(', ')}`);
    }
    return;
  }

  if (sub === 'doctor') {
    const res = memory.vaultDoctor({ cwd, env });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'instincts') {
    const list = memory.listInstincts({
      cwd,
      scope: typeof opts.scope === 'string' ? opts.scope : 'all',
      env,
    });
    console.log(JSON.stringify(list, null, 2));
    return;
  }

  if (sub === 'promote') {
    const id = positionals[1];
    if (!id) throw new Error('memory promote requires <id>');
    const res = memory.promoteInstinct(id, { cwd, env });
    console.log(JSON.stringify(res, null, 2));
    if (!res.promoted) {
      const reasons = Array.isArray(res.reasons) && res.reasons.length > 0
        ? res.reasons.join('; ')
        : 'Blocked by Governed RSI Eval-Gate';
      console.error(`Blocked promotion of "${id}": ${reasons}`);
      process.exitCode = 1;
    }
    return;
  }

  if (sub === 'prune') {
    let maxAgeDays = 30;
    if (opts.days !== undefined) {
      maxAgeDays = Number(opts.days);
      if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) {
        throw new Error(`Invalid --days value: ${opts.days}`);
      }
    }
    const res = memory.pruneInstincts({ maxAgeDays, cwd, env });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (sub === 'import') {
    const from = String(opts.from || 'codex').trim().toLowerCase();
    if (from !== 'codex') {
      throw new Error(`Unsupported memory import source "${from}": currently supported: codex`);
    }
    const sourceDir = typeof opts.source === 'string'
      ? opts.source
      : (typeof opts.path === 'string' ? opts.path : (positionals[1] || undefined));
    const res = memory.importCodexMemory({ sourceDir, cwd, env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.missingSource) {
      console.log(`Codex memory source not found at ${res.sourceDir} (added=0, skipped=0, redacted=0).`);
      return;
    }
    console.log(
      `Imported Codex memory from ${res.sourceDir}: added=${res.added}, skipped=${res.skipped}, redacted=${res.redacted}, pinnedPreserved=${res.pinnedPreserved}, snapshot=${res.snapshotId || 'none'}`
    );
    return;
  }

  throw new Error(`Unknown memory subcommand: ${sub}`);
}

/**
 * Execute `harness evolve <subcmd>` subcommands against core/evolve/index.js.
 * @param {string[]} positionals
 * @param {Record<string, string | boolean>} opts
 * @param {NodeJS.ProcessEnv} env
 */
function handleEvolveCommand(positionals, opts, env) {
  const sub = positionals[0] || '';
  const evolve = require(path.join(REPO_ROOT, 'core', 'evolve'));
  const cwd = process.cwd();

  if (!sub) {
    throw new Error('Missing evolve subcommand: observe|propose|list|diff|eval|review|promote|reject|rollback');
  }

  if (sub === 'observe') {
    const type = String(opts.type || 'user-correction').trim();
    const summary = String(opts.summary || positionals.slice(1).join(' ')).trim();
    if (!summary) {
      throw new Error('evolve observe requires --summary <text>');
    }
    const detail = {};
    if (typeof opts.rule === 'string' && opts.rule) detail.ruleId = opts.rule;
    if (typeof opts.pattern === 'string' && opts.pattern) detail.pattern = opts.pattern;
    if (typeof opts.fix === 'string' && opts.fix) detail.fixHint = opts.fix;
    if (typeof opts.kind === 'string' && opts.kind) detail.proposalKind = opts.kind;
    if (typeof opts.pattern === 'string' && detail.proposalKind === 'guard-tuning') {
      detail.guardPattern = opts.pattern;
    }
    if (typeof opts.pattern === 'string' && detail.proposalKind === 'skill-route') {
      detail.routePattern = opts.pattern;
      detail.routePatterns = opts.pattern.split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (typeof opts.tokens === 'string' && opts.tokens) {
      detail.routeTokens = opts.tokens.split(',').map((s) => s.trim()).filter(Boolean);
    }
    const sessionId = typeof opts.session === 'string' && opts.session.trim()
      ? opts.session.trim()
      : `cli-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
    const res = evolve.observePattern({ cwd, sessionId, type, summary, detail, env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Recorded ${type} observation to ${res.path}`);
    }
    return;
  }

  if (sub === 'propose') {
    const minCount = opts['min-count'] !== undefined ? Number(opts['min-count']) : 2;
    if (!Number.isFinite(minCount) || minCount < 1) {
      throw new Error(`Invalid --min-count value: ${opts['min-count']}`);
    }
    const res = evolve.generateProposals({
      cwd,
      allProjects: Boolean(opts['all-projects']),
      minCount,
      env,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    console.log(
      `Analyzed ${res.totalObservations} observation(s) (${res.eligibleObservations} eligible) -> ${res.clustersMatched} cluster(s): created=${res.created.length}, updated=${res.updated.length}, skipped=${res.skipped.length}`
    );
    for (const p of [...res.created, ...res.updated]) {
      console.log(
        `  - ${p.id} [${p.kind}/${p.scope}] evidence=${p.evidenceCount} tokenDelta=+${p.estimatedTokenDelta} | ${p.expectedGain}`
      );
    }
    return;
  }

  if (sub === 'list') {
    const status = typeof opts.status === 'string' ? opts.status : 'all';
    const items = evolve.listProposals({ status, env });
    if (opts.json) {
      console.log(JSON.stringify(items, null, 2));
      return;
    }
    if (items.length === 0) {
      console.log('No proposals found.');
      return;
    }
    for (const p of items) {
      console.log(
        `- ${p.id} [${p.status}] (${p.kind}/${p.scope}) evidence=${p.evidenceCount} conf=${p.confidence} tokenDelta=+${p.estimatedTokenDelta} — ${p.title}`
      );
    }
    return;
  }

  if (sub === 'diff') {
    const id = positionals[1];
    if (!id) throw new Error('evolve diff requires <proposal-id>');
    const proposal = evolve.getProposal(id, { env });
    if (!proposal) throw new Error(`Proposal not found: ${id}`);
    const diffText = evolve.formatProposalDiff(proposal, { env });
    if (opts.json) {
      console.log(JSON.stringify({ proposal, diff: diffText }, null, 2));
    } else {
      console.log(diffText);
    }
    return;
  }

  if (sub === 'eval') {
    const id = positionals[1];
    if (!id) throw new Error('evolve eval requires <proposal-id>');
    const proposal = evolve.getProposal(id, { env });
    if (!proposal) throw new Error(`Proposal not found: ${id}`);
    const gate = evolve.evaluateProposalGate(proposal, { cwd, repoRoot: REPO_ROOT, env, persistTelemetry: true });
    if (opts.json) {
      console.log(JSON.stringify(gate, null, 2));
    } else {
      console.log(`Eval-Gate for ${proposal.id}: ${gate.ok ? 'PASS' : 'BLOCK'} (${gate.passed}/${gate.total}, ${gate.passRate}%)`);
      for (const c of gate.checks) {
        console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
      }
    }
    if (!gate.ok) process.exitCode = 1;
    return;
  }

  if (sub === 'review') {
    const id = positionals[1] || '';
    const action = (opts.approve || opts.promote)
      ? 'approve'
      : (opts.reject ? 'reject' : 'inspect');
    const reason = typeof opts.reason === 'string' ? opts.reason : 'Rejected during review';
    const res = evolve.reviewProposal(id, { cwd, repoRoot: REPO_ROOT, action, reason, env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (!res.proposal) {
      console.log('No pending proposals to review.');
      return;
    }
    console.log(res.diff);
    console.log('');
    console.log(`Eval-Gate: ${res.gate.ok ? 'PASS' : 'BLOCK'} (${res.gate.passed}/${res.gate.total}, ${res.gate.passRate}%)`);
    for (const c of res.gate.checks) {
      console.log(`  [${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
    }
    if (action === 'approve') {
      if (res.result && res.result.promoted) {
        console.log(`\nApproved & promoted ${res.proposal.id} -> ${res.result.appliedTarget || 'active'}`);
      } else {
        console.log(`\nBLOCKED promotion of ${res.proposal.id}:`);
        for (const r of (res.gate && res.gate.reasons) || []) {
          console.log(`  - ${r}`);
        }
        process.exitCode = 1;
      }
    } else if (action === 'reject') {
      console.log(`\nRejected ${res.proposal.id}: ${reason}`);
    } else {
      console.log('\nActions:');
      console.log(`  Approve: harness evolve review ${res.proposal.id} --approve`);
      console.log(`  Reject:  harness evolve review ${res.proposal.id} --reject --reason "<reason>"`);
    }
    return;
  }

  if (sub === 'promote') {
    const id = positionals[1];
    if (!id) throw new Error('evolve promote requires <proposal-id>');
    const res = evolve.promoteProposal(id, { cwd, repoRoot: REPO_ROOT, env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.blocked) {
      console.log(`BLOCKED promotion of ${res.proposal.id} by Eval-Gate (${res.gate.passed}/${res.gate.total}):`);
      for (const reason of res.gate.reasons) {
        console.log(`  - ${reason}`);
      }
    } else {
      console.log(`Promoted ${res.proposal.id} -> ${res.appliedTarget || 'active'} (snapshot: ${res.snapshotPath || 'none'})`);
    }
    if (res.blocked) process.exitCode = 1;
    return;
  }

  if (sub === 'reject') {
    const id = positionals[1];
    if (!id) throw new Error('evolve reject requires <proposal-id>');
    const reason = typeof opts.reason === 'string' ? opts.reason : 'Rejected by user';
    const res = evolve.rejectProposal(id, { reason, env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Rejected ${res.proposal.id}: ${reason}`);
    }
    return;
  }

  if (sub === 'rollback') {
    const id = positionals[1];
    if (!id) throw new Error('evolve rollback requires <proposal-id>');
    const res = evolve.rollbackProposal(id, { env });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`Rolled back ${res.proposal.id} (${res.restored.join(', ') || 'clean'})`);
    }
    return;
  }

  throw new Error(`Unknown evolve subcommand: ${sub}`);
}

/**
 * Print concise status output for human readability.
 * @param {object} status
 */
function printStatusHuman(status) {
  console.log(`Home: ${status.homeDir}`);
  console.log(`Data Dir: ${status.dataDir}`);
  console.log(`Core Rules Lines: ${status.coreRulesLines ?? 'missing'}`);
  console.log(`Install State: ${status.installStateExists ? `installed (${status.installedAt})` : 'not installed'}`);
  for (const t of status.targets) {
    console.log(`- ${t.target}: ${t.installed ? 'INSTALLED' : 'NOT INSTALLED / OUTDATED'}`);
  }
}

/**
 * Scan <dataDir>/runtime/*.json for active and latest session telemetry.
 * @param {string} dataDir
 * @param {Function} tryParseJson
 * @param {string[]} warnings
 */
function readRuntimeTelemetry(dataDir, tryParseJson, warnings) {
  const runtimeDir = path.join(dataDir, 'runtime');
  if (!fs.existsSync(runtimeDir)) {
    return { runtimeDir, totalSessions: 0, activeSessionCount: 0, latestSession: null };
  }

  const sessions = [];
  for (const entry of fs.readdirSync(runtimeDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json') || entry.name.startsWith('.')) {
      continue;
    }
    const filePath = path.join(runtimeDir, entry.name);
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = tryParseJson(raw);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
      warnings.push(`Malformed runtime telemetry file ${filePath}: ${parsed.error || 'not an object'}`);
      continue;
    }
    const d = parsed.value;
    const mtimeMs = fs.statSync(filePath).mtimeMs;
    const lastWindowTokens = Number.isFinite(d.lastWindowTokens)
      ? d.lastWindowTokens
      : (Number.isFinite(d.windowTokens) ? d.windowTokens : null);
    const updatedAt = typeof d.updatedAt === 'string' && d.updatedAt ? d.updatedAt : null;
    const sortMs = updatedAt && Number.isFinite(Date.parse(updatedAt)) ? Date.parse(updatedAt) : mtimeMs;
    sessions.push({
      sortMs,
      data: {
        sessionId: String(d.sessionId || path.basename(entry.name, '.json')),
        lastContextTokens: Number.isFinite(d.lastContextTokens) ? d.lastContextTokens : 0,
        lastWindowTokens,
        toolCallCount: Number.isFinite(d.toolCallCount) ? d.toolCallCount : 0,
        lastSeenCompactionCount: Number.isFinite(d.lastSeenCompactionCount) ? d.lastSeenCompactionCount : 0,
        readFilesCount: Array.isArray(d.readFiles) ? d.readFiles.length : 0,
        gatedFilesCount: Array.isArray(d.gatedFiles) ? d.gatedFiles.length : 0,
        updatedAt,
        endedAt: typeof d.endedAt === 'string' && d.endedAt ? d.endedAt : null,
      },
    });
  }

  sessions.sort((a, b) => b.sortMs - a.sortMs);
  const activeSessionCount = sessions.filter((s) => !s.data.endedAt).length;
  return {
    runtimeDir,
    totalSessions: sessions.length,
    activeSessionCount,
    latestSession: sessions.length > 0 ? sessions[0].data : null,
  };
}

/**
 * Read project observations JSONL and return total count + last 5 normalized entries.
 * @param {string} obsPath
 * @param {Function} tryParseJson
 * @param {string[]} warnings
 */
function readRecentObservations(obsPath, tryParseJson, warnings) {
  if (!fs.existsSync(obsPath)) {
    return { path: obsPath, count: 0, recent: [] };
  }

  const lines = fs.readFileSync(obsPath, 'utf8').split(/\r?\n/);
  const entries = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;
    const parsed = tryParseJson(line);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
      warnings.push(`Malformed observation JSONL at ${obsPath}:${i + 1}: ${parsed.error || 'not an object'}`);
      continue;
    }
    const obs = parsed.value;
    const detail = obs.detail && typeof obs.detail === 'object' ? obs.detail : {};
    entries.push({
      ts: obs.timestamp || obs.ts || null,
      ruleId: String(detail.ruleId || obs.ruleId || ''),
      outcome: String(obs.outcome || obs.type || 'unknown'),
      tool: String(detail.toolName || obs.tool || obs.toolName || ''),
    });
  }

  return {
    path: obsPath,
    count: entries.length,
    recent: entries.slice(-5),
  };
}

/**
 * Inspect latest-session.md and snapshot count under <dataDir>/sessions/<projectId>/.
 * @param {string} sessionsDir
 */
function readLatestSessionSnapshot(sessionsDir) {
  const latestPath = path.join(sessionsDir, 'latest-session.md');
  if (!fs.existsSync(sessionsDir)) {
    return {
      dir: sessionsDir,
      exists: false,
      path: latestPath,
      snapshotCount: 0,
      sessionId: null,
      trigger: null,
      timestamp: null,
      model: null,
      contextTokens: null,
    };
  }

  const snapshotCount = fs.readdirSync(sessionsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .length;

  if (!fs.existsSync(latestPath)) {
    return {
      dir: sessionsDir,
      exists: false,
      path: latestPath,
      snapshotCount,
      sessionId: null,
      trigger: null,
      timestamp: null,
      model: null,
      contextTokens: null,
    };
  }

  const content = fs.readFileSync(latestPath, 'utf8');
  const extractMeta = (key) => {
    const match = new RegExp(`^-\\s*${key}:\\s*(.+)$`, 'm').exec(content);
    return match ? match[1].trim() : null;
  };
  return {
    dir: sessionsDir,
    exists: true,
    path: latestPath,
    snapshotCount,
    sessionId: extractMeta('sessionId'),
    trigger: extractMeta('trigger'),
    timestamp: extractMeta('timestamp'),
    model: extractMeta('model'),
    contextTokens: extractMeta('contextTokens'),
  };
}

/**
 * Build active hook and guard rule inventory using core/hooks flags & guard defaults.
 * @param {NodeJS.ProcessEnv} env
 */
function buildHookInventory(env) {
  const {
    HOOK_ALIASES,
    resolveHookProfile,
    parseDisabledHooks,
    isHookEnabled,
  } = require(path.join(REPO_ROOT, 'core', 'hooks', 'lib', 'flags'));
  const { HOOK_DEFAULT_PROFILES } = require(path.join(REPO_ROOT, 'core', 'hooks', 'guards', 'utils'));

  const minimalLifecycleHooks = new Set(['H01', 'H03', 'H04', 'H05', 'H06']);
  const allHookIds = Object.keys(HOOK_ALIASES);
  const activeHookIds = [];
  const disabledHookIds = [];

  for (const code of allHookIds) {
    const profiles = HOOK_DEFAULT_PROFILES[code]
      || (minimalLifecycleHooks.has(code) ? ['minimal', 'standard', 'strict'] : ['standard', 'strict']);
    if (isHookEnabled(code, { profiles, env })) {
      activeHookIds.push(code);
    } else {
      disabledHookIds.push(code);
    }
  }

  const guardRuleIds = ['SF01', 'SF02', 'SF03', 'SF04'];
  const sfGuardHooks = ['H11', 'H14', 'H15'];
  const silentFailureGuardsActive = sfGuardHooks.some((code) => activeHookIds.includes(code));

  return {
    profile: resolveHookProfile(env),
    disabledOverrides: Array.from(parseDisabledHooks(env)),
    totalHooksCount: allHookIds.length,
    activeHooksCount: activeHookIds.length,
    allHookIds,
    activeHookIds,
    disabledHookIds,
    guardRulesCount: guardRuleIds.length,
    guardRuleIds,
    silentFailureGuardsActive,
  };
}

/**
 * Collect read-only HUD report across hosts, runtime telemetry, memory, and hook inventory.
 * @param {{ paths: object, targets: string[], cwd: string }} options
 */
function buildHudReport({ paths, targets, cwd, rulesOpt = '' }) {
  const env = paths.env;
  const memory = require(path.join(REPO_ROOT, 'core', 'memory'));
  const { tryParseJson } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));
  const warnings = [];

  const status = inspectAllStatus({ ...paths, targets, repoRoot: REPO_ROOT, rulesOpt });
  const doctor = runDoctor({ ...paths, targets, repoRoot: REPO_ROOT, rulesOpt });
  const dataDir = memory.resolveDataDir(env);
  const identity = memory.resolveProjectIdentity(cwd);
  const instincts = memory.listInstincts({ cwd, scope: 'all', env });
  const vaultEntries = memory.vaultSearch('', { cwd, scope: 'all', limit: 100000, env });
  const projectMemoryEntries = memory.listMemoryEntries({ cwd, scope: 'project', status: 'active', env });
  const userMemoryEntries = memory.listMemoryEntries({ cwd, scope: 'user', status: 'active', env });
  const activityMapEntries = memory.loadActivityMap({ env });
  const recentRecallReceipts = memory.readRecallReceipts({ cwd, limit: 5, env });
  const distillStatus = memory.getDistillStatus({ env });
  const runtime = readRuntimeTelemetry(dataDir, tryParseJson, warnings);
  const obsPath = path.join(dataDir, 'instincts', 'projects', identity.projectHash, 'observations.jsonl');
  const observations = readRecentObservations(obsPath, tryParseJson, warnings);
  const sessionsDir = path.join(dataDir, 'sessions', identity.projectHash);
  const latestSnapshot = readLatestSessionSnapshot(sessionsDir);
  const inventory = buildHookInventory(env);
  const evolve = require(path.join(REPO_ROOT, 'core', 'evolve')).getEvolveSummary({ cwd, env });
  const worker = typeof memory.getDistillWorkerStatus === 'function'
    ? memory.getDistillWorkerStatus({ env })
    : null;

  const doctorPassed = doctor.checks.filter((c) => c.ok).length;
  const dupCheck = doctor.checks.find((c) => c.name === 'cross-host-skill-duplicates');
  if (dupCheck && !dupCheck.ok) {
    warnings.push(dupCheck.detail);
  }
  const vaultPaths = Array.from(new Set(vaultEntries.map((entry) => path.dirname(entry.filePath))));

  return {
    generatedAt: new Date().toISOString(),
    hosts: {
      homeDir: status.homeDir,
      dataDir,
      coreRulesLines: status.coreRulesLines,
      installStateExists: status.installStateExists,
      installedAt: status.installedAt,
      targets: status.targets.map((t) => ({ target: t.target, installed: Boolean(t.installed) })),
      doctor: {
        ok: doctor.ok,
        passed: doctorPassed,
        total: doctor.checks.length,
        failedChecks: doctor.checks.filter((c) => !c.ok).map((c) => c.name),
      },
    },
    project: {
      id: identity.projectHash,
      name: identity.projectName,
      root: identity.projectRoot,
      repoId: identity.repoId,
    },
    runtime,
    memory: {
      instinctsCount: instincts.length,
      projectInstinctsCount: instincts.filter((item) => item.scope === 'project').length,
      globalInstinctsCount: instincts.filter((item) => item.scope === 'global').length,
      vaultCount: vaultEntries.length,
      pendingHandoffsCount: vaultEntries.filter((entry) => entry.kind === 'handoff' && entry.status === 'pending').length,
      vaultPaths,
      projectMemoryCount: projectMemoryEntries.length,
      userMemoryCount: userMemoryEntries.length,
      pinnedMemoryCount: [...projectMemoryEntries, ...userMemoryEntries].filter((e) => e.pinned).length,
      activityMapCount: activityMapEntries.length,
      pendingDistillSessions: distillStatus.pendingSessions,
      lastDistilledAt: distillStatus.lastDistilledAt,
      recentRecallReceipts,
      observationsCount: observations.count,
      recentObservations: observations.recent,
      latestSnapshot,
    },
    inventory,
    evolve,
    worker,
    warnings,
  };
}

/**
 * Print compact human-readable terminal HUD panel.
 * @param {object} hud
 */
function printHudHuman(hud) {
  const hostPairs = hud.hosts.targets
    .map((t) => `${t.target}:${t.installed ? 'ok' : 'missing'}`)
    .join(' ');
  const doc = hud.hosts.doctor;
  const latest = hud.runtime.latestSession;
  const snap = hud.memory.latestSnapshot;
  const inv = hud.inventory;

  console.log(`${BRAND_NAME} HUD | Project: ${hud.project.name} (${hud.project.id})`);
  console.log(`Root: ${hud.project.root}`);
  console.log(`Home: ${hud.hosts.homeDir} | Data: ${hud.hosts.dataDir}`);
  console.log(
    `Hosts: [${hostPairs}] | Rules: ${hud.hosts.coreRulesLines ?? 'missing'}L | Doctor: ${doc.passed}/${doc.total} (${doc.ok ? 'PASS' : 'FAIL'})`
  );
  if (latest) {
    const winStr = latest.lastWindowTokens === null ? '?' : String(latest.lastWindowTokens);
    console.log(
      `Runtime: active=${hud.runtime.activeSessionCount}/${hud.runtime.totalSessions} | latest=${latest.sessionId} tokens=${latest.lastContextTokens}/${winStr} calls=${latest.toolCallCount} compactions=${latest.lastSeenCompactionCount} read=${latest.readFilesCount} gated=${latest.gatedFilesCount} updated=${latest.updatedAt || 'n/a'}`
    );
  } else {
    console.log(`Runtime: active=0/${hud.runtime.totalSessions} | latest=none`);
  }
  console.log(
    `Memory: Project Memory=${hud.memory.projectMemoryCount ?? 0} | User Memory=${hud.memory.userMemoryCount ?? 0} (pinned=${hud.memory.pinnedMemoryCount ?? 0}, activityMap=${hud.memory.activityMapCount ?? 0}, pendingDistill=${hud.memory.pendingDistillSessions ?? 0}) | instincts=${hud.memory.instinctsCount} (project=${hud.memory.projectInstinctsCount}, global=${hud.memory.globalInstinctsCount}) | vault=${hud.memory.vaultCount} (pendingHandoffs=${hud.memory.pendingHandoffsCount}) | observations=${hud.memory.observationsCount}`
  );
  if (Array.isArray(hud.memory.recentRecallReceipts) && hud.memory.recentRecallReceipts.length > 0) {
    console.log(`Recent Recall Receipts (${hud.memory.recentRecallReceipts.length}):`);
    for (const r of hud.memory.recentRecallReceipts.slice(0, 3)) {
      console.log(`  - [${r.hookEvent}] emitted=${r.emitted.length}/${r.selected.length} omitted=${r.omitted.length} tokens=${r.budget?.usedTokens ?? 0}/${r.budget?.maxTokens ?? 0} query="${r.query}"`);
    }
  }
  if (snap.exists) {
    console.log(
      `Snapshot: present (count=${snap.snapshotCount}, session=${snap.sessionId || 'n/a'}, trigger=${snap.trigger || 'n/a'}, model=${snap.model || 'n/a'}, tokens=${snap.contextTokens || 'n/a'})`
    );
  } else {
    console.log(`Snapshot: none (count=${snap.snapshotCount})`);
  }
  if (hud.memory.recentObservations.length > 0) {
    console.log('Recent Observations:');
    for (const obs of hud.memory.recentObservations) {
      const rule = obs.ruleId || '-';
      const tool = obs.tool || '-';
      console.log(`  - [${obs.ts || 'n/a'}] ${obs.outcome} rule=${rule} tool=${tool}`);
    }
  }
  console.log(
    `Inventory: profile=${inv.profile} | hooks=${inv.activeHooksCount}/${inv.totalHooksCount} (${inv.activeHookIds.join(',')}) | guards=${inv.guardRulesCount} (${inv.guardRuleIds.join(',')}${inv.silentFailureGuardsActive ? '' : ':inactive'})`
  );
  if (hud.evolve) {
    const ev = hud.evolve;
    const evalStr = ev.latestEval && ev.latestEval.passRate !== null
      ? `${ev.latestEval.passRate}% (${ev.latestEval.passed}/${ev.latestEval.total})`
      : 'n/a';
    console.log(
      `Evolve (RSI): obs=${ev.totalObservations} | highRiskBlocks=${ev.highRiskBlocks} | proposals(pending=${ev.proposals.pending}, promoted=${ev.proposals.promoted}, rejected=${ev.proposals.rejected}) | latestEval=${evalStr}`
    );
  }
  if (hud.worker) {
    const w = hud.worker;
    const errPart = w.lastError ? ` | lastError=${w.lastError}` : '';
    console.log(
      `Worker: enabled=${w.enabled} | driver=${w.driver} | status=${w.status} | lastRun=${w.lastRunAt || 'never'} | failures=${w.consecutiveFailures}/${w.maxRetries}${errPart}`
    );
  }
  if (hud.warnings.length > 0) {
    console.log(`Warnings (${hud.warnings.length}):`);
    for (const w of hud.warnings) {
      console.log(`  - ${w}`);
    }
  }
}

/**
 * Main CLI entrypoint.
 */
function main() {
  const { cmd, positionals, opts } = parseArgs(process.argv.slice(2));
  if (opts.help || !cmd) {
    console.log(HELP_TEXT);
    return;
  }

  if (opts.home === true || (typeof opts.home === 'string' && !opts.home.trim())) {
    throw new Error('Option --home requires a non-empty directory path');
  }
  const homeArg = typeof opts.home === 'string' ? opts.home : undefined;
  const targets = parseTargets(typeof opts.targets === 'string' ? opts.targets : undefined);
  const rulesOpt = typeof opts.rules === 'string' ? opts.rules : '';
  const paths = resolvePaths({ homeArg, env: process.env });

  if (cmd === 'status') {
    const status = inspectAllStatus({ ...paths, targets, repoRoot: REPO_ROOT, rulesOpt });
    if (opts.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      printStatusHuman(status);
    }
    return;
  }

  if (cmd === 'diff') {
    const diff = formatPlanDiff({ homeDir: paths.homeDir, targets, repoRoot: REPO_ROOT, rulesOpt, env: paths.env });
    if (opts.json) {
      console.log(JSON.stringify({ changedCount: diff.changedCount, diff: diff.text }, null, 2));
    } else {
      console.log(diff.text);
      console.log(`\nSummary: ${diff.changedCount} pending change(s).`);
    }
    return;
  }

  if (cmd === 'install') {
    const isApply = Boolean(opts.apply) && !opts['dry-run'];
    if (!isApply) {
      const diff = formatPlanDiff({ homeDir: paths.homeDir, targets, repoRoot: REPO_ROOT, rulesOpt, env: paths.env });
      if (opts.json) {
        console.log(JSON.stringify({ mode: 'dry-run', changedCount: diff.changedCount, diff: diff.text }, null, 2));
      } else {
        console.log(diff.text);
        console.log(`\nDry-run only (${diff.changedCount} pending change(s)) — no files modified. Re-run with --apply to write.`);
      }
      return;
    }
    const result = applyInstall({ ...paths, targets, repoRoot: REPO_ROOT, rulesOpt });
    if (opts.json) {
      console.log(JSON.stringify({ mode: 'apply', ...result }, null, 2));
    } else {
      for (const item of result.applied) {
        console.log(`[${item.action.toUpperCase()}] ${item.targetPath}`);
      }
      if (result.backupDir) console.log(`Backups: ${result.backupDir}`);
      console.log(`Install state: ${result.statePath}`);
    }
    return;
  }

  if (cmd === 'rollback') {
    const result = runRollback({ dataDir: paths.dataDir });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Restored ${result.restoredFiles.length} file(s), removed ${result.removedFiles.length} file(s), cleaned ${result.removedDirs.length} dir(s).`);
    }
    return;
  }

  if (cmd === 'doctor') {
    const report = runDoctor({ ...paths, targets, repoRoot: REPO_ROOT, rulesOpt });
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      for (const check of report.checks) {
        console.log(`[${check.ok ? 'PASS' : 'FAIL'}] ${check.name}: ${check.detail}`);
      }
    }
    if (!report.ok) process.exitCode = 1;
    return;
  }

  if (cmd === 'hud') {
    const hud = buildHudReport({ paths, targets, cwd: process.cwd(), rulesOpt });
    if (opts.json) {
      console.log(JSON.stringify(hud, null, 2));
    } else {
      printHudHuman(hud);
    }
    return;
  }

  if (cmd === 'git-pre-commit') {
    const { runGitPreCommitCheck } = require(path.join(REPO_ROOT, 'core', 'hooks', 'guards'));
    const res = runGitPreCommitCheck({ cwd: process.cwd(), env: paths.env });
    if (Array.isArray(res.warnings) && res.warnings.length > 0) {
      for (const w of res.warnings) {
        process.stderr.write(`${CLI_PREFIX} Warning: ${w}\n`);
      }
    }
    if (!res.ok) {
      process.stderr.write(`${res.blockedReason || `Blocked by ${BRAND_NAME} git-pre-commit check`}\n`);
      process.exitCode = 1;
    }
    return;
  }

  if (cmd === 'skills') {
    const sub = positionals[0] || '';
    if (sub !== 'dedupe') {
      throw new Error('Usage: harness skills dedupe [--home <dir>] [--apply] [--force] [--json]');
    }
    const { dedupeCrossHostSkills } = require(path.join(REPO_ROOT, 'core', 'skills', 'dedupe'));
    const res = dedupeCrossHostSkills({
      homeDir: paths.homeDir,
      apply: Boolean(opts.apply) && !opts['dry-run'],
      force: Boolean(opts.force),
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }
    if (res.mode === 'dry-run') {
      console.log(`Shared root: ${res.sharedDir} (${res.sharedCount} skills)`);
      console.log(`Duplicates found: ${res.duplicates.length} (identical=${res.identicalDuplicates.length}, diverged=${res.divergedDuplicates.length})`);
      for (const d of res.duplicates) {
        console.log(`  - [${d.harness}] ${d.name} (${d.identical ? 'identical' : 'diverged'}): ${d.duplicatePath}`);
      }
      if (res.redundantCuratorDirs.length > 0) {
        console.log(`Redundant skill-curator dirs: ${res.redundantCuratorDirs.map((r) => r.path).join(', ')}`);
      }
      if (!res.ok) {
        console.log('Dry-run only — re-run with `--apply` to remove identical copies and clean skill-curator config.');
      }
      return;
    }
    console.log(`Removed ${res.removed.length} duplicate(s); skipped ${res.skippedDiverged.length} diverged; curatorConfigUpdated=${res.updatedCuratorConfig}.`);
    if (res.skippedDiverged.length > 0) {
      console.log('Re-run with `--force` to also remove diverged duplicates.');
    }
    return;
  }

  if (cmd === 'evolve') {
    handleEvolveCommand(positionals, opts, paths.env);
    return;
  }

  if (cmd === 'memory') {
    handleMemoryCommand(positionals, opts, paths.env);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run \`harness --help\` for usage.`);
}

try {
  main();
} catch (err) {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exitCode = 1;
}
