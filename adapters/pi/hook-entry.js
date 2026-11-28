'use strict';

const { BRAND_NAME } = require('../../core/constants');
const { mergeOutputText, resolveDispatcher, runHookCli } = require('../shared');

const PI_EVENT_MAP = Object.freeze({
  session_start: 'SessionStart',
  before_agent_start: 'UserPromptSubmit',
  tool_call: 'PreToolUse',
  tool_result: 'PostToolUse',
  session_before_compact: 'PreCompact',
  session_compact: 'PostCompact',
  agent_end: 'Stop',
  session_shutdown: 'SessionEnd',
});

/**
 * Map Pi Agent native tool calls (`read`, `write`, `edit`, `bash`, `grep`, `find`)
 * into Shared Contract A toolName + toolInput.
 * @param {string} rawToolName
 * @param {unknown} rawInput
 * @returns {{ toolName: string, toolInput: object }}
 */
function mapPiToolCall(rawToolName, rawInput) {
  const name = String(rawToolName || '').trim();
  const lower = name.toLowerCase();
  const input = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  const filePath = input.path ?? input.file_path ?? input.filePath ?? '';

  if (lower === 'bash' || lower === 'shell' || lower === 'exec') {
    return {
      toolName: 'Bash',
      toolInput: {
        command: typeof (input.command ?? input.cmd) === 'string' ? (input.command ?? input.cmd) : '',
        rawArgs: input,
      },
    };
  }

  if (lower === 'read' || lower === 'read_file') {
    return {
      toolName: 'Read',
      toolInput: {
        filePath: typeof filePath === 'string' ? filePath : '',
        rawArgs: input,
      },
    };
  }

  if (lower === 'write' || lower === 'write_file') {
    return {
      toolName: 'Write',
      toolInput: {
        filePath: typeof filePath === 'string' ? filePath : '',
        content: typeof input.content === 'string' ? input.content : '',
        rawArgs: input,
      },
    };
  }

  if (lower === 'edit' || lower === 'edit_file') {
    const oldStr = input.oldText ?? input.old_text ?? input.old_string ?? input.oldString;
    const newStr = input.newText ?? input.new_text ?? input.new_string ?? input.newString;
    return {
      toolName: 'Edit',
      toolInput: {
        filePath: typeof filePath === 'string' ? filePath : '',
        oldString: typeof oldStr === 'string' ? oldStr : undefined,
        newString: typeof newStr === 'string' ? newStr : undefined,
        rawArgs: input,
      },
    };
  }

  if (lower === 'grep' || lower === 'find') {
    return {
      toolName: 'Grep',
      toolInput: {
        filePath: typeof filePath === 'string' ? filePath : '',
        rawArgs: input,
      },
    };
  }

  return {
    toolName: name,
    toolInput: {
      command: typeof input.command === 'string' ? input.command : undefined,
      filePath: typeof filePath === 'string' && filePath ? filePath : undefined,
      rawArgs: input,
    },
  };
}

/**
 * Extract tool error text from a Pi `tool_result` event if marked as an error.
 * @param {object} raw
 * @returns {string | undefined}
 */
function extractPiToolError(raw) {
  if (typeof raw.error === 'string' && raw.error) return raw.error;
  if (raw.isError) {
    if (typeof raw.result === 'string' && raw.result) return raw.result;
    if (Array.isArray(raw.content)) {
      const text = raw.content
        .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
        .filter(Boolean)
        .join('\n');
      if (text) return text;
    }
    return 'pi_tool_error';
  }
  return undefined;
}

/**
 * Normalize a Pi Agent lifecycle event into Shared Contract A NormalizedEvent.
 * @param {string} piEventName
 * @param {object} payload
 * @param {object} [ctx]
 * @returns {object}
 */
