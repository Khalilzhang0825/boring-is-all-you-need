'use strict';

const { BRAND_NAME } = require('../../core/constants');
const { mergeOutputText, resolveDispatcher, runHookCli } = require('../shared');

/**
 * Extract file paths and diff lines from Codex `apply_patch` text.
 * @param {string} patchText
 * @returns {{ filePaths: string[], oldString: string, newString: string }}
 */
function parseApplyPatchInput(patchText) {
  const text = String(patchText || '').replace(/\r\n/g, '\n');
  const filePaths = [];
  const seen = new Set();
  const added = [];
  const removed = [];

  for (const line of text.split('\n')) {
    const fileMatch = line.match(/^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s+(.+?)\s*$/)
      || line.match(/^\*\*\*\s+Move to:\s+(.+?)\s*$/);
    if (fileMatch) {
      const fp = fileMatch[1].trim();
      if (fp && !seen.has(fp)) {
        seen.add(fp);
        filePaths.push(fp);
      }
      continue;
    }
    if (line.startsWith('+++ ') || line.startsWith('--- ')) {
      const rawPath = line.slice(4).trim();
      if (rawPath && rawPath !== '/dev/null') {
        const cleaned = rawPath.replace(/^[ab]\//, '');
        if (cleaned && !seen.has(cleaned)) {
          seen.add(cleaned);
          filePaths.push(cleaned);
        }
      }
      continue;
    }
    if (line.startsWith('*** ') || line.startsWith('@@')) continue;
    if (line.startsWith('+')) added.push(line.slice(1));
    else if (line.startsWith('-')) removed.push(line.slice(1));
  }

  return {
    filePaths,
    oldString: removed.join('\n'),
    newString: added.join('\n'),
  };
}

/**
 * Normalize Codex tool name and tool_input into Shared Contract A toolName + toolInput.
 * @param {string} rawToolName
 * @param {unknown} rawToolInput
 * @returns {{ toolName: string, toolInput: object }}
 */
function mapCodexToolCall(rawToolName, rawToolInput) {
  const name = String(rawToolName || '');
  const ti = rawToolInput && typeof rawToolInput === 'object' && !Array.isArray(rawToolInput)
    ? rawToolInput
    : {};

  if (name === 'exec_command' || name === 'shell' || name === 'Bash') {
    const cmd = ti.cmd ?? ti.command;
    return {
      toolName: 'Bash',
      toolInput: {
        command: typeof cmd === 'string' ? cmd : '',
        rawArgs: ti,
      },
    };
  }

  if (name === 'read_file' || name === 'Read') {
    const fp = ti.file_path ?? ti.filePath ?? ti.path;
    return {
      toolName: 'Read',
      toolInput: {
        filePath: typeof fp === 'string' ? fp : '',
        rawArgs: ti,
      },
    };
  }

  if (name === 'write_file' || name === 'Write') {
    const fp = ti.file_path ?? ti.filePath ?? ti.path;
    return {
      toolName: 'Write',
      toolInput: {
        filePath: typeof fp === 'string' ? fp : '',
        content: typeof ti.content === 'string' ? ti.content : '',
        rawArgs: ti,
      },
    };
  }

  if (name === 'edit_file' || name === 'Edit') {
    const fp = ti.file_path ?? ti.filePath ?? ti.path;
    const oldStr = ti.old_string ?? ti.oldString ?? ti.Target;
    const newStr = ti.new_string ?? ti.newString ?? ti.Replacement;
    return {
      toolName: 'Edit',
      toolInput: {
        filePath: typeof fp === 'string' ? fp : '',
        oldString: typeof oldStr === 'string' ? oldStr : undefined,
        newString: typeof newStr === 'string' ? newStr : undefined,
        rawArgs: ti,
      },
    };
  }

  if (name === 'apply_patch' || name === 'ApplyPatch') {
    const patchText = typeof rawToolInput === 'string'
      ? rawToolInput
      : String(ti.patch || ti.input || ti.content || ti.raw_patch || '');
    const parsed = parseApplyPatchInput(patchText);
    const rawArgs = typeof rawToolInput === 'string' ? { input: rawToolInput } : ti;
    return {
      toolName: 'Edit',
      toolInput: {
        filePath: parsed.filePaths[0] || '',
        filePaths: parsed.filePaths,
        oldString: parsed.oldString || undefined,
        newString: parsed.newString || undefined,
        patch: patchText,
        rawArgs,
      },
    };
  }

  const fallbackCmd = ti.command ?? ti.cmd;
  const fallbackFp = ti.file_path ?? ti.filePath ?? ti.path;
  return {
    toolName: name,
    toolInput: {
      command: typeof fallbackCmd === 'string' ? fallbackCmd : undefined,
      filePath: typeof fallbackFp === 'string' ? fallbackFp : undefined,
      rawArgs: ti,
    },
  };
}

/**
 * Extract tool error message from Codex PostToolUse payload if present.
 * @param {object} raw
 * @returns {string | undefined}
 */
function extractCodexToolError(raw) {
  if (typeof raw.error === 'string' && raw.error) return raw.error;
  if (typeof raw.tool_error === 'string' && raw.tool_error) return raw.tool_error;
  if (raw.tool_response && typeof raw.tool_response === 'object') {
    if (raw.tool_response.is_error) {
      return String(raw.tool_response.content || raw.tool_response.stderr || 'tool_error');
    }
    if (typeof raw.tool_response.exit_code === 'number' && raw.tool_response.exit_code !== 0) {
      return String(raw.tool_response.stderr || raw.tool_response.output || `exit_code ${raw.tool_response.exit_code}`);
    }
  }
  return undefined;
}

/**
 * Normalize a Codex stdin hook payload into Shared Contract A NormalizedEvent.
 * @param {string} eventName
 * @param {object} payload
 * @returns {object}
 */
function normalizeCodexEvent(eventName, payload) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const mapped = mapCodexToolCall(raw.tool_name, raw.tool_input);
  return {
    host: 'codex',
    eventName: eventName || raw.hook_event_name || 'SessionStart',
    sessionId: String(raw.session_id || raw.sessionId || raw.thread_id || 'codex-default'),
    cwd: String(raw.cwd || process.cwd()),
    transcriptPath: String(raw.transcript_path || raw.transcriptPath || ''),
    source: typeof raw.source === 'string' ? raw.source : (typeof raw.trigger === 'string' ? raw.trigger : ''),
    modelName: typeof (raw.model || raw.modelName) === 'string' ? (raw.model || raw.modelName) : '',
    prompt: String(raw.prompt || ''),
    toolName: mapped.toolName,
    toolInput: mapped.toolInput,
    toolError: extractCodexToolError(raw),
    stopIteration: raw.stop_hook_active ? 2 : 1,
    rawPayload: raw,
  };
}

