'use strict';

const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  getHookProfile,
  isGuardEnabled,
  allowResult,
  blockResult,
  extractToolInput,
  resolveTargetPath,
  stripShellLiterals,
  expandCommandSegments,
  parseGitSegment,
} = require('./utils');
const {
  SUPPORTED_EXTENSIONS,
  JS_TS_EXTENSIONS,
  scanSilentFailures,
  scanDebugLeftovers,
} = require('./silent-failure-detector');
const { findPotentialSecrets } = require('../../memory');

const ALLOWED_ENV_EXAMPLES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
]);

function isBlockedEnvFile(filePath) {
  const base = path.basename(filePath);
  if (base === '.env') return true;
  if (base.startsWith('.env.') && !ALLOWED_ENV_EXAMPLES.has(base)) return true;
  return false;
}

function execGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 5000,
    maxBuffer: 5 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function unquoteDiffPath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return trimmed;
}

/**
 * Parse `git diff --cached -U0` into Map<filePath, Array<{ line: number, text: string }>>.
 */
function parseStagedAddedLines(diffText) {
  const byFile = new Map();
  let currentFile = '';
  let nextLine = 0;

  for (const rawLine of String(diffText || '').split('\n')) {
    if (rawLine.startsWith('+++ ')) {
      const target = unquoteDiffPath(rawLine.slice(4));
      if (target === '/dev/null') {
        currentFile = '';
      } else {
        currentFile = target.startsWith('b/') ? target.slice(2) : target;
        if (!byFile.has(currentFile)) byFile.set(currentFile, []);
      }
      continue;
    }

    if (rawLine.startsWith('@@ ')) {
      const m = rawLine.match(/@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) nextLine = Number(m[1]);
      continue;
    }

    if (!currentFile) continue;

    if (rawLine.startsWith('+') && !rawLine.startsWith('+++')) {
      byFile.get(currentFile).push({ line: nextLine, text: rawLine.slice(1) });
      nextLine += 1;
    }
  }

  return byFile;
}

function readStagedBlob(cwd, filePath) {
  try {
    return execGit(cwd, ['show', `:${filePath}`]);
  } catch {
    /* expected: fallback to diff hunk lines if staged blob lookup fails */
    return null;
  }
}

function inspectStagedFileCode(cwd, filePath, addedEntries, profile, blocks, warnings) {
  const ext = path.extname(filePath).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) return;

  const addedLineSet = new Set(addedEntries.map((e) => e.line));
  const stagedContent = readStagedBlob(cwd, filePath);
  const scanTarget = stagedContent !== null
    ? stagedContent
    : addedEntries.map((e) => e.text).join('\n');

  const sfFindings = scanSilentFailures(scanTarget, filePath);
  for (const f of sfFindings) {
    if (stagedContent !== null && !addedLineSet.has(f.line)) continue;
    const msg = `[H11/${f.ruleId}] ${filePath}:${f.line} (${f.severity}) ${f.message}`;
    if (f.severity === 'high' || profile === 'strict') {
      blocks.push(msg);
    } else {
      warnings.push(msg);
    }
  }

  if (JS_TS_EXTENSIONS.has(ext)) {
    const debugFindings = scanDebugLeftovers(scanTarget, filePath);
    for (const d of debugFindings) {
      if (stagedContent !== null && !addedLineSet.has(d.line)) continue;
      if (d.kind === 'debugger') {
        blocks.push(`[H11] ${filePath}:${d.line} contains \`debugger;\` statement`);
      } else if (d.kind === 'console.log') {
        const msg = `[H11] ${filePath}:${d.line} contains \`console.log(\``;
        if (profile === 'strict') {
          blocks.push(msg);
        } else {
          warnings.push(msg);
        }
      }
    }
  }
}

/**
 * Run staged commit quality checks directly against a git repository working directory.
 * Returns { ok: boolean, blockedReason: string, warnings: string[], ruleId: string }.
 */
