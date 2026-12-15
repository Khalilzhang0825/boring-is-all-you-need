'use strict';

const os = require('node:os');
const path = require('node:path');
const {
  isGuardEnabled,
  allowResult,
  extractToolInput,
  extractEditTargets,
  resolveTargetPath,
  tryRealpath,
} = require('./utils');

const DOC_EXTENSIONS = new Set(['.md', '.txt']);

const ALLOWED_BASENAME_PREFIXES = [
  /^readme/i,
  /^changelog/i,
  /^license/i,
  /^contributing/i,
];

const ALLOWED_EXACT_BASENAMES = new Set([
  'CLAUDE.md',
  'AGENTS.md',
  'GEMINI.md',
  'SKILL.md',
  'HARNESS-CATALOG.md',
]);

const ALLOWED_REL_DIR_RE = /(^|\/)(docs|skills|templates|\.agents|\.claude|\.gemini|\.codex)(\/|$)/i;
const ALLOWED_ABS_DIR_RE = /(^|\/)(\.agents|\.claude|\.gemini|\.codex|\.gemini\/antigravity\/brain)(\/|$)/i;

function isUnderDir(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false;
  const rel = path.relative(path.resolve(parentDir), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isAllowedDocTarget(resolvedPath, cwd) {
  const baseName = path.basename(resolvedPath);
  if (ALLOWED_EXACT_BASENAMES.has(baseName)) return true;
  if (ALLOWED_BASENAME_PREFIXES.some((re) => re.test(baseName))) return true;

  const relNorm = path.relative(cwd, resolvedPath).replace(/\\/g, '/');
  const absNorm = resolvedPath.replace(/\\/g, '/');

  if (!relNorm.startsWith('..') && ALLOWED_REL_DIR_RE.test(relNorm)) {
    return true;
  }
  if (ALLOWED_ABS_DIR_RE.test(absNorm)) {
    return true;
  }

  const tmpDir = os.tmpdir();
  const realTmp = tryRealpath(tmpDir);
  const realTarget = tryRealpath(resolvedPath);
  const inTmp = isUnderDir(resolvedPath, tmpDir) || isUnderDir(realTarget, realTmp);
  const inCwd = isUnderDir(resolvedPath, cwd) || isUnderDir(realTarget, tryRealpath(cwd));
  if (inTmp && !inCwd) {
    return true;
  }

  return false;
}

function isDocWarningOptIn(env = process.env) {
  const raw = String((env && env.HARNESS_DOC_WARNING) || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

/**
 * H12 Doc Warning: warn when creating ad-hoc .md/.txt files outside standard docs locations.
 * Strict-only by default; can be explicitly enabled via HARNESS_DOC_WARNING=1.
 */
function checkDocWarning(event, options = {}) {
  const env = options.env || process.env;
  const guardOpts = isDocWarningOptIn(env)
    ? { ...options, env, profiles: ['minimal', 'standard', 'strict'] }
    : { ...options, env };
  if (!isGuardEnabled('H12', 'pre:doc-warning', guardOpts)) {
    return allowResult();
  }

  const { cwd, toolName } = extractToolInput(event);
  const isPatchAdd = toolName === 'apply_patch' || toolName === 'ApplyPatch';
  if (toolName !== 'Write' && !isPatchAdd) {
    return allowResult();
  }

  const targets = extractEditTargets(event);
  const warnings = [];
  for (const target of targets) {
    if (!target.filePath) continue;
    if (isPatchAdd && target.action !== 'add') continue;
    const resolvedPath = resolveTargetPath(target.filePath, cwd);
    const ext = path.extname(resolvedPath).toLowerCase();
    if (!DOC_EXTENSIONS.has(ext)) continue;
    if (isAllowedDocTarget(resolvedPath, cwd)) continue;
    const display = (path.relative(cwd, resolvedPath) || resolvedPath).replace(/\\/g, '/');
    warnings.push(
      `[H12 Doc Warning] Creating ad-hoc doc "${display}" outside docs/. ` +
      'Prefer placing project docs under docs/ or keep temporary notes in os.tmpdir() unless truly needed.'
    );
  }

  if (warnings.length === 0) {
    return allowResult();
  }
  return allowResult('', warnings, 'H12');
}

module.exports = {
  isAllowedDocTarget,
  checkDocWarning,
};
