'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'harness.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function hashDirectoryFiles(rootDir) {
  const result = {};
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const rel = path.relative(rootDir, full);
        result[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      }
    }
  }
  walk(rootDir);
  return result;
}

function seedPendingSession(dataDir, projectHash, sessionFileName = '2026-12-14-sess-1.md') {
  const sessionsDir = path.join(dataDir, 'sessions', projectHash);
  fs.mkdirSync(sessionsDir, { recursive: true });
  const content = [
    '# Session Snapshot',
    '- sessionId: sess-1',
    '- trigger: stop',
    '- timestamp: 2026-12-14T10:00:00.000Z',
    '',
    '## Recent User Messages',
    '- Remember I prefer concise Chinese explanations and pnpm.',
    '- Fixed race condition in payment webhook retries.',
  ].join('\n');
  fs.writeFileSync(path.join(sessionsDir, sessionFileName), content, 'utf8');
  return path.join(sessionsDir, sessionFileName);
}

function startMockHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        handler(req, res, body);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('Worker default OFF: Stop hook triggers zero worker spawns unless explicitly enabled; enabled Stop spawns detached non-blocking', () => {
  const { handleStop } = require(path.join(REPO_ROOT, 'core', 'hooks', 'lifecycle'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));
  const { spawnDistillWorkerIfNeeded } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));

  const tmpHome = makeTempDir('harness-worker-stop-home-');
  const tmpProject = makeTempDir('harness-worker-stop-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);
  const baseEnv = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: tmpDataDir };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash);

    // 1. Default OFF: zero spawn
    let spawnCalls = [];
    const fakeSpawn = (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return { pid: 99999, unref() { this.unrefCalled = true; } };
    };

    const offRes = spawnDistillWorkerIfNeeded({ cwd: tmpProject, env: baseEnv, spawnImpl: fakeSpawn });
    assert.equal(offRes.spawned, false);
    assert.equal(offRes.reason, 'disabled');
    assert.equal(spawnCalls.length, 0);

    // 2. Enabled via env + pending queue: spawns detached & unref'd immediately
    const enabledEnv = {
      ...baseEnv,
      HARNESS_DISTILL_WORKER: '1',
      HARNESS_DISTILL_DRIVER: 'http',
      HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:11434/v1',
    };
    const onRes = spawnDistillWorkerIfNeeded({ cwd: tmpProject, env: enabledEnv, spawnImpl: fakeSpawn });
    assert.equal(onRes.spawned, true);
    assert.equal(spawnCalls.length, 1);
    assert.equal(spawnCalls[0].opts.detached, true);
    assert.equal(spawnCalls[0].opts.stdio, 'ignore');
    assert.equal(spawnCalls[0].opts.env.HARNESS_HOOK_PROFILE, 'off');
    assert.equal(spawnCalls[0].opts.env.HARNESS_DISTILL_WORKER_ACTIVE, '1');

    // 3. handleStop returns synchronously without blocking (elapsed < 500ms)
    const startMs = Date.now();
    const stopRes = handleStop(
      { cwd: tmpProject, sessionId: 'sess-stop-1', host: 'claude' },
      { env: baseEnv }
    );
    assert.ok(Date.now() - startMs < 500);
    assert.ok(stopRes && typeof stopRes === 'object');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Worker concurrency & throttling: exclusive lock, stale lock cleanup, cooldown interval, and bounded maxRetries', async () => {
  const {
    runDistillWorker,
    getWorkerLockPath,
  } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-worker-lock-home-');
  const tmpProject = makeTempDir('harness-worker-lock-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '60000',
    HARNESS_DISTILL_STALE_LOCK_MS: '5000',
    HARNESS_DISTILL_MAX_RETRIES: '2',
  };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash, '2026-12-14-sess-lock.md');
    const lockPath = getWorkerLockPath(env);
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });

    const baseTime = Date.now();

    // 1. Live non-stale lock held by current PID blocks concurrent run
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, token: 'live-holder', startedAt: new Date(baseTime).toISOString(), startedAtMs: baseTime }),
      'utf8'
    );
    const lockedRes = await runDistillWorker({ cwd: tmpProject, env, nowMs: baseTime + 1000 });
    assert.equal(lockedRes.skipped, true);
    assert.equal(lockedRes.reason, 'locked');

    // 2. Stale lock (older than staleLockMs) is automatically cleaned up so worker can run
    let fetchHits = 0;
    const okFetch = async () => {
      fetchHits += 1;
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ sessionDigest: { title: 'Recovered Digest', summary: 'Cleaned stale lock and distilled.' } }) } }],
        }),
      };
    };
    const staleRes = await runDistillWorker({
      cwd: tmpProject,
      env,
      fetchImpl: okFetch,
      nowMs: baseTime + 10000,
    });
    assert.equal(staleRes.ok, true);
    assert.equal(staleRes.skipped, false);
    assert.equal(fetchHits, 1);
    assert.equal(fs.existsSync(lockPath), false, 'lock must be released after completion');

    // 3. Cooldown prevents immediate re-run when another session arrives within cooldownMs
    seedPendingSession(tmpDataDir, identity.projectHash, '2026-12-14-sess-cool.md');
    const coolRes = await runDistillWorker({
      cwd: tmpProject,
      env,
      fetchImpl: okFetch,
      nowMs: baseTime + 15000,
    });
    assert.equal(coolRes.skipped, true);
    assert.equal(coolRes.reason, 'cooldown');
    assert.equal(fetchHits, 1);

    // 4. Max retries cap (maxRetries=2) stops retrying identical failing queue after 2 failures
    let failHits = 0;
    const failFetch = async () => {
      failHits += 1;
      return { ok: false, status: 500, text: async () => 'upstream failed' };
    };
    const r1 = await runDistillWorker({ cwd: tmpProject, env, fetchImpl: failFetch, nowMs: baseTime + 90000 });
    assert.equal(r1.ok, false);
    assert.equal(r1.consecutiveFailures, 1);
    const r2 = await runDistillWorker({ cwd: tmpProject, env, fetchImpl: failFetch, nowMs: baseTime + 160000 });
    assert.equal(r2.ok, false);
    assert.equal(r2.consecutiveFailures, 2);
    const r3 = await runDistillWorker({ cwd: tmpProject, env, fetchImpl: failFetch, nowMs: baseTime + 230000 });
    assert.equal(r3.skipped, true);
    assert.equal(r3.reason, 'max-retries-exceeded');
    assert.equal(failHits, 2, 'must not keep calling endpoint after maxRetries reached');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Worker HTTP driver: real loopback OpenAI/Ollama server via native fetch merges Session Digest & Memory Summary, preserves Pinned Memory, and writes pre-change snapshot', async () => {
  const { runDistillWorker } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const {
    writeVaultEntryAtomic,
    rollbackPreWriteSnapshot,
  } = require(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-worker-http-home-');
  const tmpProject = makeTempDir('harness-worker-http-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);

  let receivedRequests = [];
  const mockServer = await startMockHttpServer((req, res, rawBody) => {
    receivedRequests.push({
      method: req.method,
      url: req.url,
      auth: req.headers.authorization || '',
      body: JSON.parse(rawBody),
    });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                sessionDigest: {
                  title: 'Payment Webhook Fix',
                  summary: 'Resolved race condition in webhook retry handler.',
                  outcomes: ['Added idempotency lock'],
                  lessons: ['Always verify duplicate delivery'],
                },
                memorySummary: {
                  userProfile: ['Backend TypeScript engineer'],
                  userPreferences: ['Concise Chinese responses', 'Prefer pnpm'],
                  generalTips: ['Keep hooks non-blocking'],
                },
                userMemory: [
                  { title: 'Pinned Package Manager', body: 'Auto-distilled tries to overwrite pinned.' },
                  { title: 'Logging Style', body: 'Use structured JSON logs across projects.' },
                ],
                projectMemory: [
                  { title: 'Webhook Retry Invariant', body: 'src/webhooks/retry.js deduplicates by event_id.' },
                ],
              }),
            },
          },
        ],
      })
    );
  });

  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: mockServer.baseUrl,
    HARNESS_DISTILL_HTTP_MODEL: 'llama3.2-local',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash, '2026-12-14-sess-http.md');

    // Seed Pinned Memory in vault + pinned line in memory_summary.md
    const pinnedVault = writeVaultEntryAtomic(
      {
        id: 'pinned-pkg-mgr',
        title: 'Pinned Package Manager',
        body: 'USER PINNED: Never touch this preference.',
        scope: 'user',
        pinned: true,
        tags: ['pinned'],
      },
      { cwd: tmpProject, env }
    );
    const pinnedBefore = fs.readFileSync(pinnedVault.filePath, 'utf8');

    const summaryPath = path.join(tmpDataDir, 'user', 'memory_summary.md');
    fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
    const pinnedLine = '- Always write tests before implementation <!-- pinned -->';
    fs.writeFileSync(summaryPath, `## User Preferences\n${pinnedLine}\n`, 'utf8');

    const res = await runDistillWorker({ cwd: tmpProject, env });
    assert.equal(res.ok, true);
    assert.equal(res.driver, 'http');
    assert.equal(receivedRequests.length, 1);
    assert.equal(receivedRequests[0].url, '/v1/chat/completions');
    assert.equal(receivedRequests[0].auth, '', 'Ollama mode without apiKey omits Authorization header');
    assert.equal(receivedRequests[0].body.model, 'llama3.2-local');

    // Verify outputs applied
    assert.equal(res.applied.digestsWritten, 1);
    assert.equal(res.applied.pinnedPreserved, 1);
    assert.equal(res.applied.summaryUpdated, true);
    assert.ok(res.applied.snapshotId);

    // Pinned vault entry MUST be untouched
    assert.equal(fs.readFileSync(pinnedVault.filePath, 'utf8'), pinnedBefore);

    // Memory summary MUST preserve pinned line AND include new distilled summary
    const updatedSummary = fs.readFileSync(summaryPath, 'utf8');
    assert.ok(updatedSummary.includes(pinnedLine), 'pinned line in memory_summary.md must be preserved');
    assert.ok(updatedSummary.includes('Concise Chinese responses'));

    // Pre-write snapshot can restore memory_summary.md cleanly
    const rb = rollbackPreWriteSnapshot(res.applied.snapshotId, { cwd: tmpProject, env });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(summaryPath, 'utf8'), `## User Preferences\n${pinnedLine}\n`);
  } finally {
    await mockServer.close();
    await fs.promises.rm(tmpHome, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    await fs.promises.rm(tmpProject, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Worker fault injection: network down, timeout, 429, 500, invalid JSON, and synthetic secret output fail silently with zero memory mutation', async () => {
  const { runDistillWorker, getDistillWorkerStatus } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { writeVaultEntryAtomic } = require(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-worker-fault-home-');
  const tmpProject = makeTempDir('harness-worker-fault-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);
  const fakeApiKey = ['sk', 'proj', 'SecretWorkerApiKey9876543210XYZ'].join('-');

  let mode = '500';
  const mockServer = await startMockHttpServer((_req, res) => {
    if (mode === 'timeout') {
      setTimeout(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
      }, 400);
      return;
    }
    if (mode === '429') {
      res.writeHead(429, { 'content-type': 'text/plain' });
      res.end('Rate limit exceeded');
      return;
    }
    if (mode === '500') {
      res.writeHead(500, { 'content-type': 'text/plain' });
      res.end(`Internal error echoing key ${fakeApiKey}`);
      return;
    }
    if (mode === 'invalid-json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'not valid json {{{' } }] }));
      return;
    }
    if (mode === 'secret-output') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  sessionDigest: {
                    title: 'Leaked Secret Digest',
                    summary: `Token leaked: ${['sk', 'ant', 'LeakedSyntheticKey1234567890'].join('-')}`,
                  },
                }),
              },
            },
          ],
        })
      );
    }
  });

  const baseEnv = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: mockServer.baseUrl,
    HARNESS_DISTILL_HTTP_API_KEY: fakeApiKey,
    HARNESS_DISTILL_TIMEOUT_MS: '120',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
    HARNESS_DISTILL_MAX_RETRIES: '20',
  };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash, '2026-12-14-sess-fault.md');
    writeVaultEntryAtomic(
      { id: 'existing-safe-note', title: 'Original Safe Note', body: 'Must never be corrupted.', scope: 'project' },
      { cwd: tmpProject, env: baseEnv }
    );
    const summaryPath = path.join(tmpDataDir, 'user', 'memory_summary.md');
    fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
    fs.writeFileSync(summaryPath, '## User Profile\n- Original untouched profile.\n', 'utf8');

    const memoryDirs = ['user', 'vault', 'memory'];
    const snapshotMemoryHashes = () => {
      const acc = {};
      for (const d of memoryDirs) {
        acc[d] = hashDirectoryFiles(path.join(tmpDataDir, d));
      }
      return acc;
    };
    const beforeHashes = snapshotMemoryHashes();

    // 1. Unreachable port / network error
    const netRes = await runDistillWorker({
      cwd: tmpProject,
      env: { ...baseEnv, HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1' },
    });
    assert.equal(netRes.ok, false);
    assert.equal(netRes.silent, true);
    assert.deepEqual(snapshotMemoryHashes(), beforeHashes);

    // 2. Timeout
    mode = 'timeout';
    const timeoutRes = await runDistillWorker({ cwd: tmpProject, env: baseEnv });
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.code, 'TIMEOUT');
    assert.deepEqual(snapshotMemoryHashes(), beforeHashes);

    // 3. HTTP 429
    mode = '429';
    const r429 = await runDistillWorker({ cwd: tmpProject, env: baseEnv });
    assert.equal(r429.ok, false);
    assert.equal(r429.code, 'HTTP_429');
    assert.deepEqual(snapshotMemoryHashes(), beforeHashes);

    // 4. HTTP 500 echoing API key -> redacted in status!
    mode = '500';
    const r500 = await runDistillWorker({ cwd: tmpProject, env: baseEnv });
    assert.equal(r500.ok, false);
    assert.equal(r500.code, 'HTTP_500');
    assert.equal(r500.error.includes(fakeApiKey), false, 'API key must be redacted from error summary');
    const status500 = getDistillWorkerStatus({ env: baseEnv });
    assert.equal(status500.status, 'error');
    assert.equal(status500.lastError.includes(fakeApiKey), false, 'API key must be redacted in persisted status');
    assert.deepEqual(snapshotMemoryHashes(), beforeHashes);

    // 5. Invalid JSON model output
    mode = 'invalid-json';
    const badJson = await runDistillWorker({ cwd: tmpProject, env: baseEnv });
    assert.equal(badJson.ok, false);
    assert.equal(badJson.code, 'INVALID_JSON');
    assert.deepEqual(snapshotMemoryHashes(), beforeHashes);

    // 6. Synthetic secret in model output
    mode = 'secret-output';
    const secretOut = await runDistillWorker({ cwd: tmpProject, env: baseEnv });
    assert.equal(secretOut.ok, false);
    assert.equal(secretOut.code, 'SECRET_DETECTED');
    assert.deepEqual(snapshotMemoryHashes(), beforeHashes);
  } finally {
    await mockServer.close();
    await fs.promises.rm(tmpHome, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    await fs.promises.rm(tmpProject, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('CLI diagnostics: hud and doctor (human & JSON) expose worker disabled/error/ok status cleanly with redacted errors', async () => {
  const { runDistillWorker } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-worker-diag-home-');
  const tmpProject = makeTempDir('harness-worker-diag-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);
  const baseEnv = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: tmpDataDir };

  try {
    // 1. Disabled by default: doctor passes and HUD reports disabled
    const doctorOffJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'doctor', '--home', tmpHome, '--json'], {
        cwd: tmpProject,
        env: baseEnv,
        encoding: 'utf8',
      })
    );
    const workerCheckOff = doctorOffJson.checks.find((c) => c.name === 'distill-worker');
    assert.ok(workerCheckOff, 'doctor must include distill-worker check');
    assert.equal(workerCheckOff.ok, true);
    assert.match(workerCheckOff.detail, /disabled/i);

    const hudOffJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'hud', '--home', tmpHome, '--json'], {
        cwd: tmpProject,
        env: baseEnv,
        encoding: 'utf8',
      })
    );
    assert.ok(hudOffJson.worker, 'hud JSON must include worker section');
    assert.equal(hudOffJson.worker.enabled, false);
    assert.equal(hudOffJson.worker.status, 'disabled');

    // 2. Enabled + error persisted via local worker-config.json: surfaced in HUD (text & JSON) and doctor
    fs.mkdirSync(tmpDataDir, { recursive: true });
    fs.writeFileSync(
      path.join(tmpDataDir, 'worker-config.json'),
      JSON.stringify({ enabled: true, driver: 'http', http: { baseUrl: 'http://127.0.0.1:1/v1' }, cooldownMs: 0 }),
      'utf8'
    );
    seedPendingSession(tmpDataDir, identity.projectHash, '2026-12-14-sess-diag.md');
    await runDistillWorker({ cwd: tmpProject, env: baseEnv });

    const hudErrJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'hud', '--home', tmpHome, '--json'], {
        cwd: tmpProject,
        env: baseEnv,
        encoding: 'utf8',
      })
    );
    assert.equal(hudErrJson.worker.enabled, true);
    assert.equal(hudErrJson.worker.status, 'error');
    assert.ok(hudErrJson.worker.lastRunAt);
    assert.ok(hudErrJson.worker.lastError);

    const hudErrText = execFileSync(process.execPath, [CLI_PATH, 'hud', '--home', tmpHome], {
      cwd: tmpProject,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.match(hudErrText, /Worker:/);
    assert.match(hudErrText, /status=error/);

    let doctorErrRaw = '';
    try {
      doctorErrRaw = execFileSync(process.execPath, [CLI_PATH, 'doctor', '--home', tmpHome, '--json'], {
        cwd: tmpProject,
        env: baseEnv,
        encoding: 'utf8',
      });
    } catch (err) {
      // doctor exits with code 1 when a check fails; stdout still carries valid JSON
      doctorErrRaw = String(err.stdout || '');
    }
    const doctorErrJson = JSON.parse(doctorErrRaw);
    const workerCheckErr = doctorErrJson.checks.find((c) => c.name === 'distill-worker');
    assert.ok(workerCheckErr);
    assert.equal(workerCheckErr.ok, false);
    assert.match(workerCheckErr.detail, /error/i);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Stop hook E2E: detached background runner completes asynchronously without blocking Stop hook', async () => {
  const { handleStop } = require(path.join(REPO_ROOT, 'core', 'hooks', 'lifecycle'));
  const { getDistillWorkerStatus } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));

  const tmpHome = makeTempDir('harness-worker-e2e-home-');
  const tmpProject = makeTempDir('harness-worker-e2e-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');

  const mockServer = await startMockHttpServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  sessionDigest: {
                    title: 'Async Stop Digest',
                    summary: 'Distilled asynchronously by detached worker process.',
                  },
                  memorySummary: {
                    userPreferences: ['Detached async distillation works cleanly'],
                  },
                }),
              },
            },
          ],
        })
      );
    }, 80);
  });

  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: mockServer.baseUrl,
    HARNESS_DISTILL_COOLDOWN_MS: '0',
    HARNESS_DISABLED_HOOKS: 'H22',
  };

  try {
    const startMs = Date.now();
    handleStop({ cwd: tmpProject, sessionId: 'sess-async-e2e', host: 'claude' }, { env });
    const stopElapsedMs = Date.now() - startMs;
    assert.ok(stopElapsedMs < 500, `handleStop must return immediately without waiting for HTTP (took ${stopElapsedMs}ms)`);

    // Wait up to 3s for detached child process to finish & release lock
    const deadline = Date.now() + 3000;
    let status = getDistillWorkerStatus({ env });
    while ((status.status !== 'ok' || status.locked) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      status = getDistillWorkerStatus({ env });
    }

    assert.equal(status.status, 'ok', `expected detached worker status ok, got ${JSON.stringify(status)}`);
    assert.equal(status.totalSuccesses, 1);
    const summaryPath = path.join(tmpDataDir, 'user', 'memory_summary.md');
    assert.equal(fs.existsSync(summaryPath), true);
    assert.ok(fs.readFileSync(summaryPath, 'utf8').includes('Detached async distillation works cleanly'));
  } finally {
    await mockServer.close();
    await fs.promises.rm(tmpHome, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
    await fs.promises.rm(tmpProject, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
});

test('Phase 2 contract alignment: worker & codex-import delegate cleanly to exact Phase 2 API signatures', async () => {
  const { runDistillWorker } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { importCodexMemory } = require(path.join(REPO_ROOT, 'core', 'memory', 'codex-import'));

  const tmpHome = makeTempDir('harness-p2-contract-home-');
  const tmpProject = makeTempDir('harness-p2-contract-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };

  const calls = [];
  const fakePhase2Pipeline = {
    classifyMemoryScope: (entry) => {
      calls.push({ fn: 'classifyMemoryScope', title: entry.title });
      return { scope: 'user', step: 2, ambiguous: false, reason: 'phase2-contract' };
    },
    createMemorySnapshot: ({ scope, reason }) => {
      calls.push({ fn: 'createMemorySnapshot', scope, reason });
      return { ok: true, snapshotId: 'p2-snap-1', scope, snapshotDir: '/tmp/p2-snap-1', fileCount: 1, prunedCount: 0, createdAt: new Date().toISOString() };
    },
    listMemoryEntries: () => {
      calls.push({ fn: 'listMemoryEntries' });
      return [{ id: 'p2-pinned-1', title: 'User preferences: Keep pinned', scope: 'user', pinned: true, body: 'pinned' }];
    },
    rememberMemory: (input) => {
      calls.push({ fn: 'rememberMemory', title: input.title, scope: input.scope, pinned: input.pinned });
      return { ...input, filePath: path.join(tmpDataDir, 'user', `${input.id}.md`) };
    },
    wrapReadOnlyMemory: (bodyText, { label }) => {
      calls.push({ fn: 'wrapReadOnlyMemory', label });
      return `[READONLY:${label}]\n${bodyText}`;
    },
    packageDistillationInput: () => {
      calls.push({ fn: 'packageDistillationInput' });
      return {
        pendingSessions: [{ id: 'p2-sess-1', summary: 'test' }],
        promptText: 'Distill p2-sess-1',
      };
    },
    applyDistillationOutput: (payload, opts) => {
      calls.push({ fn: 'applyDistillationOutput', source: opts.source, rejectSecrets: opts.rejectSecrets });
      return {
        ok: true,
        source: opts.source,
        warnings: [],
        secretFindings: [],
        protectedPinnedIds: ['p2-pinned-1'],
        snapshots: [{ snapshotId: 'p2-snap-2', snapshotDir: '/tmp/p2-snap-2' }],
        applied: { digests: [{ id: 'd1' }] },
        summary: { updated: true },
        pendingSessions: 0,
      };
    },
  };

  try {
    // 1. Verify Codex import delegates to Phase 2 classifyMemoryScope, createMemorySnapshot, listMemoryEntries, rememberMemory, wrapReadOnlyMemory
    const codexDir = path.join(tmpHome, '.codex', 'memories_v2');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(
      path.join(codexDir, 'memory_summary.md'),
      '## User preferences\n- Keep pinned\n- Prefer TypeScript strict mode\n',
      'utf8'
    );
    const importRes = importCodexMemory({ cwd: tmpProject, env, pipeline: fakePhase2Pipeline });
    assert.equal(importRes.ok, true);
    assert.equal(importRes.added, 1);
    assert.equal(importRes.pinnedPreserved, 1);
    assert.equal(importRes.snapshotId, 'p2-snap-1');
    assert.equal(importRes.snapshotPath, '/tmp/p2-snap-1');

    // 2. Verify Distill Worker delegates to Phase 2 packageDistillationInput & applyDistillationOutput
    const okFetch = async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ sessionDigest: { title: 'P2 Digest', summary: 'Aligned.' } }) } }],
      }),
    });
    const workerRes = await runDistillWorker({
      cwd: tmpProject,
      env,
      pipeline: fakePhase2Pipeline,
      fetchImpl: okFetch,
    });
    assert.equal(workerRes.ok, true);
    assert.equal(workerRes.applied.snapshotId, 'p2-snap-2');
    assert.equal(workerRes.applied.digestsWritten, 1);
    assert.equal(workerRes.applied.pinnedPreserved, 1);

    const calledFns = new Set(calls.map((c) => c.fn));
    for (const expected of [
      'listMemoryEntries',
      'classifyMemoryScope',
      'wrapReadOnlyMemory',
      'createMemorySnapshot',
      'rememberMemory',
      'packageDistillationInput',
      'applyDistillationOutput',
    ]) {
      assert.ok(calledFns.has(expected), `expected Phase 2 contract method ${expected} to be called`);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});