function runGitPreCommitCheck({ cwd = process.cwd(), env = process.env, isHookEnabled } = {}) {
  if (!isGuardEnabled('H11', 'pre:commit-quality', { env, isHookEnabled })) {
    return { ok: true, blockedReason: '', warnings: [], ruleId: '' };
  }

  const profile = getHookProfile(env);
  let stagedNamesRaw = '';
  try {
    stagedNamesRaw = execGit(cwd, ['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']);
  } catch {
    /* expected: outside a git repository or git unavailable */
    return { ok: true, blockedReason: '', warnings: [], ruleId: '' };
  }

  const stagedFiles = stagedNamesRaw.split('\0').filter(Boolean);
  if (stagedFiles.length === 0) {
    return { ok: true, blockedReason: '', warnings: [], ruleId: '' };
  }

  const blocks = [];
  const warnings = [];

  for (const filePath of stagedFiles) {
    if (isBlockedEnvFile(filePath)) {
      blocks.push(`[H11] Refusing to commit staged env file "${filePath}". Unstage it or use .env.example.`);
    }
  }

  let diffText = '';
  try {
    diffText = execGit(cwd, ['diff', '--cached', '-U0']);
  } catch (err) {
    warnings.push(`[H11] Failed to inspect staged diff in ${cwd}: ${err && err.message ? err.message : 'git diff error'}`);
    diffText = '';
  }

  const addedByFile = parseStagedAddedLines(diffText);
  for (const [filePath, addedEntries] of addedByFile.entries()) {
    for (const entry of addedEntries) {
      for (const secret of findPotentialSecrets(entry.text)) {
        blocks.push(`[H11] Potential hardcoded secret (${secret.kind}) in ${filePath}:${entry.line}`);
      }
    }
    inspectStagedFileCode(cwd, filePath, addedEntries, profile, blocks, warnings);
  }

  if (blocks.length > 0) {
    return {
      ok: false,
      blockedReason: blocks.join('\n'),
      warnings,
      ruleId: 'H11',
    };
  }

  return {
    ok: true,
    blockedReason: '',
    warnings,
    ruleId: warnings.length > 0 ? 'H11' : '',
  };
}

/**
 * H11 PreToolUse wrapper: runs runGitPreCommitCheck when Bash executes `git commit`.
 */
function checkCommitQuality(event, options = {}) {
  const env = options.env || process.env;
  if (!isGuardEnabled('H11', 'pre:commit-quality', { ...options, env })) {
    return allowResult();
  }

  const { cwd, toolName, command } = extractToolInput(event);
  if (toolName !== 'Bash' || !command) {
    return allowResult();
  }

  const rawSegments = expandCommandSegments(command);
  const commitCwds = [];

  for (const rawSeg of rawSegments) {
    const git = parseGitSegment(stripShellLiterals(rawSeg));
    if (!git || git.subcommand !== 'commit') continue;
    if (git.args.includes('--dry-run') || git.args.includes('--help') || git.args.includes('-h')) {
      continue;
    }
    let targetCwd = cwd;
    if (Array.isArray(git.gitDirOverrides) && git.gitDirOverrides.length > 0) {
      for (const dirOverride of git.gitDirOverrides) {
        if (dirOverride) {
          targetCwd = resolveTargetPath(dirOverride, targetCwd);
        }
      }
    } else if (git.gitDirOverride) {
      targetCwd = resolveTargetPath(git.gitDirOverride, cwd);
    }
    commitCwds.push(targetCwd);
  }

  if (commitCwds.length === 0) {
    return allowResult();
  }

  const allWarnings = [];
  for (const targetCwd of commitCwds) {
    const check = runGitPreCommitCheck({ cwd: targetCwd, env, isHookEnabled: options.isHookEnabled });
    if (check.warnings.length > 0) allWarnings.push(...check.warnings);
    if (!check.ok) {
      return blockResult(check.blockedReason, allWarnings, '', 'H11');
    }
  }

  return allowResult('', allWarnings, allWarnings.length > 0 ? 'H11' : '');
}

module.exports = {
  isBlockedEnvFile,
  parseStagedAddedLines,
  runGitPreCommitCheck,
  checkCommitQuality,
};
