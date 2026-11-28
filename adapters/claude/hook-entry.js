'use strict';

const { BRAND_NAME } = require('../../core/constants');
const { mergeOutputText, resolveDispatcher, runHookCli } = require('../shared');

/**
 * Extract tool error message from Claude Code PostToolUse payload if present.
 * @param {object} raw
 * @returns {string | undefined}
 */
function extractClaudeToolError(raw) {
  if (typeof raw.error === 'string' && raw.error) return raw.error;
  if (typeof raw.tool_error === 'string' && raw.tool_error) return raw.tool_error;
  if (raw.tool_response && typeof raw.tool_response === 'object' && raw.tool_response.is_error) {
    return String(raw.tool_response.content || raw.tool_response.stderr || 'tool_error');
  }
  return undefined;
}

/**
 * Normalize a Claude Code stdin hook payload into Shared Contract A NormalizedEvent.
 * @param {string} eventName
 * @param {object} payload
 * @returns {object}
 */
function normalizeClaudeEvent(eventName, payload) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const ti = raw.tool_input && typeof raw.tool_input === 'object' ? raw.tool_input : {};
  const editsNew = Array.isArray(ti.edits)
    ? ti.edits.map((e) => (e && typeof e.new_string === 'string' ? e.new_string : '')).filter(Boolean).join('\n')
    : '';
  const editsOld = Array.isArray(ti.edits)
    ? ti.edits.map((e) => (e && typeof e.old_string === 'string' ? e.old_string : '')).filter(Boolean).join('\n')
    : '';

  return {
    host: 'claude',
    eventName: eventName || raw.hook_event_name || 'SessionStart',
    sessionId: String(raw.session_id || raw.sessionId || 'claude-default'),
    cwd: String(raw.cwd || process.cwd()),
    transcriptPath: String(raw.transcript_path || raw.transcriptPath || ''),
    source: typeof raw.source === 'string' ? raw.source : (typeof raw.session_source === 'string' ? raw.session_source : ''),
    modelName: typeof (raw.modelName || raw.model) === 'string' ? (raw.modelName || raw.model) : '',
    prompt: String(raw.prompt || ''),
    toolName: String(raw.tool_name || ''),
    toolInput: {
      command: typeof ti.command === 'string' ? ti.command : undefined,
      filePath: typeof (ti.file_path || ti.filePath || ti.path) === 'string'
        ? (ti.file_path || ti.filePath || ti.path)
        : undefined,
      oldString: typeof ti.old_string === 'string'
        ? ti.old_string
        : (typeof ti.oldString === 'string' ? ti.oldString : (editsOld || undefined)),
      newString: typeof ti.new_string === 'string'
        ? ti.new_string
        : (typeof ti.newString === 'string' ? ti.newString : (editsNew || undefined)),
      content: typeof ti.content === 'string' ? ti.content : undefined,
      rawArgs: ti,
    },
    toolError: extractClaudeToolError(raw),
    stopIteration: raw.stop_hook_active ? 2 : 1,
    rawPayload: raw,
  };
}

/**
 * Format dispatcher NormalizedResult into strict Claude Code hook JSON stdout/stderr/exitCode.
 * PreCompact, SessionEnd, and non-blocking Stop never emit hookSpecificOutput.
 * @param {string} eventName
 * @param {object} rawPayload
 * @param {object} result
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function formatClaudeResponse(eventName, rawPayload, result) {
  const res = result && typeof result === 'object' ? result : { decision: 'allow', reason: '', additionalContext: '', warnings: [] };
  const raw = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const mergedText = mergeOutputText(res);

  if (eventName === 'PreToolUse') {
    if (res.decision === 'block') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: String(res.reason || `Blocked by ${BRAND_NAME} PreToolUse guard`),
          },
        }),
        stderr: '',
      };
    }
    if (mergedText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: mergedText,
          },
        }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'PostToolUse') {
    if (res.decision === 'block') {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: 'block',
          reason: String(res.reason || `Blocked by ${BRAND_NAME} PostToolUse guard`),
        }),
        stderr: '',
      };
    }
    if (mergedText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: mergedText,
          },
        }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'Stop') {
    if (res.decision === 'block' && !raw.stop_hook_active) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          decision: 'block',
          reason: String(res.reason || `Blocked by ${BRAND_NAME} Stop guard`),
        }),
        stderr: '',
      };
    }
    if (mergedText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: mergedText }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'PreCompact') {
    if (mergedText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: mergedText }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'SessionEnd') {
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'SessionStart' || eventName === 'UserPromptSubmit') {
    if (mergedText) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: eventName,
            additionalContext: mergedText,
          },
        }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (mergedText) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ systemMessage: mergedText }),
      stderr: '',
    };
  }
  return { exitCode: 0, stdout: '{}', stderr: '' };
}

/**
 * Process a Claude Code hook event end-to-end (testable without spawning a subprocess).
 * @param {string} eventName
 * @param {object} payload
 * @param {object} [options]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
async function handleClaudePayload(eventName, payload, options = {}) {
  const resolvedEvent = eventName || (payload && payload.hook_event_name) || 'SessionStart';
  const normalized = normalizeClaudeEvent(resolvedEvent, payload);
  const dispatchEvent = resolveDispatcher(options);
  const result = await dispatchEvent(normalized, options);
  return formatClaudeResponse(resolvedEvent, payload, result);
}

if (require.main === module) {
  runHookCli((ev, payload) => handleClaudePayload(ev, payload), 'SessionStart', '{}');
}

module.exports = {
  formatClaudeResponse,
  handleClaudePayload,
  normalizeClaudeEvent,
};
