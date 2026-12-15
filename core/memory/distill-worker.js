'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const {
  resolveDataDir,
  ensureDir,
  atomicWriteFile,
  tryParseJson,
} = require('./paths');
const { isPrivateWorkspace } = require('./private-workspace');
const {
  redactSecretsStrict,
  packageDistillationInput,
  validateAndApplyDistillationOutput,
} = require('./phase2-bridge');

const RUNNER_PATH = path.join(__dirname, 'distill-worker-runner.js');
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_COOLDOWN_MS = 60000;
const DEFAULT_STALE_LOCK_MS = 300000; // 5 minutes
const DEFAULT_MAX_RETRIES = 3;
const DEFAULT_HTTP_MODEL = 'gpt-4o-mini';
const MAX_HTTP_RESPONSE_BYTES = 1024 * 1024; // 1MB response body cap
const STALE_EVICT_LOCK_MS = 10000;

function parseBoolFlag(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
  return null;
}

function parsePositiveInt(value, fallback, min = 0, max = 3600000) {
  if (value === undefined || value === null || value === '') return fallback;
  const num = Number(value);
  if (!Number.isFinite(num) || num < min) return fallback;
  return Math.min(Math.floor(num), max);
}

function getWorkerConfigPaths(env = process.env) {
  const dataDir = resolveDataDir(env);
  return {
    primary: path.join(dataDir, 'worker-config.json'),
    secondary: path.join(dataDir, 'memory-config.json'),
  };
}

function getWorkerLockPath(env = process.env) {
  return path.join(resolveDataDir(env), 'worker', 'distill-worker.lock');
}

function getWorkerStatusPath(env = process.env) {
  return path.join(resolveDataDir(env), 'worker', 'distill-worker-status.json');
}

/**
 * Resolve worker configuration from local config files + environment overrides.
 * Default is ALWAYS disabled (`enabled: false`) unless explicitly enabled.
 */
function resolveWorkerConfig({ env = process.env, configOverride } = {}) {
  const e = env || process.env;
  let fileConfig = {};
  const { primary, secondary } = getWorkerConfigPaths(e);

  if (fs.existsSync(secondary)) {
    const parsed = tryParseJson(fs.readFileSync(secondary, 'utf8'));
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      const sub = parsed.value.distillWorker || parsed.value.worker || {};
      if (sub && typeof sub === 'object') {
        fileConfig = { ...fileConfig, ...sub };
      }
    }
  }
  if (fs.existsSync(primary)) {
    const parsed = tryParseJson(fs.readFileSync(primary, 'utf8'));
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      fileConfig = { ...fileConfig, ...parsed.value };
    }
  }
  if (configOverride && typeof configOverride === 'object') {
    fileConfig = { ...fileConfig, ...configOverride };
  }

  const envEnabled =
    parseBoolFlag(e.HARNESS_DISTILL_WORKER) ??
    parseBoolFlag(e.HARNESS_DISTILL_WORKER_ENABLED);
  const fileEnabled = parseBoolFlag(fileConfig.enabled);
  const enabled = envEnabled !== null ? envEnabled : (fileEnabled === true);

  const rawDriver = (e.HARNESS_DISTILL_DRIVER || fileConfig.driver || 'http').trim().toLowerCase();
  const driver = rawDriver || 'http';

  const httpFile = (fileConfig.http && typeof fileConfig.http === 'object') ? fileConfig.http : {};
  const httpConfig = {
    baseUrl: String(e.HARNESS_DISTILL_HTTP_BASE_URL || httpFile.baseUrl || fileConfig.baseUrl || '').trim(),
    apiKey: String(e.HARNESS_DISTILL_HTTP_API_KEY || httpFile.apiKey || fileConfig.apiKey || '').trim(),
    model: String(e.HARNESS_DISTILL_HTTP_MODEL || httpFile.model || fileConfig.model || DEFAULT_HTTP_MODEL).trim() || DEFAULT_HTTP_MODEL,
  };

  let commandConfig = { template: '', executable: '', args: [] };
  const rawEnvCommand = typeof e.HARNESS_DISTILL_COMMAND === 'string' ? e.HARNESS_DISTILL_COMMAND.trim() : '';
  if (rawEnvCommand) {
    commandConfig.template = rawEnvCommand;
  } else if (typeof fileConfig.command === 'string' && fileConfig.command.trim()) {
    commandConfig.template = fileConfig.command.trim();
  } else if (Array.isArray(fileConfig.command) && fileConfig.command.length > 0) {
    commandConfig.executable = String(fileConfig.command[0]);
    commandConfig.args = fileConfig.command.slice(1).map(String);
  } else if (fileConfig.command && typeof fileConfig.command === 'object') {
    commandConfig = {
      template: String(fileConfig.command.template || '').trim(),
      executable: String(fileConfig.command.executable || '').trim(),
      args: Array.isArray(fileConfig.command.args) ? fileConfig.command.args.map(String) : [],
    };
  } else if (typeof fileConfig.commandTemplate === 'string' && fileConfig.commandTemplate.trim()) {
    commandConfig.template = fileConfig.commandTemplate.trim();
  }

  const timeoutMs = parsePositiveInt(
    e.HARNESS_DISTILL_TIMEOUT_MS ?? fileConfig.timeoutMs,
    DEFAULT_TIMEOUT_MS,
    50,
    300000
  );
  const cooldownMs = parsePositiveInt(
    e.HARNESS_DISTILL_COOLDOWN_MS ?? fileConfig.cooldownMs,
    DEFAULT_COOLDOWN_MS,
    0,
    86400000
  );
  const staleLockMs = parsePositiveInt(
    e.HARNESS_DISTILL_STALE_LOCK_MS ?? fileConfig.staleLockMs,
    DEFAULT_STALE_LOCK_MS,
    100,
    86400000
  );
  const maxRetries = parsePositiveInt(
    e.HARNESS_DISTILL_MAX_RETRIES ?? fileConfig.maxRetries,
    DEFAULT_MAX_RETRIES,
    1,
    20
  );

  return {
    enabled,
    driver,
    http: httpConfig,
    command: commandConfig,
    timeoutMs,
    cooldownMs,
    staleLockMs,
    maxRetries,
  };
}

