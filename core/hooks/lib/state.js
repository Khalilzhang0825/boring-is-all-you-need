'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { redactAndTruncate } = require('../../memory/secrets');

const MAX_RECENT_TOOLS = 5;
const MAX_PENDING_CONTEXT = 20;
const MAX_LOOP_BREAKER_FILES = 20;
const DEFAULT_SWEEP_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STALE_TMP_AGE_MS = 24 * 60 * 60 * 1000;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isUnsafeObjectKey(key) {
  return typeof key !== 'string' || !key || UNSAFE_OBJECT_KEYS.has(key);
}

/**
 * Sanitize sessionId for safe single-segment filename usage.
 */
function sanitizeSessionId(sessionId) {
  const raw = String(sessionId || 'default').trim();
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  return cleaned || 'default';
}

/**
 * Resolve the runtime directory under <resolveDataDir(env)>/runtime.
 */
function resolveRuntimeDir(options = {}) {
  const env = options.env || process.env;
  let baseDir = options.dataDir;
  if (!baseDir) {
    const resolver = options.resolveDataDir || require('../../memory').resolveDataDir;
    baseDir = resolver(env);
  }
  return path.join(baseDir, 'runtime');
}

function getStateFilePath(sessionId, options = {}) {
  return path.join(resolveRuntimeDir(options), `${sanitizeSessionId(sessionId)}.json`);
}

function createDefaultLoopBreakerState() {
  return {
    lastErrorCategory: '',
    lastTargetKey: '',
    sameCategoryStreak: 0,
    activeEditFile: '',
    fileFailureCounts: {},
    pendingEditFailureForFile: false,
    cooldownRemaining: 0,
  };
}

function createDefaultState(sessionId = 'default') {
  return {
    sessionId: String(sessionId || 'default'),
    toolCallCount: 0,
    lastCompactBucket: 0,
    readFiles: [],
    editedFiles: [],
    sessionEditedFiles: [],
    gatedFiles: [],
    recentTools: [],
    pendingContext: [],
    lastWarnKey: null,
    callsSinceWarn: 0,
    preCompactTriggeredAtBucket: 0,
    lastScopeWarnLength: 0,
    lastContextTokens: 0,
    lastSeenCompactionCount: 0,
    lastRoutedPromptSig: '',
    lastToolAttempt: null,
    recalledMemoryKeys: [],
    loopBreaker: createDefaultLoopBreakerState(),
    updatedAt: new Date().toISOString(),
    endedAt: null,
  };
}

function filterStringArray(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((item) => typeof item === 'string' && item.length > 0);
}

function normalizeRecentTools(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item) => item && typeof item.tool === 'string' && typeof item.sig === 'string')
    .slice(-MAX_RECENT_TOOLS)
    .map((item) => ({ tool: item.tool, sig: item.sig }));
}

function normalizeLastToolAttempt(raw) {
  if (!raw || typeof raw !== 'object' || typeof raw.attemptId !== 'string' || !raw.attemptId) {
    return null;
  }
  return {
    attemptId: raw.attemptId.slice(0, 64),
    toolName: typeof raw.toolName === 'string' ? raw.toolName.slice(0, 64) : '',
    filePath: typeof raw.filePath === 'string' ? raw.filePath.slice(0, 300) : '',
    command: typeof raw.command === 'string' ? redactAndTruncate(raw.command, 200) : '',
    startedAt: typeof raw.startedAt === 'string' ? raw.startedAt : '',
  };
}

function normalizeLoopBreakerState(raw) {
  const base = createDefaultLoopBreakerState();
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  const fileFailureCounts = {};
  if (raw.fileFailureCounts && typeof raw.fileFailureCounts === 'object' && !Array.isArray(raw.fileFailureCounts)) {
    const validEntries = [];
    for (const [key, value] of Object.entries(raw.fileFailureCounts)) {
      const cleanedKey = typeof key === 'string' ? key.trim().slice(0, 300) : '';
      if (
        !isUnsafeObjectKey(cleanedKey)
        && Number.isFinite(value)
        && value > 0
      ) {
        validEntries.push([cleanedKey, Math.floor(value)]);
      }
    }
    for (const [cleanedKey, count] of validEntries.slice(-MAX_LOOP_BREAKER_FILES)) {
      fileFailureCounts[cleanedKey] = count;
    }
  }
  return {
    lastErrorCategory: typeof raw.lastErrorCategory === 'string' ? raw.lastErrorCategory.trim().slice(0, 64) : '',
    lastTargetKey: typeof raw.lastTargetKey === 'string' ? raw.lastTargetKey.trim().slice(0, 200) : '',
    sameCategoryStreak: Number.isFinite(raw.sameCategoryStreak) && raw.sameCategoryStreak >= 0
      ? Math.floor(raw.sameCategoryStreak)
      : 0,
    activeEditFile: typeof raw.activeEditFile === 'string' ? raw.activeEditFile.trim().slice(0, 300) : '',
    fileFailureCounts,
    pendingEditFailureForFile: Boolean(raw.pendingEditFailureForFile),
    cooldownRemaining: Number.isFinite(raw.cooldownRemaining) && raw.cooldownRemaining >= 0
      ? Math.floor(raw.cooldownRemaining)
      : 0,
  };
}

