#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { resolveHomeDir, resolveDataDir } = require('../core/memory/paths');
const { BRAND_NAME, DATA_DIR_NAME, VERSION } = require('../core/constants');
const { listVisibleSkillNames } = require('../core/skills/dedupe');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_EXCLUDES = new Set([
  '.git',
  '.DS_Store',
  'dist',
  'node_modules',
  '__pycache__',
]);
const SECRET_TOML_KEY_RE = /^\s*(?:[A-Za-z0-9_.-]*(?:api_key|token|secret|password|credential|bearer|auth)[A-Za-z0-9_.-]*)\s*=/i;

/**
 * Copy a directory or file tree while dereferencing symlinks.
 * Broken symlinks are skipped cleanly and recorded in `warnings`.
 * @param {string} src
 * @param {string} dest
 * @param {{ excludeNames?: Set<string>, excludeExts?: Set<string>, excludeRelPaths?: Set<string>, baseRoot?: string, warnings?: string[] }} [opts]
 * @returns {number} Count of copied files
 */
function copyDereferenced(src, dest, opts = {}) {
  const {
    excludeNames = DEFAULT_EXCLUDES,
    excludeExts = new Set(['.pyc', '.pyo', '.log']),
    excludeRelPaths = new Set(),
    baseRoot = src,
    warnings = [],
  } = opts;

  let lstat;
  try {
    lstat = fs.lstatSync(src);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 0;
    }
    throw new Error(`Failed to inspect ${src}: ${err.message}`, { cause: err });
  }

  let stat = lstat;
  if (lstat.isSymbolicLink()) {
    try {
      stat = fs.statSync(src);
    } catch (err) {
      warnings.push(`Skipped dangling symlink ${src}: ${err.message}`);
      return 0;
    }
  }

  const rel = path.relative(baseRoot, src).replace(/\\/g, '/');
  if (rel && excludeRelPaths.has(rel)) {
    return 0;
  }

  const name = path.basename(src);
  if (excludeNames.has(name)) {
    return 0;
  }

  if (stat.isFile()) {
    const ext = path.extname(name).toLowerCase();
    if (excludeExts.has(ext)) {
      return 0;
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
    return 1;
  }

  if (!stat.isDirectory()) {
    return 0;
  }

  fs.mkdirSync(dest, { recursive: true });
  let count = 0;
  for (const entry of fs.readdirSync(src)) {
    count += copyDereferenced(path.join(src, entry), path.join(dest, entry), {
      excludeNames,
      excludeExts,
      excludeRelPaths,
      baseRoot,
      warnings,
    });
  }
  return count;
}

/**
 * Export non-secret Claude & Codex preferences into bundle preferences/.
 * Never copies env secrets, auth tokens, sqlite DBs, or host hook paths.
 * @param {string} homeDir
 * @param {string} prefsDir
 * @returns {{ claudePrefsExported: boolean, codexConfigExported: boolean }}
 */