function isRecursionGuarded(env = process.env) {
  const e = env || process.env;
  return (
    String(e.HARNESS_DISTILL_WORKER_ACTIVE || '').trim() === '1' ||
    String(e.HARNESS_DISABLE_DISTILL_WORKER || '').trim() === '1'
  );
}

function readWorkerStatusFile(env = process.env) {
  const statusPath = getWorkerStatusPath(env);
  if (!fs.existsSync(statusPath)) {
    return {
      status: 'idle',
      driver: null,
      lastRunAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      lastErrorCode: null,
      consecutiveFailures: 0,
      failedQueueFingerprint: null,
      totalRuns: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      lastSnapshotId: null,
      updatedAt: null,
    };
  }
  const parsed = tryParseJson(fs.readFileSync(statusPath, 'utf8'));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    return {
      status: 'idle',
      driver: null,
      lastRunAt: null,
      lastSuccessAt: null,
      lastErrorAt: null,
      lastError: null,
      lastErrorCode: null,
      consecutiveFailures: 0,
      failedQueueFingerprint: null,
      totalRuns: 0,
      totalSuccesses: 0,
      totalFailures: 0,
      lastSnapshotId: null,
      updatedAt: null,
    };
  }
  return parsed.value;
}

function writeWorkerStatusFile(statusObj, env = process.env) {
  const statusPath = getWorkerStatusPath(env);
  const safeObj = { ...statusObj };
  if (typeof safeObj.lastError === 'string' && safeObj.lastError) {
    safeObj.lastError = redactSecretsStrict(safeObj.lastError).text.slice(0, 500);
  }
  safeObj.updatedAt = new Date().toISOString();
  atomicWriteFile(statusPath, `${JSON.stringify(safeObj, null, 2)}\n`);
  return safeObj;
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === 'EPERM') return true;
    if (err && err.code !== 'ESRCH' && process.env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:distill-worker] pid check error for ${pid}: ${err.message}\n`);
    }
    return false;
  }
}

function inspectWorkerLock(lockPath, { staleLockMs = DEFAULT_STALE_LOCK_MS, nowMs = Date.now() } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(lockPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, stale: false, data: null };
    }
    throw err;
  }
  const parsed = tryParseJson(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    let stat;
    try {
      stat = fs.statSync(lockPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: false, stale: false, data: null };
      }
      throw err;
    }
    return {
      exists: true,
      stale: nowMs - stat.mtimeMs >= staleLockMs,
      data: null,
    };
  }
  const data = parsed.value;
  const startedMs = Number.isFinite(data.startedAtMs)
    ? data.startedAtMs
    : (data.startedAt ? Date.parse(data.startedAt) : 0);
  const ageMs = nowMs - (Number.isFinite(startedMs) ? startedMs : 0);
  const timedOut = ageMs >= staleLockMs;
  const deadPid = Number.isInteger(data.pid) && !isPidAlive(data.pid);
  return {
    exists: true,
    stale: timedOut || deadPid,
    timedOut,
    deadPid,
    data,
  };
}

function tryEvictStaleLock(lockPath, { staleLockMs, nowMs }) {
  const evictPath = `${lockPath}.evict`;
  let evictFd = null;
  try {
    evictFd = fs.openSync(evictPath, 'wx');
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      try {
        const st = fs.statSync(evictPath);
        if (nowMs - st.mtimeMs >= STALE_EVICT_LOCK_MS) {
          fs.unlinkSync(evictPath);
        }
      } catch (statErr) {
        if (statErr && statErr.code !== 'ENOENT' && process.env.HARNESS_DEBUG === '1') {
          process.stderr.write(`[harness:distill-worker] evict lock check failed: ${statErr.message}\n`);
        }
      }
      return false;
    }
    return false;
  }

  try {
    // Re-inspect under the exclusive eviction lock so we never unlink a freshly acquired live lock.
    const recheck = inspectWorkerLock(lockPath, { staleLockMs, nowMs });
    if (!recheck.exists) {
      return true;
    }
    if (!recheck.stale) {
      return false;
    }
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (unlinkErr) {
      return Boolean(unlinkErr && unlinkErr.code === 'ENOENT');
    }
  } finally {
    try {
      fs.closeSync(evictFd);
    } catch (closeErr) {
      if (process.env.HARNESS_DEBUG === '1') {
        process.stderr.write(`[harness:distill-worker] evict fd close failed: ${closeErr.message}\n`);
      }
    }
    try {
      fs.unlinkSync(evictPath);
    } catch (unlinkErr) {
      if (unlinkErr && unlinkErr.code !== 'ENOENT' && process.env.HARNESS_DEBUG === '1') {
        process.stderr.write(`[harness:distill-worker] evict lock cleanup failed: ${unlinkErr.message}\n`);
      }
    }
  }
}

function acquireWorkerLock(lockPath, { staleLockMs = DEFAULT_STALE_LOCK_MS, nowMs = Date.now() } = {}) {
  ensureDir(path.dirname(lockPath));
  const token = crypto.randomBytes(6).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    token,
    startedAt: new Date(nowMs).toISOString(),
    startedAtMs: nowMs,
  });

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(fd, `${payload}\n`, 'utf8');
      } finally {
        fs.closeSync(fd);
      }
      return { acquired: true, token };
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        throw err;
      }
      const info = inspectWorkerLock(lockPath, { staleLockMs, nowMs });
      if (!info.exists && attempt === 0) {
        continue;
      }
      if (info.exists && info.stale && attempt === 0) {
        if (tryEvictStaleLock(lockPath, { staleLockMs, nowMs })) {
          continue;
        }
      }
      return { acquired: false, reason: 'locked', holder: info.data };
    }
  }
  return { acquired: false, reason: 'locked', holder: null };
}

function releaseWorkerLock(lockPath, token) {
  try {
    if (!fs.existsSync(lockPath)) return;
    if (token) {
      const parsed = tryParseJson(fs.readFileSync(lockPath, 'utf8'));
      if (!parsed.ok || !parsed.value || parsed.value.token !== token) {
        return;
      }
    }
    fs.unlinkSync(lockPath);
  } catch (err) {
    if (err && err.code !== 'ENOENT' && process.env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:distill-worker] failed to release worker lock ${lockPath}: ${err.message}\n`);
    }
  }
}