function resetLoopBreakerState(state) {
  if (!state || typeof state !== 'object') {
    return createDefaultLoopBreakerState();
  }
  state.loopBreaker = createDefaultLoopBreakerState();
  return state.loopBreaker;
}

function normalizeState(raw, sessionId = 'default') {
  const base = createDefaultState(sessionId);
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  return {
    sessionId: typeof raw.sessionId === 'string' && raw.sessionId ? raw.sessionId : base.sessionId,
    toolCallCount: Number.isFinite(raw.toolCallCount) && raw.toolCallCount >= 0 ? raw.toolCallCount : 0,
    lastCompactBucket: Number.isFinite(raw.lastCompactBucket) && raw.lastCompactBucket >= 0 ? raw.lastCompactBucket : 0,
    readFiles: filterStringArray(raw.readFiles),
    editedFiles: filterStringArray(raw.editedFiles),
    sessionEditedFiles: filterStringArray(raw.sessionEditedFiles),
    gatedFiles: filterStringArray(raw.gatedFiles),
    recentTools: normalizeRecentTools(raw.recentTools),
    pendingContext: filterStringArray(raw.pendingContext).slice(-MAX_PENDING_CONTEXT),
    lastWarnKey: typeof raw.lastWarnKey === 'string' ? raw.lastWarnKey : null,
    callsSinceWarn: Number.isFinite(raw.callsSinceWarn) && raw.callsSinceWarn >= 0 ? raw.callsSinceWarn : 0,
    preCompactTriggeredAtBucket: Number.isFinite(raw.preCompactTriggeredAtBucket) && raw.preCompactTriggeredAtBucket >= 0
      ? raw.preCompactTriggeredAtBucket
      : 0,
    lastScopeWarnLength: Number.isFinite(raw.lastScopeWarnLength) && raw.lastScopeWarnLength >= 0
      ? raw.lastScopeWarnLength
      : 0,
    lastContextTokens: Number.isFinite(raw.lastContextTokens) && raw.lastContextTokens >= 0
      ? raw.lastContextTokens
      : 0,
    lastSeenCompactionCount: Number.isFinite(raw.lastSeenCompactionCount) && raw.lastSeenCompactionCount >= 0
      ? raw.lastSeenCompactionCount
      : 0,
    lastRoutedPromptSig: typeof raw.lastRoutedPromptSig === 'string' ? raw.lastRoutedPromptSig : '',
    lastToolAttempt: normalizeLastToolAttempt(raw.lastToolAttempt),
    recalledMemoryKeys: filterStringArray(raw.recalledMemoryKeys).slice(-100),
    loopBreaker: normalizeLoopBreakerState(raw.loopBreaker),
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : base.updatedAt,
    endedAt: typeof raw.endedAt === 'string' ? raw.endedAt : null,
  };
}

/**
 * Load per-session runtime state. Recovers cleanly on missing or corrupted files
 * without silently hiding unexpected I/O errors.
 */
function loadState(sessionId, options = {}) {
  const filePath = getStateFilePath(sessionId, options);
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return createDefaultState(sessionId);
    }
    throw new Error(`Failed to read hook state file ${filePath}: ${err.message}`, { cause: err });
  }

  try {
    const parsed = JSON.parse(rawText);
    return normalizeState(parsed, sessionId);
  } catch (err) {
    // Quarantine corrupt state file so subsequent turns don't fail repeatedly.
    const corruptPath = `${filePath}.corrupt.${Date.now()}`;
    try {
      fs.renameSync(filePath, corruptPath);
    } catch (renameErr) {
      if (renameErr && renameErr.code !== 'ENOENT') {
        process.stderr.write(`[harness:state] failed quarantining ${filePath}: ${renameErr.message}\n`);
      }
    }
    process.stderr.write(`[harness:state] reset corrupt state ${filePath}: ${err.message}\n`);
    return createDefaultState(sessionId);
  }
}

/**
 * Remove expired runtime state files (>14 days by default) and orphaned temp files.
 */