function exportSafePreferences(homeDir, prefsDir) {
  let claudePrefsExported = false;
  let codexConfigExported = false;
  fs.mkdirSync(prefsDir, { recursive: true });

  const claudeSettingsPath = path.join(homeDir, '.claude', 'settings.json');
  if (fs.existsSync(claudeSettingsPath)) {
    const raw = fs.readFileSync(claudeSettingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    const safePrefs = {};
    if (typeof parsed.theme === 'string' && parsed.theme) {
      safePrefs.theme = parsed.theme;
    }
    if (typeof parsed.includeCoAuthoredBy === 'boolean') {
      safePrefs.includeCoAuthoredBy = parsed.includeCoAuthoredBy;
    }
    if (Object.keys(safePrefs).length > 0) {
      fs.writeFileSync(path.join(prefsDir, 'claude-prefs.json'), `${JSON.stringify(safePrefs, null, 2)}\n`, 'utf8');
      claudePrefsExported = true;
    }
  }

  const codexConfigPath = path.join(homeDir, '.codex', 'config.toml');
  if (fs.existsSync(codexConfigPath)) {
    const rawLines = fs.readFileSync(codexConfigPath, 'utf8').split(/\r?\n/);
    const filtered = rawLines.filter((line) => !SECRET_TOML_KEY_RE.test(line));
    fs.writeFileSync(path.join(prefsDir, 'codex-config.toml'), `${filtered.join('\n').trimEnd()}\n`, 'utf8');
    codexConfigExported = true;
  }

  return { claudePrefsExported, codexConfigExported };
}

/**
 * Create a zip archive next to bundleDir using macOS `ditto` or cross-platform fallback.
 * @param {string} bundleDir
 * @returns {string} Path to generated zip archive
 */
function createZipArchive(bundleDir) {
  const zipPath = `${bundleDir}.zip`;
  if (fs.existsSync(zipPath)) {
    fs.rmSync(zipPath, { force: true });
  }

  if (process.platform === 'darwin' && fs.existsSync('/usr/bin/ditto')) {
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', bundleDir, zipPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 120000,
    });
    return zipPath;
  }

  if (process.platform === 'win32') {
    execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-Command',
        `Compress-Archive -Path '${bundleDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
      ],
      { stdio: ['ignore', 'pipe', 'pipe'], timeout: 120000 }
    );
    return zipPath;
  }

  execFileSync('zip', ['-r', '-q', zipPath, path.basename(bundleDir)], {
    cwd: path.dirname(bundleDir),
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120000,
  });
  return zipPath;
}

/**
 * Write bundle-level Windows quick-start README and double-clickable CMD launcher.
 * @param {string} bundleDir
 */
function writeWindowsLaunchers(bundleDir) {
  const templatePath = path.join(REPO_ROOT, 'scripts', 'templates', 'install-windows.ps1');
  const psRaw = fs.readFileSync(templatePath, 'utf8').replace(/\r?\n/g, '\r\n');
  fs.writeFileSync(path.join(bundleDir, 'install-windows.ps1'), `\uFEFF${psRaw}`, 'utf8');

  const cmdText = [
    '@echo off',
    'setlocal',
    `echo === ${BRAND_NAME} v${VERSION} Windows Migration ===`,
    'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install-windows.ps1" %*',
    'set EXIT_CODE=%ERRORLEVEL%',
    'echo.',
    'if %EXIT_CODE% neq 0 (',
    '  echo Migration finished with errors (exit %EXIT_CODE%).',
    ') else (',
    '  echo Migration succeeded!',
    ')',
    'pause',
    'exit /b %EXIT_CODE%',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(bundleDir, 'install-windows.cmd'), cmdText, 'utf8');

  const readme = [
    `# ${BRAND_NAME} v${VERSION} — Windows Migration Kit`,
    '',
    '## Prerequisites on Windows',
    '1. Node.js >= 20 (`winget install OpenJS.NodeJS.LTS`)',
    '2. Git (`winget install Git.Git`)',
    '3. Target AI clients installed (Claude Code / Codex / Antigravity / Pi Agent)',
    '',
    '## How to Install (One Step)',
    `1. Extract this folder to a **permanent** directory (for example \`C:\\Users\\<YourName>\\${DATA_DIR_NAME}-kit\`). Do not run from Temp or delete this folder afterwards, because Agent hooks execute scripts inside \`harness\\\`.`,
    '2. Double-click `install-windows.cmd`, OR run in PowerShell:',
    '   ```powershell',
    '   powershell -ExecutionPolicy Bypass -File .\\install-windows.ps1',
    '   ```',
    '   Optional: install only detected hosts on your Windows machine:',
    '   ```powershell',
    '   powershell -ExecutionPolicy Bypass -File .\\install-windows.ps1 -Targets auto',
    '   ```',
    '',
    '## Post-Install Notes',
    '- Sign in to `claude` (`/login`) and `codex login` if not yet authenticated on Windows.',
    `- Existing \`%USERPROFILE%\` skills/plugins are backed up automatically under \`%USERPROFILE%\\.local\\share\\${DATA_DIR_NAME}\\win-migration-backup-*\`.`,
    '- Verify anytime with `node harness\\bin\\harness.js doctor` and `node harness\\bin\\harness.js hud`.',
    '',
  ].join('\r\n');
  fs.writeFileSync(path.join(bundleDir, 'README-WINDOWS.md'), readme, 'utf8');
}

/**
 * Read-only export of Harness repo + dereferenced skills, plugins, memory, and safe prefs.
 * Never mutates source HOME configuration.
 * @param {{ repoRoot?: string, homeDir?: string, dataDir?: string, outDir?: string, zip?: boolean }} [options]
 * @returns {object} Export manifest summary
 */