/**
 * Format dispatcher NormalizedResult strictly matching Codex 0.167.0 output JSON schemas (additionalProperties: false).
 * @param {string} eventName
 * @param {object} rawPayload
 * @param {object} result
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function formatCodexResponse(eventName, rawPayload, result) {
  const res = result && typeof result === 'object' ? result : { decision: 'allow', reason: '', additionalContext: '', warnings: [] };
  const raw = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
  const merged = mergeOutputText(res);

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
    if (merged) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            additionalContext: merged,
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
    if (merged) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PostToolUse',
            additionalContext: merged,
          },
        }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'SessionStart' || eventName === 'UserPromptSubmit') {
    if (merged) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          hookSpecificOutput: {
            hookEventName: eventName,
            additionalContext: merged,
          },
        }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'PreCompact' || eventName === 'PostCompact') {
    if (merged) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: merged }),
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
    if (merged) {
      return {
        exitCode: 0,
        stdout: JSON.stringify({ systemMessage: merged }),
        stderr: '',
      };
    }
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'SessionEnd') {
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (merged) {
    return {
      exitCode: 0,
      stdout: JSON.stringify({ systemMessage: merged }),
      stderr: '',
    };
  }
  return { exitCode: 0, stdout: '{}', stderr: '' };
}

/**
 * Process a Codex hook event end-to-end (testable without spawning a subprocess).
 * @param {string} eventName
 * @param {object} payload
 * @param {object} [options]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
async function handleCodexPayload(eventName, payload, options = {}) {
  const resolvedEvent = eventName || (payload && payload.hook_event_name) || 'SessionStart';
  const normalized = normalizeCodexEvent(resolvedEvent, payload);
  const dispatchEvent = resolveDispatcher(options);
  const result = await dispatchEvent(normalized, options);
  return formatCodexResponse(resolvedEvent, payload, result);
}

if (require.main === module) {
  runHookCli((ev, payload) => handleCodexPayload(ev, payload), 'SessionStart', '{}');
}

module.exports = {
  formatCodexResponse,
  handleCodexPayload,
  mapCodexToolCall,
  normalizeCodexEvent,
  parseApplyPatchInput,
};