function sweepExpiredStates(runtimeDir, options = {}) {
  const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : DEFAULT_SWEEP_AGE_MS;
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const excludeFile = options.excludeFile || '';

  let entries;
  try {
    entries = fs.readdirSync(runtimeDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return 0;
    }
    throw new Error(`Failed to scan runtime directory ${runtimeDir}: ${err.message}`, { cause: err });
  }

  let removed = 0;
  for (const entry of entries) {
    if (entry.name === excludeFile) {
      continue;
    }
    const isJson = entry.name.endsWith('.json');
    const isTmp = entry.name.endsWith('.tmp');
    if (!isJson && !isTmp) {
      continue;
    }

    const fullPath = path.join(runtimeDir, entry.name);
    let stat;
    try {
      stat = fs.lstatSync(fullPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        continue;
      }
      throw new Error(`Failed to stat runtime file ${fullPath}: ${err.message}`, { cause: err });
    }

    if (!stat.isFile()) {
      continue;
    }

    const ageThreshold = isTmp ? Math.min(maxAgeMs, STALE_TMP_AGE_MS) : maxAgeMs;
    if (now - stat.mtimeMs > ageThreshold) {
      try {
        fs.unlinkSync(fullPath);
        removed += 1;
      } catch (err) {
        if (err && err.code !== 'ENOENT') {
          throw new Error(`Failed to sweep expired state file ${fullPath}: ${err.message}`, { cause: err });
        }
      }
    }
  }
  return removed;
}

/**
 * Atomically persist runtime state using <tmp>.<pid>.<nonce>.tmp + renameSync.
 */
function saveState(sessionId, state, options = {}) {
  const runtimeDir = resolveRuntimeDir(options);
  fs.mkdirSync(runtimeDir, { recursive: true });

  const fileName = `${sanitizeSessionId(sessionId)}.json`;
  const filePath = path.join(runtimeDir, fileName);
  const nextState = normalizeState({
    ...state,
    sessionId: String(sessionId || state?.sessionId || 'default'),
    updatedAt: new Date().toISOString(),
  }, sessionId);

  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${nonce}.tmp`;

  try {
    fs.writeFileSync(tmpPath, JSON.stringify(nextState, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch (cleanupErr) {
      process.stderr.write(`[harness:state] temp cleanup failed for ${tmpPath}: ${cleanupErr.message}\n`);
    }
    throw new Error(`Failed to save hook state atomically to ${filePath}: ${err.message}`, { cause: err });
  }

  if (!options.skipSweep) {
    sweepExpiredStates(runtimeDir, {
      excludeFile: fileName,
      maxAgeMs: options.maxAgeMs,
      now: options.now,
    });
  }

  return filePath;
}

function stableSortValue(val) {
  if (Array.isArray(val)) {
    return val.map(stableSortValue);
  }
  if (val && typeof val === 'object') {
    const sorted = {};
    for (const key of Object.keys(val).sort()) {
      sorted[key] = stableSortValue(val[key]);
    }
    return sorted;
  }
  return val;
}

function computeToolSignature(toolName, toolInput = {}) {
  const payload = JSON.stringify({
    tool: toolName || '',
    input: stableSortValue(toolInput || {}),
  });
  return crypto.createHash('sha256').update(payload).digest('hex').slice(0, 12);
}

function pushRecentTool(state, toolName, sig) {
  const list = Array.isArray(state.recentTools) ? state.recentTools.slice() : [];
  list.push({ tool: String(toolName || ''), sig: String(sig || '') });
  state.recentTools = list.slice(-MAX_RECENT_TOOLS);
  return state.recentTools;
}

function hasToolLoop(state) {
  const list = state && Array.isArray(state.recentTools) ? state.recentTools : [];
  if (list.length < MAX_RECENT_TOOLS) {
    return false;
  }
  const head = list[0];
  return list.every((item) => item.tool === head.tool && item.sig === head.sig);
}

function appendUniqueFile(list, filePath) {
  if (!Array.isArray(list) || typeof filePath !== 'string' || !filePath) {
    return;
  }
  if (!list.includes(filePath)) {
    list.push(filePath);
  }
}

function appendPendingContext(state, text) {
  if (!state || typeof text !== 'string') {
    return;
  }
  const trimmed = text.trim();
  if (!trimmed) {
    return;
  }
  if (!Array.isArray(state.pendingContext)) {
    state.pendingContext = [];
  }
  if (!state.pendingContext.includes(trimmed)) {
    state.pendingContext.push(trimmed);
  }
  if (state.pendingContext.length > MAX_PENDING_CONTEXT) {
    state.pendingContext = state.pendingContext.slice(-MAX_PENDING_CONTEXT);
  }
}

function flushPendingContext(state) {
  if (!state || !Array.isArray(state.pendingContext) || state.pendingContext.length === 0) {
    return [];
  }
  const items = state.pendingContext.slice();
  state.pendingContext = [];
  return items;
}

module.exports = {
  MAX_RECENT_TOOLS,
  MAX_LOOP_BREAKER_FILES,
  DEFAULT_SWEEP_AGE_MS,
  isUnsafeObjectKey,
  sanitizeSessionId,
  resolveRuntimeDir,
  getStateFilePath,
  createDefaultLoopBreakerState,
  normalizeLoopBreakerState,
  resetLoopBreakerState,
  createDefaultState,
  normalizeState,
  loadState,
  saveState,
  sweepExpiredStates,
  computeToolSignature,
  pushRecentTool,
  hasToolLoop,
  appendUniqueFile,
  appendPendingContext,
  flushPendingContext,
};