function sanitizeErrorSummary(rawMessage, apiKey = '') {
  let msg = String(rawMessage || 'Unknown worker error');
  if (apiKey && apiKey.length >= 4) {
    msg = msg.split(apiKey).join('[REDACTED:api_key]');
  }
  return redactSecretsStrict(msg).text.replace(/\s+/g, ' ').trim().slice(0, 400);
}

/**
 * Build child process env with mandatory non-overridable hook-off and anti-recursion markers.
 */
function buildAntiRecursionEnv(baseEnv = process.env) {
  return {
    ...(baseEnv || process.env),
    HARNESS_HOOK_PROFILE: 'off',
    HARNESS_DISTILL_WORKER: '0',
    HARNESS_DISTILL_WORKER_ENABLED: '0',
    HARNESS_DISTILL_WORKER_ACTIVE: '1',
    HARNESS_DISABLE_DISTILL_WORKER: '1',
  };
}

/**
 * Tokenize a command template string supporting single/double quotes without shell evaluation.
 */
function tokenizeCommandTemplate(template, platform = process.platform) {
  const tokens = [];
  let current = '';
  let quote = null;
  let escaped = false;
  const isWin = platform === 'win32';
  const str = String(template || '').trim();

  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      if (isWin) {
        const next = str[i + 1];
        if (next === '"') {
          escaped = true;
          continue;
        }
        current += ch;
        continue;
      }
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) {
    tokens.push(current);
  }
  return tokens;
}

