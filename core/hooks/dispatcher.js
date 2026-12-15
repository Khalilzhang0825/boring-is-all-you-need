'use strict';

const crypto = require('node:crypto');
const { resolveHookProfile, isHookEnabled } = require('./lib/flags');
const {
  createDefaultState,
  loadState,
  saveState,
  appendPendingContext,
} = require('./lib/state');
const lifecycle = require('./lifecycle');
const { redactAndTruncate } = require('../memory/secrets');

function createAllowResult() {
  return {
    decision: 'allow',
    reason: '',
    additionalContext: '',
    warnings: [],
  };
}

function normalizeEvent(rawEvent) {
  const evt = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const rawPayload = evt.rawPayload && typeof evt.rawPayload === 'object' ? evt.rawPayload : {};
  const source = evt.source || evt.session_source || rawPayload.source || rawPayload.session_source || '';
  const modelName = evt.modelName || evt.model || rawPayload.modelName || rawPayload.model || '';
  const attemptId = evt.attemptId || evt.toolCallId || rawPayload.tool_use_id || rawPayload.toolCallId || rawPayload.attemptId || '';

  return {
    host: evt.host || 'claude',
    eventName: evt.eventName || '',
    sessionId: evt.sessionId || 'default',
    cwd: evt.cwd || process.cwd(),
    transcriptPath: evt.transcriptPath || '',
    source: typeof source === 'string' ? source : '',
    modelName: typeof modelName === 'string' ? modelName : '',
    attemptId: typeof attemptId === 'string' ? attemptId : '',
    prompt: typeof evt.prompt === 'string' ? evt.prompt : '',
    toolName: typeof evt.toolName === 'string' ? evt.toolName : '',
    toolInput: evt.toolInput && typeof evt.toolInput === 'object' ? evt.toolInput : {},
    toolError: evt.toolError,
    exitCode: Number.isFinite(Number(evt.exitCode)) ? Number(evt.exitCode) : undefined,
    stopIteration: evt.stopIteration,
    rawPayload: evt.rawPayload,
  };
}

function getGuardsApi(options = {}) {
  if (options.guards) {
    return options.guards;
  }
  return require('./guards');
}

