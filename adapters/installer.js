'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  CORE_RULES_MAX_LINES,
  DATA_DIR_NAME,
  PLUGIN_NAME,
  VERSION,
} = require('../core/constants');
const {
  REPO_ROOT,
  getCoreRulesPath,
  normalizeLineEndings,
  readCoreRules,
  readJsonIfExists,
  writeFileAtomic,
} = require('./shared');
const { resolveHomeDir } = require('../core/memory/paths');
const { inspectCrossHostSkillDuplicates } = require('../core/skills/dedupe');
const claudeManifest = require('./claude/manifest');
const antigravityManifest = require('./antigravity/manifest');
const codexManifest = require('./codex/manifest');
const piManifest = require('./pi/manifest');

const TARGET_MANIFESTS = {
  claude: claudeManifest,
  antigravity: antigravityManifest,
  codex: codexManifest,
  pi: piManifest,
};

const DEFAULT_TARGETS = ['claude', 'antigravity', 'codex'];
const ALL_TARGETS = Object.keys(TARGET_MANIFESTS);

/**
 * Parse and validate --targets CSV list (defaults to claude, antigravity, codex; supports pi and 'all').
 * @param {string | undefined} rawTargets
 * @returns {string[]}
 */
function parseTargets(rawTargets) {
  if (!rawTargets) return [...DEFAULT_TARGETS];
  const parsed = String(rawTargets)
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (parsed.length === 0) return [...DEFAULT_TARGETS];
  if (parsed.includes('all')) return [...ALL_TARGETS];
  const invalid = parsed.filter((t) => !TARGET_MANIFESTS[t]);
  if (invalid.length > 0) {
    throw new Error(`Unknown target(s): ${invalid.join(', ')}. Valid targets: ${ALL_TARGETS.join(', ')}`);
  }
  return [...new Set(parsed)];
}

/**
 * Resolve target home directory, effective env, dataDir, and backup directory.
 * When --home is specified and HARNESS_DATA_DIR is not explicitly set, HARNESS_DATA_DIR
 * defaults inside <home>/.local/share/boring-harness so tests never touch real $HOME.
 * @param {{ homeArg?: string, env?: NodeJS.ProcessEnv }} params
 * @returns {{ homeDir: string, dataDir: string, backupsRoot: string, env: NodeJS.ProcessEnv }}
 */
function resolvePaths({ homeArg, env = process.env } = {}) {
  const homeDir = homeArg ? path.resolve(homeArg) : resolveHomeDir(env);
  const effectiveEnv = { ...env };
  if (homeArg) {
    effectiveEnv.HOME = homeDir;
    effectiveEnv.USERPROFILE = homeDir;
    if (!env.HARNESS_DATA_DIR) {
      effectiveEnv.HARNESS_DATA_DIR = path.join(homeDir, '.local', 'share', DATA_DIR_NAME);
    }
  }
  const dataDir = effectiveEnv.HARNESS_DATA_DIR || path.join(homeDir, '.local', 'share', DATA_DIR_NAME);
  const backupsRoot = path.join(dataDir, 'backups');
  return { homeDir, dataDir, backupsRoot, env: effectiveEnv };
}

/**
 * Count lines identically to `wc -l` (newline-delimited lines).
 * @param {string} text
 * @returns {number}
 */