function expandCommandPlaceholders(value, vars) {
  const promptFile = String((vars && vars.promptFile) || '');
  const cwd = String((vars && vars.cwd) || '');
  return String(value || '')
    .replace(/\{\{promptFile\}\}/g, () => promptFile)
    .replace(/\{\{inputFile\}\}/g, () => promptFile)
    .replace(/\{\{cwd\}\}/g, () => cwd);
}

/**
 * Headless CLI command driver with mandatory hook-off & anti-recursion env injection.
 * Passes packaged distillation prompt both via `{{promptFile}}` temp file and child `stdin`.
 */
async function runCommandDriver(inputPackage, config, options = {}) {
  const cwd = options.cwd || process.cwd();
  const baseEnv = options.env || process.env;
  const spawnImpl = options.spawnImpl || spawn;
  const cmdCfg = config.command || {};

  let executable = cmdCfg.executable || '';
  let args = Array.isArray(cmdCfg.args) ? [...cmdCfg.args] : [];
  if (!executable && cmdCfg.template) {
    const tokens = tokenizeCommandTemplate(cmdCfg.template);
    if (tokens.length > 0) {
      executable = tokens[0];
      args = tokens.slice(1);
    }
  }

  if (!executable) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      error: 'Command driver requires a command template (HARNESS_DISTILL_COMMAND or worker-config.json command)',
    };
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-distill-cmd-'));
  const promptFile = path.join(tmpDir, 'prompt.txt');
  fs.writeFileSync(promptFile, String(inputPackage.promptText || ''), { encoding: 'utf8', mode: 0o600 });

  const vars = { promptFile, cwd };
  const resolvedExecutable = expandCommandPlaceholders(executable, vars);
  const resolvedArgs = args.map((a) => expandCommandPlaceholders(a, vars));
  const childEnv = buildAntiRecursionEnv(baseEnv);

  const MAX_OUTPUT_BYTES = 1024 * 1024; // 1MB safety cap

  try {
    return await new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let timer = null;
      let killTimer = null;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (killTimer) clearTimeout(killTimer);
        resolve(result);
      };

      let child;
      try {
        child = spawnImpl(resolvedExecutable, resolvedArgs, {
          cwd,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (err) {
        const msg = sanitizeErrorSummary(`Failed to spawn command driver: ${err && err.message ? err.message : String(err)}`);
        if (baseEnv && baseEnv.HARNESS_DEBUG === '1') {
          process.stderr.write(`[harness:distill-worker] ${msg}\n`);
        }
        finish({
          ok: false,
          code: 'COMMAND_SPAWN_ERROR',
          error: msg,
        });
        return;
      }

      timer = setTimeout(() => {
        timedOut = true;
        try {
          child.kill('SIGTERM');
        } catch (killErr) {
          if (baseEnv && baseEnv.HARNESS_DEBUG === '1') {
            process.stderr.write(`[harness:distill-worker] SIGTERM failed: ${killErr && killErr.message ? killErr.message : String(killErr)}\n`);
          }
        }
        killTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch (killErr2) {
            if (baseEnv && baseEnv.HARNESS_DEBUG === '1') {
              process.stderr.write(`[harness:distill-worker] SIGKILL failed: ${killErr2 && killErr2.message ? killErr2.message : String(killErr2)}\n`);
            }
          }
          finish({
            ok: false,
            code: 'COMMAND_TIMEOUT',
            error: `Command driver timed out after ${config.timeoutMs}ms`,
          });
        }, 100);
        if (killTimer.unref) killTimer.unref();
      }, config.timeoutMs);
      if (timer.unref) timer.unref();

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (chunk) => {
          if (stdout.length < MAX_OUTPUT_BYTES) {
            stdout += chunk.slice(0, MAX_OUTPUT_BYTES - stdout.length);
          }
        });
      }

      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (chunk) => {
          if (stderr.length < 16384) {
            stderr += chunk.slice(0, 16384 - stderr.length);
          }
        });
      }

      child.on('error', (err) => {
        finish({
          ok: false,
          code: 'COMMAND_SPAWN_ERROR',
          error: sanitizeErrorSummary(`Command driver process error: ${err && err.message ? err.message : String(err)}`),
        });
      });

      child.on('close', (code, signal) => {
        if (timedOut) {
          finish({
            ok: false,
            code: 'COMMAND_TIMEOUT',
            error: `Command driver timed out after ${config.timeoutMs}ms`,
          });
          return;
        }
        if (code !== 0) {
          const detail = stderr.trim() || `exit code ${code}${signal ? ` (signal ${signal})` : ''}`;
          finish({
            ok: false,
            code: 'COMMAND_EXIT_NONZERO',
            exitCode: code,
            error: sanitizeErrorSummary(`Command driver exited non-zero (${code}): ${detail}`),
          });
          return;
        }
        if (!stdout.trim()) {
          finish({
            ok: false,
            code: 'COMMAND_EMPTY_OUTPUT',
            error: 'Command driver returned empty stdout',
          });
          return;
        }
        finish({ ok: true, rawOutput: stdout });
      });

      if (child.stdin) {
        child.stdin.on('error', () => {
          // Ignore EPIPE if child closes stdin early
        });
        child.stdin.end(String(inputPackage.promptText || ''), 'utf8');
      }
    });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function readResponseTextBounded(response, maxBytes = MAX_HTTP_RESPONSE_BYTES) {
  if (response && response.headers && typeof response.headers.get === 'function') {
    const rawLen = response.headers.get('content-length');
    const declaredLen = rawLen !== null ? Number(rawLen) : NaN;
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      if (response.body && typeof response.body.cancel === 'function') {
        await response.body.cancel().catch((cancelErr) => {
          if (process.env.HARNESS_DEBUG === '1') {
            process.stderr.write(`[harness:distill-worker] response cancel failed: ${cancelErr.message}\n`);
          }
        });
      }
      return { ok: false, code: 'RESPONSE_TOO_LARGE', error: `HTTP response exceeded ${maxBytes} byte limit (content-length=${declaredLen})` };
    }
  }

  if (response && response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          const buf = value instanceof Uint8Array ? value : Buffer.from(value);
          totalBytes += buf.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel().catch((cancelErr) => {
              if (process.env.HARNESS_DEBUG === '1') {
                process.stderr.write(`[harness:distill-worker] stream cancel failed: ${cancelErr.message}\n`);
              }
            });
            return { ok: false, code: 'RESPONSE_TOO_LARGE', error: `HTTP response body exceeded ${maxBytes} byte limit` };
          }
          chunks.push(buf);
        }
      }
    } finally {
      if (typeof reader.releaseLock === 'function') {
        reader.releaseLock();
      }
    }
    return { ok: true, text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8') };
  }

  const text = typeof response.text === 'function' ? await response.text() : '';
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, code: 'RESPONSE_TOO_LARGE', error: `HTTP response body exceeded ${maxBytes} byte limit` };
  }
  return { ok: true, text };
}