function exportWindowsBundle(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const homeDir = path.resolve(options.homeDir || resolveHomeDir(process.env));
  const dataDir = path.resolve(
    options.dataDir || resolveDataDir({ ...process.env, HOME: homeDir, USERPROFILE: homeDir })
  );
  const outDir = path.resolve(options.outDir || path.join(repoRoot, 'dist', 'harness-windows-migration'));

  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  const warnings = [];
  const counts = {};

  // 1. Harness codebase
  counts.harnessFiles = copyDereferenced(repoRoot, path.join(outDir, 'harness'), {
    excludeNames: DEFAULT_EXCLUDES,
    warnings,
  });

  // 2. Skills (dereferenced symlinks -> real folders on Windows)
  counts.claudeSkillFiles = copyDereferenced(
    path.join(homeDir, '.claude', 'skills'),
    path.join(outDir, 'skills', 'claude'),
    { excludeNames: DEFAULT_EXCLUDES, warnings }
  );
  const agentsSkillsSrc = path.join(homeDir, '.agents', 'skills');
  counts.agentsSkillFiles = copyDereferenced(
    agentsSkillsSrc,
    path.join(outDir, 'skills', 'agents'),
    { excludeNames: DEFAULT_EXCLUDES, warnings }
  );
  const sharedAgentsRelExcludes = new Set(listVisibleSkillNames(agentsSkillsSrc));
  const codexExcludes = new Set([...DEFAULT_EXCLUDES, '.system']);
  counts.codexSkillFiles = copyDereferenced(
    path.join(homeDir, '.codex', 'skills'),
    path.join(outDir, 'skills', 'codex'),
    { excludeNames: codexExcludes, excludeRelPaths: sharedAgentsRelExcludes, warnings }
  );
  counts.skillVaultFiles = copyDereferenced(
    path.join(homeDir, '.agents', 'skill-vault'),
    path.join(outDir, 'skills', 'skill-vault'),
    { excludeNames: DEFAULT_EXCLUDES, warnings }
  );

  // 3. Antigravity plugins (skip retired migrated-settings/rules/global.md)
  counts.migratedPluginFiles = copyDereferenced(
    path.join(homeDir, '.gemini', 'config', 'plugins', 'migrated-settings'),
    path.join(outDir, 'plugins', 'migrated-settings'),
    {
      excludeNames: DEFAULT_EXCLUDES,
      excludeRelPaths: new Set(['rules/global.md', 'rules']),
      warnings,
    }
  );
  counts.skillCuratorFiles = copyDereferenced(
    path.join(homeDir, '.gemini', 'config', 'plugins', 'skill-curator'),
    path.join(outDir, 'plugins', 'skill-curator'),
    { excludeNames: DEFAULT_EXCLUDES, warnings }
  );

  // 4. Memory (instincts + vault only; exclude Mac runtime/sessions/backups)
  counts.instinctFiles = copyDereferenced(
    path.join(dataDir, 'instincts'),
    path.join(outDir, 'memory', 'instincts'),
    { excludeNames: DEFAULT_EXCLUDES, warnings }
  );
  counts.memoryVaultFiles = copyDereferenced(
    path.join(dataDir, 'vault'),
    path.join(outDir, 'memory', 'vault'),
    { excludeNames: DEFAULT_EXCLUDES, warnings }
  );

  // 5. Safe non-secret preferences + Windows launchers
  const prefs = exportSafePreferences(homeDir, path.join(outDir, 'preferences'));
  writeWindowsLaunchers(outDir);

  let zipPath = null;
  if (options.zip !== false) {
    zipPath = createZipArchive(outDir);
  }

  return {
    ok: true,
    bundleDir: outDir,
    zipPath,
    counts,
    preferences: prefs,
    warnings,
  };
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = { zip: true, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--no-zip') opts.zip = false;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--out' && argv[i + 1]) opts.outDir = argv[++i];
    else if (arg === '--home' && argv[i + 1]) opts.homeDir = argv[++i];
    else if (arg === '--repo' && argv[i + 1]) opts.repoRoot = argv[++i];
  }
  return opts;
}

if (require.main === module) {
  const opts = parseCliArgs();
  const result = exportWindowsBundle(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`Bundle created: ${result.bundleDir}\n`);
    if (result.zipPath) process.stdout.write(`Zip archive:    ${result.zipPath}\n`);
    process.stdout.write(`Files copied:   harness=${result.counts.harnessFiles}, claudeSkills=${result.counts.claudeSkillFiles}, agentsSkills=${result.counts.agentsSkillFiles}, codexSkills=${result.counts.codexSkillFiles}, skillVault=${result.counts.skillVaultFiles}, plugins=${result.counts.migratedPluginFiles + result.counts.skillCuratorFiles}, memory=${result.counts.instinctFiles + result.counts.memoryVaultFiles}\n`);
    if (result.warnings.length > 0) {
      process.stdout.write(`Warnings (${result.warnings.length}):\n`);
      for (const w of result.warnings) process.stdout.write(`  - ${w}\n`);
    }
  }
}

module.exports = {
  copyDereferenced,
  exportSafePreferences,
  exportWindowsBundle,
};