function countLines(text) {
  if (!text) return 0;
  const parts = text.split('\n');
  return text.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * Collect deployment operations across selected targets.
 * @param {{ homeDir: string, targets: string[], repoRoot?: string }} params
 * @returns {object[]}
 */
function collectOperations({ homeDir, targets, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const operations = [];
  for (const target of targets) {
    const manifest = TARGET_MANIFESTS[target];
    const plan = manifest.buildPlan({ homeDir, repoRoot, rulesOpt, env });
    operations.push(...plan.operations);
  }
  return operations;
}

/**
 * Compute a compact line-level unified diff between two strings.
 * @param {string} beforeText
 * @param {string} afterText
 * @returns {string[]}
 */
function buildUnifiedDiffLines(beforeText, afterText) {
  const a = beforeText.split('\n');
  const b = afterText.split('\n');
  const n = a.length;
  const m = b.length;

  // Fallback summary if files are very large to keep LCS O(N*M) bounded.
  if (n * m > 250000) {
    return [`- (${n} lines before)`, `+ (${m} lines after)`];
  }

  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j] ? 1 + dp[i + 1][j + 1] : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const rawOps = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      rawOps.push({ kind: ' ', line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      rawOps.push({ kind: '-', line: a[i] });
      i += 1;
    } else {
      rawOps.push({ kind: '+', line: b[j] });
      j += 1;
    }
  }
  while (i < n) rawOps.push({ kind: '-', line: a[i++] });
  while (j < m) rawOps.push({ kind: '+', line: b[j++] });

  const out = [];
  const context = 2;
  const changedIdx = new Set();
  rawOps.forEach((op, idx) => {
    if (op.kind !== ' ') {
      for (let k = Math.max(0, idx - context); k <= Math.min(rawOps.length - 1, idx + context); k += 1) {
        changedIdx.add(k);
      }
    }
  });

  let skipping = false;
  for (let idx = 0; idx < rawOps.length; idx += 1) {
    if (!changedIdx.has(idx)) {
      if (!skipping) {
        out.push('  ...');
        skipping = true;
      }
      continue;
    }
    skipping = false;
    out.push(`${rawOps[idx].kind} ${rawOps[idx].line}`);
  }
  return out;
}

/**
 * Format a read-only diff report across planned operations.
 * @param {{ homeDir: string, targets: string[], repoRoot?: string }} params
 * @returns {{ text: string, changedCount: number, operations: object[] }}
 */
function formatPlanDiff({ homeDir, targets, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const operations = collectOperations({ homeDir, targets, repoRoot, rulesOpt, env });
  const lines = [];
  let changedCount = 0;

  for (const op of operations) {
    if (op.type === 'preserve') {
      lines.push(`[PRESERVE] ${op.targetPath} — ${op.description}`);
      continue;
    }
    if (op.type === 'retire') {
      changedCount += 1;
      lines.push(`[RETIRE] ${op.targetPath} — ${op.description}`);
      continue;
    }
    if (!fs.existsSync(op.targetPath)) {
      changedCount += 1;
      lines.push(`[CREATE] ${op.targetPath} — ${op.description}`);
      const preview = op.content.split('\n').slice(0, 20).map((l) => `+ ${l}`);
      if (op.content.split('\n').length > 20) preview.push('+ ...');
      lines.push(...preview);
      continue;
    }
    const existing = fs.readFileSync(op.targetPath, 'utf8');
    if (normalizeLineEndings(existing) === normalizeLineEndings(op.content)) {
      lines.push(`[UNCHANGED] ${op.targetPath}`);
      continue;
    }
    changedCount += 1;
    lines.push(`[UPDATE] ${op.targetPath} — ${op.description}`);
    lines.push(...buildUnifiedDiffLines(existing, op.content));
  }

  return { text: lines.join('\n'), changedCount, operations };
}

/**
 * Create missing directories under baseDir and record newly created paths for clean rollback.
 * @param {string} targetDir
 * @param {string} homeDir
 * @param {Set<string>} createdDirs
 */
function ensureDirWithTracking(targetDir, homeDir, createdDirs) {
  if (fs.existsSync(targetDir)) return;
  const missing = [];
  let cursor = path.resolve(targetDir);
  const stopAt = path.resolve(homeDir);
  while (cursor && cursor !== stopAt && cursor !== path.dirname(cursor)) {
    if (fs.existsSync(cursor)) break;
    missing.unshift(cursor);
    cursor = path.dirname(cursor);
  }
  for (const dir of missing) {
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      createdDirs.add(dir);
    }
  }
  if (!fs.existsSync(targetDir)) {
    fs.mkdirSync(targetDir, { recursive: true });
  }
}

/**
 * Copy an existing file into backupRoot preserving its relative path from homeDir.
 * @param {string} targetPath
 * @param {string} homeDir
 * @param {string} backupDir
 * @returns {string}
 */
function backupFileTo(targetPath, homeDir, backupDir) {
  const rel = path.relative(homeDir, targetPath);
  const safeRel = rel.startsWith('..') || path.isAbsolute(rel)
    ? path.join(
      '__external__',
      targetPath.replace(/^([A-Za-z]):[\\/]+/, '$1_drive/').replace(/^\/+/, '')
    )
    : rel;
  const backupPath = path.join(backupDir, safeRel);
  fs.mkdirSync(path.dirname(backupPath), { recursive: true });
  fs.copyFileSync(targetPath, backupPath);
  return backupPath;
}

/**
 * Apply planned operations under homeDir with timestamped backups and install-state.json manifest.
 * @param {{ homeDir: string, dataDir: string, backupsRoot: string, targets: string[], repoRoot?: string }} params
 * @returns {object}
 */
function applyInstall({ homeDir, dataDir, backupsRoot, targets, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const operations = collectOperations({ homeDir, targets, repoRoot, rulesOpt, env });
  const statePath = path.join(dataDir, 'install-state.json');
  const existingState = readJsonIfExists(statePath);

  const backedUpMap = new Map();
  const createdFilesSet = new Set();
  const createdDirsSet = new Set();

  if (existingState.exists && existingState.data) {
    for (const item of existingState.data.backedUpFiles || []) {
      if (item && item.targetPath) backedUpMap.set(item.targetPath, item);
    }
    for (const file of existingState.data.createdFiles || []) {
      createdFilesSet.add(file);
    }
    for (const dir of existingState.data.createdDirs || []) {
      createdDirsSet.add(dir);
    }
  }

  const ts = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(backupsRoot, ts);
  let createdBackupInThisRun = false;
  const applied = [];

  for (const op of operations) {
    if (op.type === 'preserve') continue;

    if (op.type === 'retire') {
      if (!fs.existsSync(op.targetPath)) continue;
      if (!backedUpMap.has(op.targetPath) && !createdFilesSet.has(op.targetPath)) {
        const backupPath = backupFileTo(op.targetPath, homeDir, backupDir);
        createdBackupInThisRun = true;
        backedUpMap.set(op.targetPath, { targetPath: op.targetPath, backupPath, retired: true });
      }
      fs.unlinkSync(op.targetPath);
      applied.push({ action: 'retired', targetPath: op.targetPath });
      continue;
    }

    const exists = fs.existsSync(op.targetPath);
    if (exists && normalizeLineEndings(fs.readFileSync(op.targetPath, 'utf8')) === normalizeLineEndings(op.content)) {
      applied.push({ action: 'unchanged', targetPath: op.targetPath });
      continue;
    }

    if (exists) {
      if (!backedUpMap.has(op.targetPath) && !createdFilesSet.has(op.targetPath)) {
        const backupPath = backupFileTo(op.targetPath, homeDir, backupDir);
        createdBackupInThisRun = true;
        backedUpMap.set(op.targetPath, { targetPath: op.targetPath, backupPath, retired: false });
      }
    } else {
      ensureDirWithTracking(path.dirname(op.targetPath), homeDir, createdDirsSet);
      if (!backedUpMap.has(op.targetPath)) {
        createdFilesSet.add(op.targetPath);
      }
    }

    writeFileAtomic(op.targetPath, op.content, op.executable ? 0o755 : undefined);
    applied.push({ action: exists ? 'updated' : 'created', targetPath: op.targetPath });
  }

  const prevBackupDir = existingState.exists && existingState.data ? existingState.data.backupDir : null;
  const nextState = {
    version: VERSION,
    installedAt: existingState.exists && existingState.data ? existingState.data.installedAt : new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    homeDir,
    repoRoot,
    rulesOpt: rulesOpt || '',
    targets,
    backupDir: createdBackupInThisRun ? backupDir : prevBackupDir,
    backedUpFiles: Array.from(backedUpMap.values()),
    createdFiles: Array.from(createdFilesSet),
    createdDirs: Array.from(createdDirsSet),
  };

  writeFileAtomic(statePath, `${JSON.stringify(nextState, null, 2)}\n`);
  return { statePath, backupDir: nextState.backupDir, applied, state: nextState };
}

/**
 * Restore backed-up files and remove harness-created files recorded in install-state.json.
 * @param {{ dataDir: string }} params
 * @returns {{ restoredFiles: string[], removedFiles: string[], removedDirs: string[] }}
 */
function runRollback({ dataDir }) {
  const statePath = path.join(dataDir, 'install-state.json');
  const existing = readJsonIfExists(statePath);
  if (!existing.exists || !existing.data) {
    throw new Error(`No install-state.json found at ${statePath}; nothing to roll back.`);
  }

  const state = existing.data;
  const restoredFiles = [];
  const removedFiles = [];
  const removedDirs = [];

  for (const item of state.backedUpFiles || []) {
    if (!item || !item.targetPath || !item.backupPath) continue;
    if (!fs.existsSync(item.backupPath)) {
      throw new Error(`Missing backup file ${item.backupPath} needed to restore ${item.targetPath}`);
    }
    fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
    fs.copyFileSync(item.backupPath, item.targetPath);
    restoredFiles.push(item.targetPath);
  }

  for (const filePath of state.createdFiles || []) {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      removedFiles.push(filePath);
    }
  }

  const sortedDirs = [...(state.createdDirs || [])].sort((a, b) => b.length - a.length);
  for (const dirPath of sortedDirs) {
    if (fs.existsSync(dirPath)) {
      const entries = fs.readdirSync(dirPath);
      if (entries.length === 0) {
        fs.rmdirSync(dirPath);
        removedDirs.push(dirPath);
      }
    }
  }

  fs.unlinkSync(statePath);
  return { restoredFiles, removedFiles, removedDirs };
}

/**
 * Inspect status for selected targets and install-state.json.
 * @param {{ homeDir: string, dataDir: string, targets: string[], repoRoot?: string }} params
 * @returns {object}
 */
function inspectAllStatus({ homeDir, dataDir, targets, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const statePath = path.join(dataDir, 'install-state.json');
  const state = readJsonIfExists(statePath);
  const effectiveRulesOpt = rulesOpt || (state.data && state.data.rulesOpt) || '';
  const coreRulesPath = getCoreRulesPath(repoRoot, effectiveRulesOpt, env);
  const coreRulesLines = fs.existsSync(coreRulesPath) ? countLines(normalizeLineEndings(fs.readFileSync(coreRulesPath, 'utf8'))) : null;

  return {
    homeDir,
    dataDir,
    repoRoot,
    rulesPath: coreRulesPath,
    installStateExists: state.exists,
    installedAt: state.data ? state.data.installedAt : null,
    coreRulesLines,
    targets: targets.map((t) => TARGET_MANIFESTS[t].inspectStatus({ homeDir, repoRoot, rulesOpt: effectiveRulesOpt, env })),
  };
}

/**
 * Check whether an installed JSON target parses cleanly and satisfies structural invariants.
 * @param {string} name
 * @param {string} filePath
 * @returns {{ name: string, ok: boolean, detail: string }}
 */
function checkJsonFile(name, filePath) {
  if (!fs.existsSync(filePath)) {
    return { name, ok: false, detail: `Missing file: ${filePath}` };
  }
  try {
    readJsonIfExists(filePath);
    return { name, ok: true, detail: `Valid JSON: ${filePath}` };
  } catch (err) {
    return { name, ok: false, detail: err.message };
  }
}

/**
 * Run a single doctor check safely, returning a structured pass/fail check object.
 * @param {string} name
 * @param {() => { ok: boolean, detail: string }} fn
 * @returns {{ name: string, ok: boolean, detail: string }}
 */
function safeCheck(name, fn) {
  try {
    const res = fn();
    return { name, ok: Boolean(res.ok), detail: String(res.detail || '') };
  } catch (err) {
    return { name, ok: false, detail: err.message };
  }
}

/**
 * Run health checks across core rules, hook entrypoints, memory vault, and deployed target files.
 * @param {{ homeDir: string, dataDir: string, env: NodeJS.ProcessEnv, targets: string[], repoRoot?: string }} params
 * @returns {{ ok: boolean, checks: Array<{ name: string, ok: boolean, detail: string }> }}
 */
function runDoctor({ homeDir, dataDir, env, targets, repoRoot = REPO_ROOT, rulesOpt = '', platform = process.platform }) {
  const checks = [];
  const state = readJsonIfExists(path.join(dataDir, 'install-state.json'));
  const effectiveRulesOpt = rulesOpt || (state.data && state.data.rulesOpt) || '';

  // 1. Core global rules line budget <= 75
  checks.push(
    safeCheck('core-rules-line-budget', () => {
      const rulesPath = getCoreRulesPath(repoRoot, effectiveRulesOpt, env);
      const lines = countLines(readCoreRules(repoRoot, effectiveRulesOpt, env));
      return {
        ok: lines > 0 && lines <= CORE_RULES_MAX_LINES,
        detail: `${path.basename(rulesPath)} is ${lines} lines (limit <= ${CORE_RULES_MAX_LINES})`,
      };
    })
  );

  // 2. Executables / platform runners exist (POSIX requires +x, Windows checks readable entrypoint + .cmd)
  const isWin = platform === 'win32';
  const accessMode = isWin ? fs.constants.R_OK : fs.constants.X_OK;
  const execFiles = [
    path.join(repoRoot, 'bin', 'harness.js'),
    path.join(repoRoot, 'adapters', 'codex', isWin ? 'git-pre-commit.cmd' : 'git-pre-commit.sh'),
  ];
  for (const file of execFiles) {
    checks.push(
      safeCheck(`executable:${path.relative(repoRoot, file).replace(/\\/g, '/')}`, () => {
        fs.accessSync(file, accessMode);
        return { ok: true, detail: `${file} is ${isWin ? 'present' : 'executable'}` };
      })
    );
  }

  // 3. Hook entrypoints & core modules load cleanly
  const loadModules = [
    'core/hooks/dispatcher.js',
    'core/hooks/guards/index.js',
    'core/memory/index.js',
    'adapters/claude/hook-entry.js',
    'adapters/antigravity/hook-entry.js',
    'adapters/codex/hook-entry.js',
    'adapters/pi/hook-entry.js',
  ];
  for (const rel of loadModules) {
    const abs = path.join(repoRoot, rel);
    checks.push(
      safeCheck(`module:${rel}`, () => {
        require(abs);
        return { ok: true, detail: `Loaded ${rel}` };
      })
    );
  }

  // 4. Memory vault doctor, distillation worker status & cross-host skill deduplication guard
  checks.push(
    safeCheck('memory-vault-doctor', () => {
      const { vaultDoctor } = require(path.join(repoRoot, 'core', 'memory'));
      const res = vaultDoctor({ cwd: process.cwd(), env });
      return {
        ok: Boolean(res && res.ok),
        detail: res && res.ok ? 'Memory vault healthy' : `Vault issues: ${(res && res.issues || []).join('; ')}`,
      };
    })
  );

  checks.push(
    safeCheck('distill-worker', () => {
      const { getDistillWorkerStatus } = require(path.join(repoRoot, 'core', 'memory'));
      const ws = getDistillWorkerStatus({ env });
      if (!ws.enabled) {
        return {
          ok: true,
          detail: 'Background distillation worker disabled (default off)',
        };
      }
      if (ws.status === 'error') {
        return {
          ok: false,
          detail: `Background worker error (driver=${ws.driver}, failures=${ws.consecutiveFailures}/${ws.maxRetries}, lastRun=${ws.lastRunAt || 'n/a'}): ${ws.lastError || 'unknown error'}`,
        };
      }
      return {
        ok: true,
        detail: `Background worker enabled (driver=${ws.driver}, status=${ws.status}, lastRun=${ws.lastRunAt || 'never'})`,
      };
    })
  );

  checks.push(
    safeCheck('cross-host-skill-duplicates', () => {
      const dupRes = inspectCrossHostSkillDuplicates(homeDir);
      if (dupRes.ok) {
        return {
          ok: true,
          detail: 'No duplicate skills across ~/.agents/skills and dual-scanning host dirs',
        };
      }
      const parts = [];
      if (dupRes.duplicates.length > 0) {
        const hosts = Array.from(new Set(dupRes.duplicates.map((d) => d.harness))).join(', ');
        parts.push(`${dupRes.duplicates.length} duplicate skill(s) in [${hosts}]`);
      }
      if (dupRes.redundantCuratorDirs.length > 0) {
        parts.push(`redundant skill-curator dirs: ${dupRes.redundantCuratorDirs.map((d) => d.path).join(', ')}`);
      }
      return {
        ok: false,
        detail: `${parts.join('; ')} — run \`node bin/harness.js skills dedupe --apply\``,
      };
    })
  );

  // 5. Target deployment verification when installed
  const installedTargets = state.exists && state.data && Array.isArray(state.data.targets)
    ? new Set(state.data.targets)
    : new Set();

  for (const target of targets) {
    const shouldVerify = installedTargets.has(target);
    if (target === 'claude') {
      const settingsPath = path.join(homeDir, '.claude', 'settings.json');
      if (shouldVerify || fs.existsSync(settingsPath)) {
        const jsonCheck = checkJsonFile('claude-settings-json', settingsPath);
        checks.push(jsonCheck);
        if (jsonCheck.ok && shouldVerify) {
          const parsed = readJsonIfExists(settingsPath).data;
          const rawStr = JSON.stringify(parsed.hooks || {});
          const noPonytail = !rawStr.includes('ponytail-context.sh');
          checks.push({
            name: 'claude-ponytail-removed',
            ok: noPonytail,
            detail: noPonytail ? 'ponytail-context.sh removed from Claude hooks' : 'ponytail-context.sh still present in Claude hooks',
          });
          const status = claudeManifest.inspectStatus({ homeDir, repoRoot, rulesOpt: effectiveRulesOpt, env });
          checks.push({
            name: 'claude-deployment',
            ok: status.installed,
            detail: status.installed
              ? 'Claude CLAUDE.md and all 7 hook events installed'
              : `Missing Claude events or mismatched CLAUDE.md: ${JSON.stringify(status.details.missingEvents)}`,
          });
        }
      }
    }

    if (target === 'antigravity') {
      const pluginDir = path.join(homeDir, '.gemini', 'config', 'plugins', PLUGIN_NAME);
      if (shouldVerify || fs.existsSync(pluginDir)) {
        checks.push(checkJsonFile('antigravity-plugin-json', path.join(pluginDir, 'plugin.json')));
        checks.push(checkJsonFile('antigravity-hooks-json', path.join(pluginDir, 'hooks.json')));
        if (shouldVerify) {
          const status = antigravityManifest.inspectStatus({ homeDir, repoRoot, rulesOpt: effectiveRulesOpt, env });
          checks.push({
            name: 'antigravity-deployment',
            ok: status.installed,
            detail: status.installed
              ? `Antigravity ${PLUGIN_NAME} plugin installed and duplicate migrated-settings rule retired`
              : `Antigravity plugin incomplete: ${JSON.stringify(status.details)}`,
          });
        }
      }
    }

    if (target === 'codex') {
      const hooksPath = path.join(homeDir, '.codex', 'hooks.json');
      if (shouldVerify || fs.existsSync(hooksPath)) {
        checks.push(checkJsonFile('codex-hooks-json', hooksPath));
        if (shouldVerify) {
          const status = codexManifest.inspectStatus({ homeDir, repoRoot, rulesOpt: effectiveRulesOpt, env });
          checks.push({
            name: 'codex-deployment',
            ok: status.installed,
            detail: status.installed
              ? 'Codex AGENTS.md and all 8 hooks.json events installed'
              : `Codex deployment incomplete: ${JSON.stringify(status.details)}`,
          });
        }
      }
    }

    if (target === 'pi') {
      const extPath = path.join(homeDir, '.pi', 'agent', 'extensions', `${PLUGIN_NAME}.js`);
      if (shouldVerify || fs.existsSync(extPath)) {
        const status = piManifest.inspectStatus({ homeDir, repoRoot, rulesOpt: effectiveRulesOpt, env });
        checks.push({
          name: 'pi-deployment',
          ok: status.installed,
          detail: status.installed
            ? `Pi Agent AGENTS.md and ${PLUGIN_NAME}.js extension installed`
            : `Pi Agent deployment incomplete: ${JSON.stringify(status.details)}`,
        });
      }
    }
  }

  return {
    ok: checks.every((c) => c.ok),
    checks,
  };
}

module.exports = {
  ALL_TARGETS,
  TARGET_MANIFESTS,
  applyInstall,
  buildUnifiedDiffLines,
  collectOperations,
  countLines,
  formatPlanDiff,
  inspectAllStatus,
  parseTargets,
  resolvePaths,
  runDoctor,
  runRollback,
};
