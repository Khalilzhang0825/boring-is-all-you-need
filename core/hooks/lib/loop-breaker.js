'use strict';

const path = require('node:path');
const { redactPotentialSecrets } = require('../../memory/secrets');
const { classifyErrorCategory } = require('../../memory/instincts');
const { normalizePathKey } = require('../guards/utils');
const {
  MAX_LOOP_BREAKER_FILES,
  isUnsafeObjectKey,
  normalizeLoopBreakerState,
  resetLoopBreakerState,
  hasToolLoop,
} = require('./state');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'ApplyPatch']);

const VERIFICATION_CMD_RE =
  /(?:^|[;&|]\s*)(?:(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|lint|typecheck|check|build|verify))|node\s+--test|npx\s+(?:vitest|jest|mocha|tsc|eslint|biome)|vitest|jest|mocha|pytest|python3?\s+-m\s+(?:pytest|unittest|py_compile)|go\s+(?:test|vet|build)|cargo\s+(?:test|check|clippy)|tsc\b|eslint\b|biome\s+check|ruff\s+check|make\s+(?:test|check))\b/i;

function isVerificationCommand(command) {
  return VERIFICATION_CMD_RE.test(String(command || '').trim());
}

function getPathImpl(platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function extractEventFilePath(event, platform = process.platform) {
  const ti = event && event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : {};
  const raw = ti.filePath || ti.file_path || ti.path || (Array.isArray(ti.filePaths) ? ti.filePaths[0] : '');
  if (typeof raw !== 'string' || !raw.trim()) {
    return '';
  }
  const pathImpl = getPathImpl(platform);
  const resolved = pathImpl.resolve((event && event.cwd) || process.cwd(), raw.trim());
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function extractEventCommand(event) {
  const ti = event && event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : {};
  const raw = ti.command || ti.cmd || '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function findH14SyntaxWarning(guardResult) {
  if (!guardResult || !Array.isArray(guardResult.warnings)) {
    return '';
  }
  const hit = guardResult.warnings.find((w) => typeof w === 'string' && /\[H14(?:\b|\/|\])/i.test(w));
  return hit ? hit.trim() : '';
}

function buildLoopTargetKey(event, platform = process.platform) {
  const toolName = String((event && event.toolName) || '').trim().toLowerCase();
  if (!toolName) {
    return '';
  }
  const cmd = extractEventCommand(event);
  if (cmd) {
    const normalizedCmd = redactPotentialSecrets(cmd).replace(/\s+/g, ' ').trim().slice(0, 160);
    return normalizedCmd ? `${toolName}:${normalizedCmd}` : '';
  }
  const filePath = extractEventFilePath(event, platform);
  if (filePath) {
    return `${toolName}:${filePath}`.slice(0, 200);
  }
  return '';
}

function formatDisplayFile(targetFile, cwd, platform = process.platform) {
  if (!targetFile) {
    return 'file';
  }
  const pathImpl = getPathImpl(platform);
  const baseDir = normalizePathKey(cwd || process.cwd(), platform);
  const normTarget = normalizePathKey(targetFile, platform);
  const rel = pathImpl.relative(baseDir, normTarget).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !pathImpl.isAbsolute(rel)) {
    return rel;
  }
  return pathImpl.basename(normTarget);
}

function formatTargetLabel(targetKey, cwd, platform = process.platform) {
  const colonIdx = String(targetKey || '').indexOf(':');
  if (colonIdx <= 0) {
    return String(targetKey || '');
  }
  const prefix = targetKey.slice(0, colonIdx);
  const rawTarget = targetKey.slice(colonIdx + 1);
  if (prefix === 'bash') {
    return rawTarget.slice(0, 60);
  }
  return `${prefix}:${formatDisplayFile(rawTarget, cwd, platform)}`;
}

function incrementFileFailureCount(lb, targetFile, platform = process.platform) {
  if (!lb || isUnsafeObjectKey(targetFile)) {
    return 0;
  }
  const normalizedFile = normalizePathKey(targetFile, platform);
  if (isUnsafeObjectKey(normalizedFile)) {
    return 0;
  }
  const map = lb.fileFailureCounts && typeof lb.fileFailureCounts === 'object' ? lb.fileFailureCounts : {};
  const existing = Object.prototype.hasOwnProperty.call(map, normalizedFile) ? map[normalizedFile] : 0;
  const prev = Number.isFinite(existing) && existing > 0 ? Math.floor(existing) : 0;
  const next = prev + 1;
  // Re-insert so insertion order tracks recency when trimming to MAX_LOOP_BREAKER_FILES.
  delete map[normalizedFile];
  map[normalizedFile] = next;
  const keys = Object.keys(map);
  while (keys.length > MAX_LOOP_BREAKER_FILES) {
    const oldest = keys.shift();
    delete map[oldest];
  }
  lb.fileFailureCounts = map;
  return next;
}

function buildLoopWarningMessage(reason) {
  return [
    `[Loop Warning] ${reason}. Reset from first principles:`,
    '1. Stop patching symptoms and list only verified facts (read/run outputs) vs. unchecked assumptions. 2. Ask Why down to the directly changeable root cause.',
    '3. Run one minimal diagnostic check to falsify the riskiest assumption before editing again.',
  ].join('\n');
}

function buildExactRepeatWarning(event, sig) {
  return buildLoopWarningMessage(
    `Exact repeat detected: tool "${(event && event.toolName) || 'unknown'}" ran 5 consecutive times with identical input (${sig})`
  );
}

function isPassingVerification(event, guardResult, isQualifyingFailure) {
  if (isQualifyingFailure || !event || event.toolName !== 'Bash') {
    return false;
  }
  if (guardResult && guardResult.decision === 'block') {
    return false;
  }
  const cmd = extractEventCommand(event);
  if (!cmd || !isVerificationCommand(cmd)) {
    return false;
  }
  if (event.exitCode !== undefined && event.exitCode !== 0) {
    return false;
  }
  return true;
}

function isFailureEvent(event, h14Warning) {
  const hasToolError = typeof event.toolError === 'string'
    ? event.toolError.trim().length > 0
    : Boolean(event.toolError);
  const hasNonZeroExit = typeof event.exitCode === 'number'
    && Number.isFinite(event.exitCode)
    && event.exitCode !== 0;
  return hasToolError || hasNonZeroExit || Boolean(h14Warning);
}

function updateFailureStreak(lb, event, h14Warning, platform) {
  const errorText = typeof event.toolError === 'string'
    ? event.toolError
    : (event.toolError ? String(event.toolError) : '');
  const rawErrorText = [errorText, h14Warning].filter(Boolean).join(' ');
  const errorCategory = classifyErrorCategory(rawErrorText) || (h14Warning ? 'compile-error' : '');
  const targetKey = buildLoopTargetKey(event, platform);

  const matchesCategory = Boolean(errorCategory) && errorCategory === lb.lastErrorCategory;
  const matchesTarget = Boolean(targetKey) && targetKey === lb.lastTargetKey;
  lb.sameCategoryStreak = (matchesCategory || matchesTarget)
    ? (lb.sameCategoryStreak || 0) + 1
    : 1;
  lb.lastErrorCategory = errorCategory;
  lb.lastTargetKey = targetKey;
  return { errorCategory, targetKey };
}

function updateFileFailureTracker(lb, isEditTool, targetFile, platform) {
  if (isEditTool && targetFile) {
    lb.activeEditFile = targetFile;
    lb.pendingEditFailureForFile = false;
    return { file: targetFile, count: incrementFileFailureCount(lb, targetFile, platform) };
  }
  if (lb.activeEditFile && lb.pendingEditFailureForFile) {
    const file = normalizePathKey(lb.activeEditFile, platform);
    lb.activeEditFile = file;
    lb.pendingEditFailureForFile = false;
    return { file, count: incrementFileFailureCount(lb, file, platform) };
  }
  return { file: '', count: 0 };
}

function formatFailureWarning({ lb, event, fileTracker, errorCategory, targetKey, platform }) {
  if (fileTracker.file && fileTracker.count >= 3) {
    const displayFile = formatDisplayFile(fileTracker.file, event.cwd, platform);
    return buildLoopWarningMessage(
      `Same-file edit-failure thrash detected on "${displayFile}" (${fileTracker.count} edit-failure cycles without passing verification)`
    );
  }
  const detailParts = [];
  if (errorCategory) detailParts.push(errorCategory);
  if (targetKey) detailParts.push(formatTargetLabel(targetKey, event.cwd, platform));
  const detailSuffix = detailParts.length > 0 ? ` (${detailParts.join(' · ')})` : '';
  return buildLoopWarningMessage(
    `Consecutive failure streak detected: ${lb.sameCategoryStreak} failures in a row${detailSuffix}`
  );
}

/**
 * Evaluate H03 Stuck-Circuit Breaker (non-blocking, bounded per-session state, cooldown isolated from context watermarks).
 * Returns at most one unified 3-line `[Loop Warning]` string per PostToolUse, or '' when silent.
 */
function evaluateStuckCircuitBreaker(event, state, guardResult, sig, options = {}) {
  const platform = options.platform || process.platform;
  const lb = normalizeLoopBreakerState(state.loopBreaker);
  state.loopBreaker = lb;

  const h14Warning = findH14SyntaxWarning(guardResult);
  const isQualifyingFailure = isFailureEvent(event, h14Warning);
  const exactRepeatMatched = hasToolLoop(state);

  if (isPassingVerification(event, guardResult, isQualifyingFailure)) {
    resetLoopBreakerState(state);
    return exactRepeatMatched ? buildExactRepeatWarning(event, sig) : '';
  }

  const isEditTool = EDIT_TOOLS.has(event.toolName);
  const targetFile = extractEventFilePath(event, platform);

  if (!isQualifyingFailure) {
    if (isEditTool && targetFile && !(guardResult && guardResult.decision === 'block')) {
      lb.activeEditFile = targetFile;
      lb.pendingEditFailureForFile = true;
    }
    return exactRepeatMatched ? buildExactRepeatWarning(event, sig) : '';
  }

  const { errorCategory, targetKey } = updateFailureStreak(lb, event, h14Warning, platform);
  const fileTracker = updateFileFailureTracker(lb, isEditTool, targetFile, platform);
  const failureTriggerMatched = (Boolean(fileTracker.file) && fileTracker.count >= 3) || lb.sameCategoryStreak >= 3;

  if (failureTriggerMatched) {
    if (lb.cooldownRemaining > 0) {
      lb.cooldownRemaining -= 1;
      return '';
    }
    lb.cooldownRemaining = 1;
    return formatFailureWarning({ lb, event, fileTracker, errorCategory, targetKey, platform });
  }

  if (lb.cooldownRemaining > 0) {
    lb.cooldownRemaining -= 1;
  }
  return exactRepeatMatched ? buildExactRepeatWarning(event, sig) : '';
}

module.exports = {
  EDIT_TOOLS,
  isVerificationCommand,
  extractEventFilePath,
  buildLoopTargetKey,
  incrementFileFailureCount,
  buildLoopWarningMessage,
  evaluateStuckCircuitBreaker,
};