function runLifecycleSafely(label, fn, env, warnings) {
  try {
    return fn() || { additionalContext: '', warnings: [] };
  } catch (err) {
    const msg = `[${label}] non-blocking error: ${err && err.message ? err.message : String(err)}`;
    if (env && env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:${label}] ${err && err.stack ? err.stack : msg}\n`);
    }
    warnings.push(msg);
    return { additionalContext: '', warnings: [] };
  }
}

function collectOutputs(res, contextParts, warnings, reasons, stateRef) {
  if (!res || typeof res !== 'object') {
    return;
  }
  if (res.decision === 'block') {
    stateRef.decision = 'block';
    if (res.reason) {
      reasons.push(res.reason);
    }
  }
  if (typeof res.additionalContext === 'string' && res.additionalContext.trim()) {
    contextParts.push(res.additionalContext.trim());
  }
  if (Array.isArray(res.warnings)) {
    for (const warning of res.warnings) {
      if (typeof warning === 'string' && warning.trim()) {
        warnings.push(warning.trim());
      }
    }
  }
}

function bufferContextForHost(host, state, contextParts, warnings) {
  if (host !== 'antigravity') {
    return;
  }
  for (const ctx of contextParts) {
    appendPendingContext(state, ctx);
  }
  for (const warn of warnings) {
    appendPendingContext(state, warn);
  }
}

/**
 * Dispatch a NormalizedEvent through flags, atomic state, guards, and lifecycle hooks.
 * Lifecycle/telemetry failures never block execution (`decision: 'allow'`).
 */
function dispatchEvent(rawEvent, options = {}) {
  const env = options.env || process.env;
  const event = normalizeEvent(rawEvent);

  if (
    resolveHookProfile(env) === 'off' ||
    String((env && env.HARNESS_DISTILL_WORKER_ACTIVE) || '').trim() === '1'
  ) {
    return createAllowResult();
  }

  const stateOpts = {
    env,
    dataDir: options.dataDir,
    resolveDataDir: options.resolveDataDir,
    skipSweep: options.skipSweep,
  };

  const warnings = [];
  const contextParts = [];
  const reasons = [];
  const decisionRef = { decision: 'allow' };

  let state;
  try {
    state = loadState(event.sessionId, stateOpts);
  } catch (err) {
    warnings.push(`[state:load] non-blocking error: ${err.message}`);
    state = createDefaultState(event.sessionId);
  }

  const lifecycleOpts = {
    state,
    env,
    memory: options.memory,
    notify: options.notify,
  };

  switch (event.eventName) {
    case 'SessionStart': {
      const res = runLifecycleSafely('SessionStart', () => lifecycle.handleSessionStart(event, lifecycleOpts), env, warnings);
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      break;
    }

    case 'UserPromptSubmit': {
      const res = runLifecycleSafely('UserPromptSubmit', () => lifecycle.handleUserPromptSubmit(event, lifecycleOpts), env, warnings);
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      break;
    }

    case 'PreInvocation': {
      const res = runLifecycleSafely('PreInvocation', () => lifecycle.handlePreInvocation(event, lifecycleOpts), env, warnings);
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      break;
    }

    case 'PreToolUse': {
      state.toolCallCount = (state.toolCallCount || 0) + 1;
      const attemptId = event.attemptId || `att-${crypto.randomBytes(6).toString('hex')}`;
      event.attemptId = attemptId;
      state.lastToolAttempt = {
        attemptId,
        toolName: event.toolName || '',
        filePath: String((event.toolInput && (event.toolInput.filePath || event.toolInput.file_path || event.toolInput.path)) || ''),
        command: redactAndTruncate(String((event.toolInput && (event.toolInput.command || event.toolInput.cmd)) || ''), 200),
        startedAt: new Date().toISOString(),
      };
      const guardsApi = getGuardsApi(options);
      if (guardsApi && typeof guardsApi.runPreToolGuards === 'function') {
        const guardRes = guardsApi.runPreToolGuards(event, { state, env, isHookEnabled });
        collectOutputs(guardRes, contextParts, warnings, reasons, decisionRef);
        if (guardRes && (guardRes.decision === 'block' || (Array.isArray(guardRes.warnings) && guardRes.warnings.length > 0))) {
          runLifecycleSafely(
            'PreToolUse:observation',
            () => lifecycle.recordPreToolObservation(event, guardRes, lifecycleOpts),
            env,
            warnings
          );
        }
      }
      if (decisionRef.decision !== 'block') {
        const res = runLifecycleSafely('PreToolUse', () => lifecycle.handlePreToolUse(event, lifecycleOpts), env, warnings);
        collectOutputs(res, contextParts, warnings, reasons, decisionRef);
        bufferContextForHost(event.host, state, contextParts, warnings);
      }
      break;
    }

    case 'PostToolUse': {
      if (!event.attemptId && state.lastToolAttempt && state.lastToolAttempt.toolName === (event.toolName || '')) {
        event.attemptId = state.lastToolAttempt.attemptId;
      }
      const guardsApi = getGuardsApi(options);
      let guardRes = null;
      if (guardsApi && typeof guardsApi.runPostToolGuards === 'function') {
        guardRes = guardsApi.runPostToolGuards(event, { state, env, isHookEnabled });
        collectOutputs(guardRes, contextParts, warnings, reasons, decisionRef);
      }
      const res = runLifecycleSafely(
        'PostToolUse',
        () => lifecycle.handlePostToolUse(event, { ...lifecycleOpts, guardResult: guardRes }),
        env,
        warnings
      );
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      bufferContextForHost(event.host, state, contextParts, warnings);
      break;
    }

    case 'PreCompact': {
      const res = runLifecycleSafely('PreCompact', () => lifecycle.handlePreCompact(event, lifecycleOpts), env, warnings);
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      break;
    }

    case 'PostCompact': {
      const res = runLifecycleSafely('PostCompact', () => lifecycle.handlePostCompact(event, lifecycleOpts), env, warnings);
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      break;
    }

    case 'Stop': {
      const guardsApi = getGuardsApi(options);
      let guardRes = null;
      if (guardsApi && typeof guardsApi.runStopGuards === 'function') {
        guardRes = guardsApi.runStopGuards(event, { state, env, isHookEnabled });
        collectOutputs(guardRes, contextParts, warnings, reasons, decisionRef);
      }
      const res = runLifecycleSafely(
        'Stop',
        () => lifecycle.handleStop(event, { ...lifecycleOpts, guardResult: guardRes }),
        env,
        warnings
      );
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      if (decisionRef.decision !== 'block') {
        bufferContextForHost(event.host, state, contextParts, warnings);
      }
      break;
    }

    case 'SessionEnd': {
      const res = runLifecycleSafely('SessionEnd', () => lifecycle.handleSessionEnd(event, lifecycleOpts), env, warnings);
      collectOutputs(res, contextParts, warnings, reasons, decisionRef);
      break;
    }

    default:
      break;
  }

  try {
    saveState(event.sessionId, state, stateOpts);
  } catch (err) {
    warnings.push(`[state:save] non-blocking error: ${err.message}`);
  }

  return {
    decision: decisionRef.decision,
    reason: reasons.join('\n'),
    additionalContext: contextParts.join('\n\n'),
    warnings: Array.from(new Set(warnings)),
  };
}

module.exports = {
  createAllowResult,
  normalizeEvent,
  dispatchEvent,
};
