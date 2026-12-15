'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  getHookProfile,
  isGuardEnabled,
  allowResult,
  blockResult,
  extractToolInput,
  extractEditTargets,
  resolveTargetPath,
  addUniquePath,
} = require('./utils');
const {
  SUPPORTED_EXTENSIONS,
  scanSilentFailures,
  scanDebugLeftovers,
} = require('./silent-failure-detector');

const READ_TOOLS = new Set(['Read', 'Grep', 'Glob']);
const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'ApplyPatch']);
const JS_FORMAT_EXTS = new Set(['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.json', '.css']);
const TS_EXTS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const SKIP_DIR_RE = /(^|\/)(\.claude\/plugins|\.gemini\/config\/plugins|node_modules)(\/|$)/;

function shouldSkipPath(filePath) {
  return SKIP_DIR_RE.test(String(filePath || '').replace(/\\/g, '/'));
}

function formatChildError(err) {
  const stderr = err && err.stderr ? String(err.stderr).trim() : '';
  const stdout = err && err.stdout ? String(err.stdout).trim() : '';
  const text = stderr || stdout || (err && err.message) || 'Syntax check failed';
  return text.split('\n').slice(0, 3).join(' ').slice(0, 220);
}

function runSyntaxCheck(resolvedPath, contentFallback, displayPath) {
  const ext = path.extname(resolvedPath).toLowerCase();
  const exists = fs.existsSync(resolvedPath);

  if (ext === '.json') {
    const raw = exists ? fs.readFileSync(resolvedPath, 'utf8') : contentFallback;
    if (!raw) return '';
    try {
      JSON.parse(raw);
      return '';
    } catch (err) {
      return `[H14] JSON syntax error in ${displayPath}: ${err.message}`;
    }
  }

  if ((ext === '.js' || ext === '.cjs' || ext === '.mjs') && exists) {
    try {
      execFileSync(process.execPath, ['--check', resolvedPath], {
        timeout: 450,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return '';
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT' || err.killed)) {
        return '';
      }
      return `[H14] JS syntax error in ${displayPath}: ${formatChildError(err)}`;
    }
  }

  if (ext === '.py' && exists) {
    const pyBin = process.platform === 'win32' ? 'python' : 'python3';
    try {
      execFileSync(pyBin, ['-m', 'py_compile', resolvedPath], {
        timeout: 450,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return '';
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT' || err.killed || err.signal)) {
        return '';
      }
      return `[H14] Python syntax error in ${displayPath}: ${formatChildError(err)}`;
    }
  }

  return '';
}

function computeSnippetLineOffset(resolvedPath, snippet) {
  if (!snippet || !fs.existsSync(resolvedPath)) return 0;
  try {
    const fileContent = fs.readFileSync(resolvedPath, 'utf8');
    const idx = fileContent.indexOf(snippet);
    if (idx === -1) return 0;
    return fileContent.slice(0, idx).split('\n').length - 1;
  } catch {
    /* expected: fallback to snippet-relative line numbering when file cannot be read */
    return 0;
  }
}

function scanPostSnippet(scanText, resolvedPath, displayPath, useOffset, warnings, ruleIds) {
  if (!scanText) return;
  const offset = useOffset ? computeSnippetLineOffset(resolvedPath, scanText) : 0;
  for (const f of scanSilentFailures(scanText, resolvedPath)) {
    warnings.push(`[H15/${f.ruleId}] ${displayPath}:${f.line + offset} (${f.severity}) ${f.message}`);
    if (!ruleIds.includes('H15')) ruleIds.push('H15');
  }
  for (const d of scanDebugLeftovers(scanText, resolvedPath)) {
    warnings.push(`[H15/${d.kind}] ${displayPath}:${d.line + offset} leftover ${d.kind} detected`);
    if (!ruleIds.includes('H15')) ruleIds.push('H15');
  }
}

/**
 * PostToolUse guards: H08 read tracking + H13 editedFiles accumulation + H14 syntax check + H15 immediate scan.
 */
function runPostToolGuards(event, options = {}) {
  const env = options.env || process.env;
  if (getHookProfile(env) === 'off') {
    return allowResult();
  }

  const state = options.state || {};
  if (event && event.toolError) {
    return allowResult();
  }

  const { cwd, toolName, filePath } = extractToolInput(event);

  if (READ_TOOLS.has(toolName)) {
    if (!filePath) return allowResult();
    const resolvedPath = resolveTargetPath(filePath, cwd);
    if (!Array.isArray(state.readFiles)) state.readFiles = [];
    addUniquePath(state.readFiles, resolvedPath);
    return allowResult();
  }

  if (!EDIT_TOOLS.has(toolName)) {
    return allowResult();
  }

  const targets = extractEditTargets(event);
  if (targets.length === 0) {
    return allowResult();
  }

  if (!Array.isArray(state.editedFiles)) state.editedFiles = [];
  const warnings = [];
  const ruleIds = [];
  const h14Enabled = isGuardEnabled('H14', 'post:quality-gate', { ...options, env });
  const h15Enabled = isGuardEnabled('H15', 'post:silent-failure', { ...options, env });

  for (const target of targets) {
    if (!target.filePath) continue;
    const resolvedPath = resolveTargetPath(target.filePath, cwd);
    addUniquePath(state.editedFiles, resolvedPath);
    const displayPath = (path.relative(cwd, resolvedPath) || resolvedPath).replace(/\\/g, '/');

    if (h14Enabled && target.action !== 'delete') {
      const syntaxWarning = runSyntaxCheck(resolvedPath, target.content, displayPath);
      if (syntaxWarning) {
        warnings.push(syntaxWarning);
        if (!ruleIds.includes('H14')) ruleIds.push('H14');
      }
    }

    if (h15Enabled && target.action !== 'delete') {
      if (Array.isArray(target.edits) && target.edits.length > 0) {
        for (const chunk of target.edits) {
          const chunkNew = (chunk && (chunk.newString ?? chunk.new_string ?? chunk.ReplacementContent)) || '';
          scanPostSnippet(String(chunkNew), resolvedPath, displayPath, true, warnings, ruleIds);
        }
      } else {
        const scanText = target.newString || target.content;
        scanPostSnippet(scanText, resolvedPath, displayPath, Boolean(target.newString), warnings, ruleIds);
      }
    }
  }

  const primaryRuleId = ruleIds.includes('H15') ? 'H15' : (ruleIds[0] || '');
  return allowResult('', warnings, primaryRuleId, ruleIds);
}

/**
 * Walk up directory tree from startDir to find a target relative subpath (e.g. `tsconfig.json` or `node_modules/.bin/tsc`).
 */
function findNearestUpward(startDir, relTarget) {
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, relTarget);
    if (fs.existsSync(candidate)) {
      return { dir, path: candidate };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function findLocalNodeBin(startDir, binName) {
  const file = process.platform === 'win32' ? `${binName}.cmd` : binName;
  return findNearestUpward(startDir, path.join('node_modules', '.bin', file));
}

function resolveWin32Command(cmd, childEnv) {
  const raw = String(cmd || '');
  if (process.platform !== 'win32' || !raw || /[\\/]/.test(raw) || /\.(exe|cmd|bat|com)$/i.test(raw)) {
    return raw;
  }
  const pathEntries = [];
  for (const [k, v] of Object.entries(childEnv || {})) {
    if (k.toLowerCase() === 'path' && v) {
      pathEntries.push(...String(v).split(path.delimiter).filter(Boolean));
    }
  }
  const exts = ['.exe', '.cmd', '.bat'];
  for (const dir of pathEntries) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${raw}${ext}`);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return raw;
}

function tryExecQuiet(cmd, args, cwd, timeoutMs, env = process.env) {
  try {
    const childEnv = env && (env.PATH || env.Path) ? env : { ...process.env, ...(env || {}) };
    const resolvedCmd = resolveWin32Command(cmd, childEnv);
    const useCmdShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(String(resolvedCmd));
    const stdout = execFileSync(resolvedCmd, args, {
      cwd,
      env: childEnv,
      timeout: timeoutMs,
      shell: useCmdShell,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, output: String(stdout || '').trim() };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ETIMEDOUT' || err.killed)) {
      return { ok: true, skipped: true, output: '' };
    }
    const output = [err && err.stdout, err && err.stderr].filter(Boolean).join('\n').trim() ||
      (err && err.message) ||
      'Command exited with non-zero status';
    return { ok: false, output };
  }
}

function isAutoFormatEnabled(env = process.env) {
  const raw = String((env && env.HARNESS_AUTO_FORMAT) || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'write';
}

function runProjectFormatter(filePath, env = process.env) {
  const ext = path.extname(filePath).toLowerCase();
  const dir = path.dirname(filePath);

  if (JS_FORMAT_EXTS.has(ext)) {
    const biome = findLocalNodeBin(dir, 'biome');
    if (biome) {
      tryExecQuiet(biome.path, ['format', '--write', filePath], biome.dir, 15000, env);
      return;
    }
    const prettier = findLocalNodeBin(dir, 'prettier');
    if (prettier) {
      tryExecQuiet(prettier.path, ['--write', filePath], prettier.dir, 15000, env);
    }
    return;
  }

  if (ext === '.go') {
    tryExecQuiet('gofmt', ['-w', filePath], dir, 15000, env);
    return;
  }

  if (ext === '.py') {
    const ruffRes = tryExecQuiet('ruff', ['format', filePath], dir, 15000, env);
    if (ruffRes.skipped) {
      tryExecQuiet('black', [filePath], dir, 15000, env);
    }
  }
}

function checkProjectFormatting(filePath, cwd, env = process.env) {
  const ext = path.extname(filePath).toLowerCase();
  const dir = path.dirname(filePath);
  const displayPath = (path.relative(cwd, filePath) || filePath).replace(/\\/g, '/');

  if (JS_FORMAT_EXTS.has(ext)) {
    const biome = findLocalNodeBin(dir, 'biome');
    if (biome) {
      const res = tryExecQuiet(biome.path, ['format', filePath], biome.dir, 15000, env);
      if (!res.ok) {
        return `[H13/format] ${displayPath} needs formatting (biome format). Run formatter or set HARNESS_AUTO_FORMAT=1.`;
      }
      return '';
    }
    const prettier = findLocalNodeBin(dir, 'prettier');
    if (prettier) {
      const res = tryExecQuiet(prettier.path, ['--check', filePath], prettier.dir, 15000, env);
      if (!res.ok) {
        return `[H13/format] ${displayPath} needs formatting (prettier --check). Run formatter or set HARNESS_AUTO_FORMAT=1.`;
      }
    }
    return '';
  }

  if (ext === '.go') {
    const res = tryExecQuiet('gofmt', ['-l', filePath], dir, 15000, env);
    if (!res.skipped && (!res.ok || res.output.length > 0)) {
      return `[H13/format] ${displayPath} needs formatting (gofmt -l). Run gofmt or set HARNESS_AUTO_FORMAT=1.`;
    }
    return '';
  }

  if (ext === '.py') {
    const ruffRes = tryExecQuiet('ruff', ['format', '--check', filePath], dir, 15000, env);
    if (!ruffRes.skipped) {
      if (!ruffRes.ok) {
        return `[H13/format] ${displayPath} needs formatting (ruff format --check). Run ruff format or set HARNESS_AUTO_FORMAT=1.`;
      }
      return '';
    }
    const blackRes = tryExecQuiet('black', ['--check', filePath], dir, 15000, env);
    if (!blackRes.skipped && !blackRes.ok) {
      return `[H13/format] ${displayPath} needs formatting (black --check). Run black or set HARNESS_AUTO_FORMAT=1.`;
    }
  }

  return '';
}

function runTypecheckBatch(tsFiles, cwd, blockingIssues, env = process.env) {
  const tsconfigDirs = new Set();
  for (const file of tsFiles) {
    const found = findNearestUpward(path.dirname(file), 'tsconfig.json');
    if (found) tsconfigDirs.add(found.dir);
  }

  for (const tsconfigDir of tsconfigDirs) {
    const tsc = findLocalNodeBin(tsconfigDir, 'tsc');
    if (!tsc) continue;

    const res = tryExecQuiet(tsc.path, ['--noEmit', '--pretty', 'false'], tsconfigDir, 45000, env);
    if (!res.ok && res.output) {
      const relDir = (path.relative(cwd, tsconfigDir) || '.').replace(/\\/g, '/');
      const errLines = res.output
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 15);
      for (const line of errLines) {
        blockingIssues.push(`[H13/tsc (${relDir})] ${line}`);
      }
    }
  }
}

/**
 * Stop guards: H13 project-local format & tsc --noEmit + H15 batch silent failure scan with loop protection.
 */
function runStopGuards(event = {}, options = {}) {
  const env = options.env || process.env;
  if (getHookProfile(env) === 'off') {
    return allowResult();
  }

  const state = options.state || {};
  const terminationReason = event && event.rawPayload && event.rawPayload.terminationReason;
  if (terminationReason && terminationReason !== 'NO_TOOL_CALL') {
    return allowResult();
  }

  const rawEdited = Array.isArray(state.editedFiles) ? [...state.editedFiles] : [];
  const cwd = (event && event.cwd) ? path.resolve(String(event.cwd)) : process.cwd();
  const seen = new Set();
  const editedFiles = [];

  for (const f of rawEdited) {
    if (!f) continue;
    const resolved = path.resolve(String(f));
    const dedupKey = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seen.has(dedupKey) || shouldSkipPath(resolved)) continue;
    seen.add(dedupKey);
    try {
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        editedFiles.push(resolved);
      }
    } catch {
      /* expected: ignore stat failure on transient files */
    }
  }

  if (editedFiles.length === 0) {
    state.editedFiles = [];
    return allowResult();
  }

  const blockingIssues = [];
  const warnings = [];
  const blockRuleIds = [];
  const warnRuleIds = [];

  if (isGuardEnabled('H13', 'stop:format-typecheck', { ...options, env })) {
    if (isAutoFormatEnabled(env)) {
      for (const file of editedFiles) {
        runProjectFormatter(file, env);
      }
    } else {
      for (const file of editedFiles) {
        const formatWarning = checkProjectFormatting(file, cwd, env);
        if (formatWarning) {
          warnings.push(formatWarning);
          if (!warnRuleIds.includes('H13')) warnRuleIds.push('H13');
        }
      }
    }
    const tsFiles = editedFiles.filter((f) => TS_EXTS.has(path.extname(f).toLowerCase()));
    if (tsFiles.length > 0) {
      const prevLen = blockingIssues.length;
      runTypecheckBatch(tsFiles, cwd, blockingIssues, env);
      if (blockingIssues.length > prevLen && !blockRuleIds.includes('H13')) {
        blockRuleIds.push('H13');
      }
    }
  }

  if (isGuardEnabled('H15', 'stop:silent-failure', { ...options, env })) {
    for (const file of editedFiles) {
      const ext = path.extname(file).toLowerCase();
      if (!SUPPORTED_EXTENSIONS.has(ext)) continue;

      const displayPath = (path.relative(cwd, file) || file).replace(/\\/g, '/');
      let content = '';
      try {
        content = fs.readFileSync(file, 'utf8');
      } catch (err) {
        warnings.push(`[H15 Warning] Could not read ${displayPath} for stop scan: ${err && err.message ? err.message : 'read error'}`);
        if (!warnRuleIds.includes('H15')) warnRuleIds.push('H15');
        continue;
      }
      for (const f of scanSilentFailures(content, file)) {
        const entry = `${displayPath}:${f.line} [${f.ruleId}] ${f.message}`;
        if (f.severity === 'high') {
          blockingIssues.push(entry);
          if (!blockRuleIds.includes('H15')) blockRuleIds.push('H15');
        } else {
          warnings.push(`[H15 Warning] ${entry}`);
          if (!warnRuleIds.includes('H15')) warnRuleIds.push('H15');
        }
      }

      for (const d of scanDebugLeftovers(content, file)) {
        warnings.push(`[H15 Warning] ${displayPath}:${d.line} [${d.kind}] leftover ${d.kind} detected`);
        if (!warnRuleIds.includes('H15')) warnRuleIds.push('H15');
      }
    }
  }

  const stopIteration = Number(event && event.stopIteration) || 1;
  if (blockingIssues.length > 0) {
    if (!(stopIteration > 1)) {
      const reason =
        '[H13/H15 Stop Guard] Blocking issues detected in edited files:\n' +
        blockingIssues.map((issue) => `- ${issue}`).join('\n');
      return blockResult(reason, warnings, '', blockRuleIds[0] || 'H15', blockRuleIds);
    }
    state.editedFiles = [];
    const downgraded = blockingIssues.map((issue) => `[Stop Warning] ${issue}`);
    const allRuleIds = Array.from(new Set([...blockRuleIds, ...warnRuleIds]));
    return allowResult('', [...downgraded, ...warnings], allRuleIds[0] || '', allRuleIds);
  }

  state.editedFiles = [];
  return allowResult('', warnings, warnRuleIds[0] || '', warnRuleIds);
}

module.exports = {
  runPostToolGuards,
  runStopGuards,
};
