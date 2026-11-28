'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BRAND_NAME } = require('../../core/constants');
const { resolveHomeDir } = require('../../core/memory/paths');
const { mergeOutputText, resolveDispatcher, runHookCli } = require('../shared');

/**
 * Extract combined TargetContent or ReplacementContent from multi_replace_file_content chunks.
 * @param {object} args
 * @param {string} key
 * @returns {string}
 */
function extractChunkField(args, key) {
  if (!Array.isArray(args.ReplacementChunks)) return '';
  return args.ReplacementChunks
    .map((chunk) => (chunk && typeof chunk[key] === 'string' ? chunk[key] : ''))
    .filter(Boolean)
    .join('\n');
}

/**
 * Map Antigravity camelCase toolCall into normalized toolName + toolInput.
 * @param {object} toolCall
 * @returns {{ toolName: string, toolInput: object }}
 */
function mapAntigravityToolCall(toolCall) {
  const tc = toolCall && typeof toolCall === 'object' ? toolCall : {};
  const rawName = String(tc.name || '');
  const args = tc.args && typeof tc.args === 'object' ? tc.args : {};

  if (rawName === 'run_command') {
    return {
      toolName: 'Bash',
      toolInput: {
        command: args.CommandLine || args.command || '',
        rawArgs: args,
      },
    };
  }

  if (
    rawName === 'edit_file' ||
    rawName === 'multi_edit' ||
    rawName === 'replace_file_content' ||
    rawName === 'multi_replace_file_content'
  ) {
    return {
      toolName: 'Edit',
      toolInput: {
        filePath: args.Path || args.TargetFile || args.path || '',
        oldString: args.Target ?? args.oldString ?? (extractChunkField(args, 'TargetContent') || ''),
        newString: args.Replacement ?? args.newString ?? (extractChunkField(args, 'ReplacementContent') || ''),
        rawArgs: args,
      },
    };
  }

  if (rawName === 'write_file') {
    return {
      toolName: 'Write',
      toolInput: {
        filePath: args.Path || args.TargetFile || args.path || '',
        content: args.Content ?? args.CodeContent ?? '',
        rawArgs: args,
      },
    };
  }

  if (rawName === 'read_file' || rawName === 'view_file') {
    return {
      toolName: 'Read',
      toolInput: {
        filePath: args.Path || args.AbsolutePath || args.path || '',
        rawArgs: args,
      },
    };
  }

  if (rawName === 'grep_search' || rawName === 'find_by_name') {
    return {
      toolName: 'Grep',
      toolInput: {
        filePath: args.SearchPath || args.DirectoryPath || args.path || '',
        rawArgs: args,
      },
    };
  }

  return {
    toolName: rawName,
    toolInput: {
      filePath: args.Path || args.TargetFile || args.AbsolutePath || undefined,
      rawArgs: args,
    },
  };
}

/**
 * Resolve read-only Antigravity brain transcript.jsonl fallback when payload.transcriptPath is absent.
 * Rejects path traversal attempts in conversationId/conversation_id so it can never escape brainDir.
 * @param {object} raw
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function resolveBrainTranscriptPath(raw, env = process.env) {
  const explicit = raw.transcriptPath ?? raw.transcript_path;
  if (typeof explicit === 'string' && explicit.trim()) {
    return explicit.trim();
  }
  if (!env || env.HARNESS_AGY_BRAIN_DIR === 'off') {
    return '';
  }

  const rawConvId = raw.conversationId ?? raw.conversation_id;
  if (typeof rawConvId !== 'string' || !rawConvId.trim() || rawConvId !== rawConvId.trim()) {
    return '';
  }
  const convId = rawConvId;
  if (
    convId.includes('\0') ||
    convId.includes('/') ||
    convId.includes('\\') ||
    convId.includes('..') ||
    convId === '.'
  ) {
    return '';
  }

  const geminiDir = env.HARNESS_GEMINI_DIR || path.join(resolveHomeDir(env), '.gemini');
  const brainDir = path.resolve(env.HARNESS_AGY_BRAIN_DIR || path.join(geminiDir, 'antigravity', 'brain'));
  const convDir = path.resolve(brainDir, convId);
  if (!convDir.startsWith(`${brainDir}${path.sep}`)) {
    return '';
  }

  const candidate = path.join(convDir, '.system_generated', 'logs', 'transcript.jsonl');
  const stat = fs.statSync(candidate, { throwIfNoEntry: false });
  return stat && stat.isFile() ? candidate : '';
}

/**
 * Normalize an Antigravity protojson stdin payload into Shared Contract A NormalizedEvent.
 * @param {string} eventName
 * @param {object} payload
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {object}
 */
