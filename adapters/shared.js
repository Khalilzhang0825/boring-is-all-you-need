'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { CLI_PREFIX } = require('../core/constants');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Normalize line endings to LF so Windows CRLF checkouts do not trigger spurious rule diffs.
 * @param {string} text
 * @returns {string}
 */
function normalizeLineEndings(text) {
  return String(text || '').replace(/\r\n/g, '\n');
}

/**
 * Convert Windows backslashes to POSIX forward slashes for hook command paths
 * so Node, cmd.exe, PowerShell, and Git Bash handle them uniformly.
 * @param {string} filePath
 * @returns {string}
 */
function toPosixCommandPath(filePath) {
  return String(filePath || '').replace(/\\/g, '/');
}

/**
 * Resolve the core global rules markdown file path.
 * Supports built-in languages ('en', 'zh-CN'/'zh') or an explicit custom file path,
 * falling back to HARNESS_RULES_FILE / HARNESS_RULES_LANG environment variables.
 * @param {string} [repoRoot]
 * @param {string} [rulesOpt]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function getCoreRulesPath(repoRoot = REPO_ROOT, rulesOpt = '', env = process.env) {
  const e = env || process.env;
  const spec = String(rulesOpt || e.HARNESS_RULES_FILE || e.HARNESS_RULES_LANG || '').trim();
  if (!spec || spec.toLowerCase() === 'en' || spec.toLowerCase() === 'default') {
    return path.join(repoRoot, 'core', 'rules', 'global.core.md');
  }
  if (spec.toLowerCase() === 'zh' || spec.toLowerCase() === 'zh-cn') {
    return path.join(repoRoot, 'core', 'rules', 'global.zh-CN.md');
  }
  return path.resolve(spec);
}

/**
 * Read resolved global core rules markdown with contextual error reporting.
 * @param {string} [repoRoot]
 * @param {string} [rulesOpt]
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function readCoreRules(repoRoot = REPO_ROOT, rulesOpt = '', env = process.env) {
  const rulesPath = getCoreRulesPath(repoRoot, rulesOpt, env);
  try {
    return normalizeLineEndings(fs.readFileSync(rulesPath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to read core global rules at ${rulesPath}: ${err.message}`);
  }
}

/**
 * Read and parse a JSON file if it exists; throw with file path on invalid JSON.
 * @param {string} filePath
 * @returns {{ exists: boolean, data: any, raw: string | null }}
 */