function normalizePiEvent(piEventName, payload, ctx = {}) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const context = ctx && typeof ctx === 'object' ? ctx : {};
  const mappedEvent = PI_EVENT_MAP[piEventName] || piEventName || 'SessionStart';
  const mapped = mapPiToolCall(raw.toolName || raw.tool_name, raw.input || raw.toolInput || raw.args);

  return {
    host: 'pi',
    eventName: mappedEvent,
    sessionId: String(raw.sessionId || raw.session_id || context.sessionId || 'pi-default'),
    cwd: String(raw.cwd || context.cwd || process.cwd()),
    transcriptPath: String(raw.transcriptPath || raw.sessionFile || context.sessionFile || ''),
    source: typeof raw.source === 'string' ? raw.source : '',
    modelName: typeof (raw.model || raw.modelName || context.model) === 'string'
      ? (raw.model || raw.modelName || context.model)
      : '',
    prompt: String(raw.prompt || raw.userMessage || ''),
    toolName: mapped.toolName,
    toolInput: mapped.toolInput,
    toolError: extractPiToolError(raw),
    stopIteration: Number(raw.stopIteration || raw.turnIteration) || 1,
    rawPayload: raw,
  };
}

/**
 * Format dispatcher NormalizedResult into native Pi Agent extension return object.
 * - `tool_call` block => `{ block: true, reason }`
 * - `before_agent_start` / `session_start` / `session_compact` context => `{ message: { customType, content, display } }`
 * - `tool_result` / `agent_end` => `{ warnings, additionalContext, decision, reason }` (non-throwing metadata)
 * @param {string} piEventName
 * @param {object} result
 * @returns {object}
 */
function formatPiExtensionResult(piEventName, result) {
  const res = result && typeof result === 'object'
    ? result
    : { decision: 'allow', reason: '', additionalContext: '', warnings: [] };
  const merged = mergeOutputText(res);

  if (piEventName === 'tool_call') {
    if (res.decision === 'block') {
      return {
        block: true,
        reason: String(res.reason || `Blocked by ${BRAND_NAME} tool_call guard`),
      };
    }
    return merged ? { additionalContext: merged } : {};
  }

  if (piEventName === 'before_agent_start' || piEventName === 'session_start' || piEventName === 'session_compact') {
    if (merged) {
      return {
        message: {
          customType: 'boring-harness',
          content: merged,
          display: false,
        },
        additionalContext: merged,
      };
    }
    return {};
  }

  if (piEventName === 'tool_result' || piEventName === 'agent_end') {
    if (res.decision === 'block') {
      return {
        decision: 'block',
        reason: String(res.reason || `Blocked by ${BRAND_NAME} ${piEventName} guard`),
        warnings: res.warnings || [],
      };
    }
    return merged ? { additionalContext: merged, warnings: res.warnings || [] } : {};
  }

  return merged ? { additionalContext: merged } : {};
}

/**
 * Process a Pi Agent event via CLI/stdin or in-process harness runner.
 * @param {string} piEventName
 * @param {object} payload
 * @param {object} [options]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string, piResult: object, normalizedResult: object }>}
 */
async function handlePiPayload(piEventName, payload, options = {}) {
  const resolvedEvent = piEventName || (payload && payload.event) || 'session_start';
  const normalized = normalizePiEvent(resolvedEvent, payload, options.ctx);
  const dispatchEvent = resolveDispatcher(options);
  const normalizedResult = await dispatchEvent(normalized, options);
  const piResult = formatPiExtensionResult(resolvedEvent, normalizedResult);
  return {
    exitCode: 0,
    stdout: JSON.stringify(piResult),
    stderr: '',
    piResult,
    normalizedResult,
  };
}

/**
 * Create a native Pi coding-agent extension function (`(pi) => void`) backed by Boring Harness core.
 * Compatible with `@mariozechner/pi-coding-agent` extension discovery (`~/.pi/agent/extensions/`).
 * @param {object} [options]
 * @returns {(pi: { on: Function }) => void}
 */
function createPiExtension(options = {}) {
  return function boringHarnessPiExtension(pi) {
    if (!pi || typeof pi.on !== 'function') {
      throw new Error('Pi extension host must provide pi.on(eventName, handler)');
    }
    for (const piEvent of Object.keys(PI_EVENT_MAP)) {
      pi.on(piEvent, async (event, ctx) => {
        const out = await handlePiPayload(piEvent, event, { ...options, ctx });
        return out.piResult;
      });
    }
  };
}

if (require.main === module) {
  runHookCli((ev, payload) => handlePiPayload(ev, payload), 'session_start', '{}');
}

module.exports = {
  PI_EVENT_MAP,
  createPiExtension,
  formatPiExtensionResult,
  handlePiPayload,
  mapPiToolCall,
  normalizePiEvent,
};