function normalizeAntigravityEvent(eventName, payload, env = process.env) {
  const raw = payload && typeof payload === 'object' ? payload : {};
  const mapped = mapAntigravityToolCall(raw.toolCall);
  const cwd = Array.isArray(raw.workspacePaths) && raw.workspacePaths[0]
    ? String(raw.workspacePaths[0])
    : String(raw.cwd || process.cwd());
  const modelName = typeof (raw.modelName || raw.model) === 'string'
    ? (raw.modelName || raw.model)
    : '';
  const transcriptPath = resolveBrainTranscriptPath(raw, env);

  return {
    host: 'antigravity',
    eventName: eventName || 'PreInvocation',
    sessionId: String(raw.conversationId || raw.conversation_id || raw.sessionId || 'antigravity-default'),
    cwd,
    transcriptPath,
    source: typeof raw.source === 'string' ? raw.source : '',
    modelName,
    prompt: String(raw.lastUserInput || raw.prompt || ''),
    toolName: mapped.toolName,
    toolInput: mapped.toolInput,
    toolError: typeof raw.error === 'string' && raw.error ? raw.error : undefined,
    stopIteration: Number(raw.executionNum) || 1,
    rawPayload: raw,
  };
}

/**
 * Build Antigravity injectSteps payload when non-empty, or empty object {}.
 * @param {string} text
 * @returns {object}
 */
function formatInjectSteps(text) {
  if (!text) return {};
  return {
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  };
}

/**
 * Format dispatcher NormalizedResult into Antigravity protojson stdout payload (always exit 0).
 * @param {string} eventName
 * @param {object} rawPayload
 * @param {object} result
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
function formatAntigravityResponse(eventName, rawPayload, result) {
  const res = result && typeof result === 'object' ? result : { decision: 'allow', reason: '', additionalContext: '', warnings: [] };
  const raw = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};

  if (eventName === 'PreToolUse') {
    const out = res.decision === 'block'
      ? { decision: 'deny', reason: String(res.reason || `Blocked by ${BRAND_NAME} PreToolUse guard`) }
      : { decision: 'allow' };
    return { exitCode: 0, stdout: JSON.stringify(out), stderr: '' };
  }

  if (eventName === 'PostToolUse') {
    return { exitCode: 0, stdout: '{}', stderr: '' };
  }

  if (eventName === 'PreInvocation' || eventName === 'SessionStart') {
    const text = mergeOutputText(res);
    return { exitCode: 0, stdout: JSON.stringify(formatInjectSteps(text)), stderr: '' };
  }

  if (eventName === 'Stop') {
    const execNum = Number(raw.executionNum) || 1;
    const canContinue = res.decision === 'block' && execNum <= 1 && raw.terminationReason === 'NO_TOOL_CALL';
    const out = canContinue
      ? { decision: 'continue', reason: String(res.reason || `Blocked by ${BRAND_NAME} Stop guard`) }
      : { decision: 'allow' };
    return { exitCode: 0, stdout: JSON.stringify(out), stderr: '' };
  }

  return { exitCode: 0, stdout: '{}', stderr: '' };
}

/**
 * Process an Antigravity hook event end-to-end (testable without spawning a subprocess).
 * @param {string} eventName
 * @param {object} payload
 * @param {object} [options]
 * @returns {Promise<{ exitCode: number, stdout: string, stderr: string }>}
 */
async function handleAntigravityPayload(eventName, payload, options = {}) {
  const resolvedEvent = eventName || 'PreInvocation';
  const normalized = normalizeAntigravityEvent(resolvedEvent, payload, options.env || process.env);
  const dispatchEvent = resolveDispatcher(options);
  const result = await dispatchEvent(normalized, options);
  return formatAntigravityResponse(resolvedEvent, payload, result);
}

function fallbackForEvent(eventName) {
  if (eventName === 'PreToolUse' || eventName === 'Stop') {
    return '{"decision":"allow"}';
  }
  return '{}';
}

if (require.main === module) {
  runHookCli((ev, payload) => handleAntigravityPayload(ev, payload), 'PreInvocation', fallbackForEvent);
}

module.exports = {
  formatAntigravityResponse,
  handleAntigravityPayload,
  mapAntigravityToolCall,
  normalizeAntigravityEvent,
  resolveBrainTranscriptPath,
};