function readJsonIfExists(filePath) {
  if (!fs.existsSync(filePath)) {
    return { exists: false, data: null, raw: null };
  }
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read JSON file ${filePath}: ${err.message}`);
  }
  try {
    return { exists: true, data: JSON.parse(raw), raw };
  } catch (err) {
    throw new Error(`Invalid JSON in ${filePath}: ${err.message}`);
  }
}

/**
 * Atomically write UTF-8 content to targetPath using a sibling temp file and rename.
 * @param {string} targetPath
 * @param {string} content
 * @param {number} [mode]
 */
function writeFileAtomic(targetPath, content, mode) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${nonce}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    if (typeof mode === 'number' && process.platform !== 'win32') {
      fs.chmodSync(tmpPath, mode);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch (cleanupErr) {
      throw new Error(
        `Failed atomic write to ${targetPath} (${err.message}); cleanup also failed: ${cleanupErr.message}`
      );
    }
    throw new Error(`Failed atomic write to ${targetPath}: ${err.message}`);
  }
}

/**
 * Read all text from stdin stream and parse JSON (returns {} on empty stdin, null on malformed JSON).
 * @param {NodeJS.ReadableStream} [stream]
 * @returns {Promise<object | null>}
 */
async function readStdinJson(stream = process.stdin) {
  if (stream === process.stdin && process.stdin.isTTY) {
    return {};
  }
  const chunks = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    return {};
  }
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    process.stderr.write(`${CLI_PREFIX} Invalid hook stdin JSON: ${err.message}\n`);
    return null;
  }
}

/**
 * Merge non-blocking additionalContext and warnings into one deduplicated text block.
 * @param {{ additionalContext?: string, warnings?: string[] } | null | undefined} result
 * @returns {string}
 */
function mergeOutputText(result) {
  if (!result || typeof result !== 'object') {
    return '';
  }
  const blocks = [];
  const seen = new Set();

  const pushUnique = (text) => {
    const trimmed = String(text || '').trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    blocks.push(trimmed);
  };

  if (typeof result.additionalContext === 'string') {
    pushUnique(result.additionalContext);
  }
  if (Array.isArray(result.warnings)) {
    for (const warning of result.warnings) {
      pushUnique(warning);
    }
  }
  return blocks.join('\n\n');
}

/**
 * Resolve dispatchEvent either from injected test options or core/hooks/dispatcher.
 * @param {object} [options]
 * @returns {Function}
 */
function resolveDispatcher(options = {}) {
  if (options && typeof options.dispatchEvent === 'function') {
    return options.dispatchEvent;
  }
  const { dispatchEvent } = require(path.join(REPO_ROOT, 'core', 'hooks', 'dispatcher'));
  return dispatchEvent;
}

/**
 * Resolve optional --event <Name> / --event=<Name> or positional CLI event argument.
 * @param {string[]} [argv]
 * @returns {string}
 */
function parseHookEventArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--event' && argv[i + 1] && !argv[i + 1].startsWith('-')) {
      return argv[i + 1];
    }
    if (arg.startsWith('--event=')) {
      return arg.slice('--event='.length);
    }
  }
  const positional = argv.find((arg) => arg && !arg.startsWith('-'));
  return positional || '';
}

/**
 * Shared CLI entrypoint runner for host hook-entry scripts.
 * @param {(eventName: string, payload: object) => Promise<{ exitCode: number, stdout: string, stderr: string }>} runHandler
 * @param {string} defaultEvent
 * @param {string | ((eventName: string) => string)} [fallbackStdout]
 */
async function runHookCli(runHandler, defaultEvent, fallbackStdout = '') {
  const eventName = parseHookEventArg();
  const resolveFallback = (ev) =>
    (typeof fallbackStdout === 'function' ? fallbackStdout(ev) : fallbackStdout);
  const payload = await readStdinJson();
  if (payload === null) {
    const fb = resolveFallback(eventName || defaultEvent);
    if (fb) process.stdout.write(`${fb}\n`);
    process.exitCode = 0;
    return;
  }
  const resolvedEvent = eventName || payload.hook_event_name || defaultEvent;
  try {
    const output = await runHandler(resolvedEvent, payload);
    if (output.stderr) {
      process.stderr.write(output.stderr.endsWith('\n') ? output.stderr : `${output.stderr}\n`);
    }
    if (output.stdout) {
      process.stdout.write(output.stdout.endsWith('\n') ? output.stdout : `${output.stdout}\n`);
    }
    process.exitCode = Number.isInteger(output.exitCode) ? output.exitCode : 0;
  } catch (err) {
    process.stderr.write(`${CLI_PREFIX} Hook execution error (${resolvedEvent}): ${err.message}\n`);
    const fb = resolveFallback(resolvedEvent);
    if (fb) process.stdout.write(`${fb}\n`);
    process.exitCode = 0;
  }
}

/**
 * Return recommended timeout (seconds) for a lifecycle hook event.
 * @param {string} eventName
 * @returns {number}
 */
function timeoutForEvent(eventName) {
  if (eventName === 'Stop') return 60;
  if (eventName === 'SessionStart' || eventName === 'PreCompact') return 15;
  return 10;
}

/**
 * Idempotently merge managed command hooks into a Claude/Codex hooks map while preserving existing user entries.
 * @param {object} existingHooks
 * @param {object} config
 * @param {string[]} config.events
 * @param {Set<string>} [config.matcherEvents]
 * @param {string} [config.matcherValue]
 * @param {(eventName: string) => string} config.buildCommand
 * @param {(eventName: string) => number} [config.timeoutForEvent]
 * @param {RegExp} config.managedPattern
 * @param {RegExp[]} [config.removePatterns]
 * @returns {object}
 */
function mergeHookMap(existingHooks, config) {
  const base = existingHooks && typeof existingHooks === 'object' && !Array.isArray(existingHooks)
    ? existingHooks
    : {};
  const removeList = Array.isArray(config.removePatterns) ? config.removePatterns : [];
  const matcherEvents = config.matcherEvents || new Set();
  const matcherValue = typeof config.matcherValue === 'string' ? config.matcherValue : '*';
  const resolveTimeout = typeof config.timeoutForEvent === 'function' ? config.timeoutForEvent : timeoutForEvent;
  const next = {};

  for (const [eventName, groups] of Object.entries(base)) {
    if (!Array.isArray(groups)) {
      next[eventName] = groups;
      continue;
    }
    const cleanedGroups = [];
    for (const group of groups) {
      if (!group || typeof group !== 'object' || !Array.isArray(group.hooks)) {
        cleanedGroups.push(group);
        continue;
      }
      const keptHooks = group.hooks.filter((hook) => {
        const cmd = hook && typeof hook.command === 'string' ? hook.command : '';
        if (config.managedPattern.test(cmd)) return false;
        return !removeList.some((re) => re.test(cmd));
      });
      if (keptHooks.length > 0) {
        cleanedGroups.push({ ...group, hooks: keptHooks });
      }
    }
    next[eventName] = cleanedGroups;
  }

  for (const eventName of config.events) {
    const current = Array.isArray(next[eventName]) ? next[eventName] : [];
    const entry = {
      type: 'command',
      command: config.buildCommand(eventName),
      timeout: resolveTimeout(eventName),
    };
    const group = matcherEvents.has(eventName)
      ? { matcher: matcherValue, hooks: [entry] }
      : { hooks: [entry] };
    next[eventName] = [...current, group];
  }

  return next;
}

module.exports = {
  REPO_ROOT,
  getCoreRulesPath,
  mergeHookMap,
  mergeOutputText,
  normalizeLineEndings,
  parseHookEventArg,
  readCoreRules,
  readJsonIfExists,
  readStdinJson,
  resolveDispatcher,
  runHookCli,
  timeoutForEvent,
  toPosixCommandPath,
  writeFileAtomic,
};