/**
 * OpenAI-compatible HTTP driver using Node 20+ native `fetch` (zero external npm dependencies).
 * Works with OpenAI-compatible cloud APIs and local Ollama (`http://127.0.0.1:11434/v1`).
 */
async function runHttpDriver(inputPackage, config, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      code: 'FETCH_UNAVAILABLE',
      error: 'Native fetch is unavailable in this Node runtime (requires Node >= 20)',
    };
  }

  const baseUrl = config.http && config.http.baseUrl ? config.http.baseUrl.trim() : '';
  if (!baseUrl) {
    return {
      ok: false,
      code: 'INVALID_CONFIG',
      error: 'HTTP driver requires baseUrl (HARNESS_DISTILL_HTTP_BASE_URL or worker-config.json http.baseUrl)',
    };
  }

  const endpoint = /\/chat\/completions\/?$/i.test(baseUrl)
    ? baseUrl.replace(/\/+$/, '')
    : `${baseUrl.replace(/\/+$/, '')}/chat/completions`;
  const apiKey = config.http.apiKey || '';
  const model = config.http.model || DEFAULT_HTTP_MODEL;

  const headers = {
    'content-type': 'application/json',
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }

  const body = JSON.stringify({
    model,
    temperature: 0.1,
    messages: [
      {
        role: 'system',
        content:
          'You are Boring Harness memory distiller. Return ONLY a valid JSON object matching the requested schema. Never output secrets or overwrite Pinned Memory.',
      },
      {
        role: 'user',
        content: inputPackage.promptText,
      },
    ],
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);

  try {
    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
    });

    if (!response.ok) {
      let errBody = '';
      try {
        const errRead = await readResponseTextBounded(response, 16384);
        errBody = errRead.ok ? errRead.text.slice(0, 200) : '';
      } catch (readErr) {
        if (process.env.HARNESS_DEBUG === '1') {
          process.stderr.write(`[harness:distill-worker] failed to read HTTP error body: ${readErr && readErr.message ? readErr.message : String(readErr)}\n`);
        }
        errBody = '';
      }
      return {
        ok: false,
        code: `HTTP_${response.status}`,
        status: response.status,
        error: sanitizeErrorSummary(`HTTP ${response.status} from distillation endpoint${errBody ? `: ${errBody}` : ''}`, apiKey),
      };
    }

    const bodyRead = await readResponseTextBounded(response, MAX_HTTP_RESPONSE_BYTES);
    if (!bodyRead.ok) {
      return {
        ok: false,
        code: bodyRead.code,
        error: sanitizeErrorSummary(bodyRead.error, apiKey),
      };
    }
    const rawText = bodyRead.text;
    const parsed = tryParseJson(rawText);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
      return {
        ok: false,
        code: 'INVALID_HTTP_JSON',
        error: sanitizeErrorSummary(`Invalid JSON response from HTTP endpoint: ${parsed.error || 'not an object'}`, apiKey),
      };
    }

    const content =
      parsed.value.choices &&
      Array.isArray(parsed.value.choices) &&
      parsed.value.choices[0] &&
      parsed.value.choices[0].message &&
      typeof parsed.value.choices[0].message.content === 'string'
        ? parsed.value.choices[0].message.content
        : (typeof parsed.value.message?.content === 'string' ? parsed.value.message.content : '');

    if (!content.trim()) {
      return {
        ok: false,
        code: 'EMPTY_RESPONSE',
        error: 'HTTP distillation endpoint returned empty content',
      };
    }

    return { ok: true, rawOutput: content };
  } catch (err) {
    const isAbort = err && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
    return {
      ok: false,
      code: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
      error: sanitizeErrorSummary(
        isAbort
          ? `HTTP distillation request timed out after ${config.timeoutMs}ms`
          : `HTTP distillation request failed: ${err && err.message ? err.message : String(err)}`,
        apiKey
      ),
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Execute one background distillation cycle safely.
 * Always fails silently on network/HTTP/timeout/schema/secret errors without mutating existing memory files.
 */
async function runDistillWorker({
  cwd = process.cwd(),
  env = process.env,
  configOverride,
  pipeline,
  fetchImpl,
  nowMs = Date.now(),
  allowRunnerEntry = false,
} = {}) {
  if (!allowRunnerEntry && isRecursionGuarded(env)) {
    return { ok: true, skipped: true, reason: 'recursion-guard' };
  }

  if (isPrivateWorkspace(cwd, { env }).isPrivate) {
    return { ok: true, skipped: true, reason: 'private-workspace' };
  }

  const config = resolveWorkerConfig({ env, configOverride });
  if (!config.enabled) {
    return { ok: true, skipped: true, reason: 'disabled' };
  }

  const lockPath = getWorkerLockPath(env);
  const runAtIso = new Date(nowMs).toISOString();
  let lock = null;
  let prevStatus = {};
  let pkg = null;
  try {
    lock = acquireWorkerLock(lockPath, { staleLockMs: config.staleLockMs, nowMs });
    if (!lock.acquired) {
      return { ok: true, skipped: true, reason: 'locked' };
    }

    pkg = packageDistillationInput({ cwd, env, pipeline });
    if (!pkg || !pkg.hasPending) {
      return { ok: true, skipped: true, reason: 'no-pending-queue' };
    }

    prevStatus = readWorkerStatusFile(env);

    // Cooldown check (strictly inside locked critical section to eliminate TOCTOU)
    if (config.cooldownMs > 0 && prevStatus.lastRunAt) {
      const lastMs = Date.parse(prevStatus.lastRunAt);
      if (Number.isFinite(lastMs) && nowMs - lastMs < config.cooldownMs) {
        return { ok: true, skipped: true, reason: 'cooldown' };
      }
    }

    // Max retries cap check for identical failing queue (strictly inside locked critical section)
    if (
      prevStatus.consecutiveFailures >= config.maxRetries &&
      prevStatus.failedQueueFingerprint &&
      prevStatus.failedQueueFingerprint === pkg.queueFingerprint
    ) {
      return { ok: true, skipped: true, reason: 'max-retries-exceeded' };
    }
    let driverResult;
    if (config.driver === 'http') {
      driverResult = await runHttpDriver(pkg, config, { fetchImpl });
    } else if (config.driver === 'command') {
      driverResult = await runCommandDriver(pkg, config, { cwd, env });
    } else {
      driverResult = {
        ok: false,
        code: 'UNSUPPORTED_DRIVER',
        error: `Unsupported distillation worker driver "${config.driver}"`,
      };
    }

    if (!driverResult.ok) {
      const nextFailures = (prevStatus.consecutiveFailures || 0) + 1;
      const safeError = sanitizeErrorSummary(driverResult.error, config.http.apiKey);
      writeWorkerStatusFile(
        {
          ...prevStatus,
          status: 'error',
          driver: config.driver,
          lastRunAt: runAtIso,
          lastErrorAt: runAtIso,
          lastError: safeError,
          lastErrorCode: driverResult.code || 'DRIVER_ERROR',
          consecutiveFailures: nextFailures,
          failedQueueFingerprint: pkg ? pkg.queueFingerprint : (prevStatus.failedQueueFingerprint || null),
          totalRuns: (prevStatus.totalRuns || 0) + 1,
          totalFailures: (prevStatus.totalFailures || 0) + 1,
        },
        env
      );
      return {
        ok: false,
        silent: true,
        code: driverResult.code || 'DRIVER_ERROR',
        error: safeError,
        consecutiveFailures: nextFailures,
      };
    }

    const applyResult = validateAndApplyDistillationOutput(driverResult.rawOutput, {
      cwd,
      env,
      pipeline,
      source: `distill-worker:${config.driver}`,
      processedSessions: Array.isArray(pkg.packagedSessions) ? pkg.packagedSessions : null,
      processedSessionIds: pkg.pendingSessions.map((s) => s.id),
      processedSessionFiles: Array.isArray(pkg.packagedSnapshotFiles) ? pkg.packagedSnapshotFiles : [],
    });

    if (!applyResult.ok) {
      const nextFailures = (prevStatus.consecutiveFailures || 0) + 1;
      const safeError = sanitizeErrorSummary(applyResult.error, config.http.apiKey);
      writeWorkerStatusFile(
        {
          ...prevStatus,
          status: 'error',
          driver: config.driver,
          lastRunAt: runAtIso,
          lastErrorAt: runAtIso,
          lastError: safeError,
          lastErrorCode: applyResult.code || 'VALIDATION_ERROR',
          consecutiveFailures: nextFailures,
          failedQueueFingerprint: pkg ? pkg.queueFingerprint : (prevStatus.failedQueueFingerprint || null),
          totalRuns: (prevStatus.totalRuns || 0) + 1,
          totalFailures: (prevStatus.totalFailures || 0) + 1,
        },
        env
      );
      return {
        ok: false,
        silent: true,
        code: applyResult.code || 'VALIDATION_ERROR',
        error: safeError,
        consecutiveFailures: nextFailures,
      };
    }

    writeWorkerStatusFile(
      {
        ...prevStatus,
        status: 'ok',
        driver: config.driver,
        lastRunAt: runAtIso,
        lastSuccessAt: runAtIso,
        lastError: null,
        lastErrorCode: null,
        consecutiveFailures: 0,
        failedQueueFingerprint: null,
        totalRuns: (prevStatus.totalRuns || 0) + 1,
        totalSuccesses: (prevStatus.totalSuccesses || 0) + 1,
        lastSnapshotId: applyResult.snapshotId || null,
      },
      env
    );

    return {
      ok: true,
      skipped: false,
      driver: config.driver,
      applied: applyResult,
    };
  } catch (err) {
    const nextFailures = (prevStatus.consecutiveFailures || 0) + 1;
    const safeError = sanitizeErrorSummary(err && err.message ? err.message : String(err), config.http.apiKey);
    try {
      writeWorkerStatusFile(
        {
          ...prevStatus,
          status: 'error',
          driver: config.driver,
          lastRunAt: runAtIso,
          lastErrorAt: runAtIso,
          lastError: safeError,
          lastErrorCode: 'UNEXPECTED_ERROR',
          consecutiveFailures: nextFailures,
          failedQueueFingerprint: pkg ? pkg.queueFingerprint : (prevStatus.failedQueueFingerprint || null),
          totalRuns: (prevStatus.totalRuns || 0) + 1,
          totalFailures: (prevStatus.totalFailures || 0) + 1,
        },
        env
      );
    } catch (statusErr) {
      if (env && env.HARNESS_DEBUG === '1') {
        process.stderr.write(`[harness:distill-worker] failed to persist worker status: ${statusErr && statusErr.message ? statusErr.message : String(statusErr)}\n`);
      }
    }
    return {
      ok: false,
      silent: true,
      code: 'UNEXPECTED_ERROR',
      error: safeError,
    };
  } finally {
    if (lock && lock.acquired) {
      releaseWorkerLock(lockPath, lock.token);
    }
  }
}

/**
 * Synchronous, non-blocking launcher invoked by `Stop` hook.
 * Returns immediately; spawns a detached child process ONLY when explicitly enabled
 * and pending queue exists and lock/cooldown/retry guards allow execution.
 */
function spawnDistillWorkerIfNeeded({
  cwd = process.cwd(),
  env = process.env,
  configOverride,
  pipeline,
  spawnImpl = spawn,
  nowMs = Date.now(),
} = {}) {
  if (isRecursionGuarded(env)) {
    return { spawned: false, reason: 'recursion-guard' };
  }

  if (isPrivateWorkspace(cwd, { env }).isPrivate) {
    return { spawned: false, reason: 'private-workspace' };
  }

  const config = resolveWorkerConfig({ env, configOverride });
  if (!config.enabled) {
    return { spawned: false, reason: 'disabled' };
  }

  const pkg = packageDistillationInput({ cwd, env, pipeline });
  if (!pkg || !pkg.hasPending) {
    return { spawned: false, reason: 'no-pending-queue' };
  }

  const status = readWorkerStatusFile(env);
  if (config.cooldownMs > 0 && status.lastRunAt) {
    const lastMs = Date.parse(status.lastRunAt);
    if (Number.isFinite(lastMs) && nowMs - lastMs < config.cooldownMs) {
      return { spawned: false, reason: 'cooldown' };
    }
  }
  if (
    status.consecutiveFailures >= config.maxRetries &&
    status.failedQueueFingerprint &&
    status.failedQueueFingerprint === pkg.queueFingerprint
  ) {
    return { spawned: false, reason: 'max-retries-exceeded' };
  }

  const lockInfo = inspectWorkerLock(getWorkerLockPath(env), {
    staleLockMs: config.staleLockMs,
    nowMs,
  });
  if (lockInfo.exists && !lockInfo.stale) {
    return { spawned: false, reason: 'locked' };
  }

  const childEnv = {
    ...(env || process.env),
    HARNESS_HOOK_PROFILE: 'off',
    HARNESS_DISTILL_WORKER_ACTIVE: '1',
    HARNESS_DISABLE_DISTILL_WORKER: '1',
  };

  try {
    const child = spawnImpl(process.execPath, [RUNNER_PATH, '--cwd', cwd], {
      cwd,
      env: childEnv,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    if (child && typeof child.unref === 'function') {
      child.unref();
    }
    return { spawned: true, pid: child ? child.pid : null, driver: config.driver };
  } catch (err) {
    return {
      spawned: false,
      reason: 'spawn-error',
      error: sanitizeErrorSummary(err && err.message ? err.message : String(err)),
    };
  }
}

/**
 * Read-only diagnostic summary for `hud` and `doctor` (both human text and JSON).
 */
function getDistillWorkerStatus({ env = process.env, nowMs = Date.now() } = {}) {
  const config = resolveWorkerConfig({ env });
  const persisted = readWorkerStatusFile(env);
  const lockInfo = inspectWorkerLock(getWorkerLockPath(env), {
    staleLockMs: config.staleLockMs,
    nowMs,
  });

  return {
    enabled: config.enabled,
    driver: config.driver,
    status: config.enabled ? (persisted.status || 'idle') : 'disabled',
    locked: Boolean(lockInfo.exists && !lockInfo.stale),
    staleLockPresent: Boolean(lockInfo.exists && lockInfo.stale),
    lastRunAt: persisted.lastRunAt || null,
    lastSuccessAt: persisted.lastSuccessAt || null,
    lastErrorAt: persisted.lastErrorAt || null,
    lastError: persisted.lastError ? redactSecretsStrict(persisted.lastError).text : null,
    lastErrorCode: persisted.lastErrorCode || null,
    consecutiveFailures: persisted.consecutiveFailures || 0,
    maxRetries: config.maxRetries,
    cooldownMs: config.cooldownMs,
    totalRuns: persisted.totalRuns || 0,
    totalSuccesses: persisted.totalSuccesses || 0,
    totalFailures: persisted.totalFailures || 0,
    lastSnapshotId: persisted.lastSnapshotId || null,
  };
}

module.exports = {
  RUNNER_PATH,
  resolveWorkerConfig,
  isRecursionGuarded,
  getWorkerLockPath,
  getWorkerStatusPath,
  inspectWorkerLock,
  acquireWorkerLock,
  releaseWorkerLock,
  runHttpDriver,
  runCommandDriver,
  buildAntiRecursionEnv,
  tokenizeCommandTemplate,
  runDistillWorker,
  spawnDistillWorkerIfNeeded,
  getDistillWorkerStatus,
  sanitizeErrorSummary,
};
