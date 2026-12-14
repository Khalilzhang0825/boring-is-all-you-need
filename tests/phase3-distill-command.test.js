'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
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

function seedPendingSession(dataDir, projectHash, name = '2026-12-14-cmd-sess.md') {
  const sessionsDir = path.join(dataDir, 'sessions', projectHash);
  fs.mkdirSync(sessionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(sessionsDir, name),
    [
      '# Session Snapshot',
      '- sessionId: cmd-sess-1',
      '- trigger: stop',
      '',
      '## Recent User Messages',
      '- Prefer Node built-in test runner and zero external deps.',
    ].join('\n'),
    'utf8'
  );
}

test('Command driver: executes headless CLI template, merges Session Digest & Memory Summary, preserves Pinned Memory, and writes pre-change snapshot', async () => {
  const { runDistillWorker } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { writeVaultEntryAtomic, rollbackPreWriteSnapshot } = require(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-cmd-ok-home-');
  const tmpProject = makeTempDir('harness-cmd-ok-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);

  // Local mock headless host CLI script that reads {{promptFile}} and emits valid distillation JSON
  const mockCliPath = path.join(tmpHome, 'mock-headless-cli.js');
  fs.writeFileSync(
    mockCliPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const promptFile = process.argv[2];
const promptContent = fs.readFileSync(promptFile, 'utf8');
if (!promptContent.includes('Pending Sessions')) {
  process.stderr.write('missing prompt input');
  process.exit(2);
}
process.stdout.write(JSON.stringify({
  sessionDigest: {
    title: 'Headless CLI Digest',
    summary: 'Distilled cleanly via local command template.',
    outcomes: ['Verified zero external deps']
  },
  memorySummary: {
    userPreferences: ['Use Node built-in test runner', 'Zero npm dependencies']
  },
  userMemory: [
    { title: 'Pinned Coding Rule', body: 'Should never overwrite pinned entry.' },
    { title: 'Testing Habit', body: 'Write failing test before implementation.' }
  ]
}));
`,
    'utf8'
  );

  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'command',
    HARNESS_DISTILL_COMMAND: `"${process.execPath}" "${mockCliPath}" "{{promptFile}}"`,
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash);
    const pinnedVault = writeVaultEntryAtomic(
      {
        id: 'pinned-coding-rule',
        title: 'Pinned Coding Rule',
        body: 'HAND-PINNED: Keep original rule forever.',
        scope: 'user',
        pinned: true,
        tags: ['pinned'],
      },
      { cwd: tmpProject, env }
    );
    const pinnedBefore = fs.readFileSync(pinnedVault.filePath, 'utf8');

    const summaryPath = path.join(tmpDataDir, 'user', 'memory_summary.md');
    fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
    const pinnedLine = '- Never drop pinned summary lines <!-- pinned -->';
    fs.writeFileSync(summaryPath, `## User Preferences\n${pinnedLine}\n`, 'utf8');

    const res = await runDistillWorker({ cwd: tmpProject, env });
    assert.equal(res.ok, true, `expected command driver ok, got ${JSON.stringify(res)}`);
    assert.equal(res.driver, 'command');
    assert.equal(res.applied.digestsWritten, 1);
    assert.equal(res.applied.pinnedPreserved, 1);
    assert.ok(res.applied.snapshotId);

    // Pinned memory untouched
    assert.equal(fs.readFileSync(pinnedVault.filePath, 'utf8'), pinnedBefore);
    const updatedSummary = fs.readFileSync(summaryPath, 'utf8');
    assert.ok(updatedSummary.includes(pinnedLine));
    assert.ok(updatedSummary.includes('Use Node built-in test runner'));

    // Snapshot rollback restores exact pre-distill summary
    const rb = rollbackPreWriteSnapshot(res.applied.snapshotId, { cwd: tmpProject, env });
    assert.equal(rb.ok, true);
    assert.equal(fs.readFileSync(summaryPath, 'utf8'), `## User Preferences\n${pinnedLine}\n`);

    // Also verify stdin-only command configured via local worker-config.json argv array
    const stdinCliPath = path.join(tmpHome, 'mock-stdin-cli.js');
    fs.writeFileSync(
      stdinCliPath,
      `#!/usr/bin/env node
let data = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { data += c; });
process.stdin.on('end', () => {
  if (!data.includes('Pending Sessions')) process.exit(3);
  process.stdout.write(JSON.stringify({
    sessionDigest: { title: 'Stdin Digest', summary: 'Read prompt cleanly from stdin.' }
  }));
});
`,
      'utf8'
    );
    seedPendingSession(tmpDataDir, identity.projectHash, '2026-12-14-cmd-sess-2.md');
    fs.writeFileSync(
      path.join(tmpDataDir, 'worker-config.json'),
      JSON.stringify({ enabled: true, driver: 'command', command: [process.execPath, stdinCliPath], cooldownMs: 0 }),
      'utf8'
    );
    const stdinEnv = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: tmpDataDir };
    const stdinRes = await runDistillWorker({ cwd: tmpProject, env: stdinEnv });
    assert.equal(stdinRes.ok, true, `expected stdin argv command ok, got ${JSON.stringify(stdinRes)}`);
    assert.equal(stdinRes.applied.digestsWritten, 1);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Command driver anti-recursion: forces hook-off & recursion env markers and blocks nested hook/worker invocation', async () => {
  const { runDistillWorker } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-cmd-rec-home-');
  const tmpProject = makeTempDir('harness-cmd-rec-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);
  const probeOutPath = path.join(tmpHome, 'nested-probe.json');

  // Mock headless CLI that tries to recursively trigger Harness dispatcher Stop hook AND spawnDistillWorkerIfNeeded!
  const nestedCliPath = path.join(tmpHome, 'nested-host-cli.js');
  fs.writeFileSync(
    nestedCliPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const repoRoot = ${JSON.stringify(REPO_ROOT)};
const { dispatchEvent } = require(path.join(repoRoot, 'core', 'hooks', 'dispatcher'));
const { spawnDistillWorkerIfNeeded, runDistillWorker } = require(path.join(repoRoot, 'core', 'memory', 'distill-worker'));

(async () => {
  // 1. Capture injected env vars
  const envReport = {
    HARNESS_HOOK_PROFILE: process.env.HARNESS_HOOK_PROFILE,
    HARNESS_DISTILL_WORKER: process.env.HARNESS_DISTILL_WORKER,
    HARNESS_DISTILL_WORKER_ACTIVE: process.env.HARNESS_DISTILL_WORKER_ACTIVE,
    HARNESS_DISABLE_DISTILL_WORKER: process.env.HARNESS_DISABLE_DISTILL_WORKER,
  };

  // 2. Attempt nested Stop hook dispatch even if HARNESS_HOOK_PROFILE were forced back to standard!
  const forcedEnv = { ...process.env, HARNESS_HOOK_PROFILE: 'standard', HARNESS_DISTILL_WORKER: '1' };
  const nestedDispatch = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 'nested-1', cwd: process.cwd(), toolName: 'Bash', toolInput: { command: 'rm -rf /tmp/fake' } },
    { env: forcedEnv }
  );

  // 3. Attempt nested worker spawn & direct run
  const nestedSpawn = spawnDistillWorkerIfNeeded({ cwd: process.cwd(), env: forcedEnv });
  const nestedRun = await runDistillWorker({ cwd: process.cwd(), env: forcedEnv });

  fs.writeFileSync(${JSON.stringify(probeOutPath)}, JSON.stringify({ envReport, nestedDispatch, nestedSpawn, nestedRun }, null, 2));
  process.stdout.write(JSON.stringify({
    sessionDigest: { title: 'Nested Safe Digest', summary: 'Completed with zero recursion.' }
  }));
})();
`,
    'utf8'
  );

  const env = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_HOOK_PROFILE: 'strict',
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'command',
    HARNESS_DISTILL_COMMAND: `"${process.execPath}" "${nestedCliPath}"`,
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash);
    const res = await runDistillWorker({ cwd: tmpProject, env });
    assert.equal(res.ok, true, `expected ok, got ${JSON.stringify(res)}`);

    const probe = JSON.parse(fs.readFileSync(probeOutPath, 'utf8'));
    assert.equal(probe.envReport.HARNESS_HOOK_PROFILE, 'off');
    assert.equal(probe.envReport.HARNESS_DISTILL_WORKER, '0');
    assert.equal(probe.envReport.HARNESS_DISTILL_WORKER_ACTIVE, '1');
    assert.equal(probe.envReport.HARNESS_DISABLE_DISTILL_WORKER, '1');

    // Even when nested script tried forcing HARNESS_HOOK_PROFILE=standard, HARNESS_DISTILL_WORKER_ACTIVE=1 short-circuited dispatcher!
    assert.equal(probe.nestedDispatch.decision, 'allow');
    assert.equal(probe.nestedDispatch.warnings.length, 0);

    // Nested worker spawn & run both refused by recursion-guard
    assert.equal(probe.nestedSpawn.spawned, false);
    assert.equal(probe.nestedSpawn.reason, 'recursion-guard');
    assert.equal(probe.nestedRun.skipped, true);
    assert.equal(probe.nestedRun.reason, 'recursion-guard');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Command driver fault injection: non-zero exit, timeout, invalid output, and secret output fail silently with zero mutation and redacted HUD/doctor diagnostics', async () => {
  const { runDistillWorker, getDistillWorkerStatus } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { writeVaultEntryAtomic } = require(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge'));
  const { resolveProjectIdentity } = require(path.join(REPO_ROOT, 'core', 'memory', 'paths'));

  const tmpHome = makeTempDir('harness-cmd-fault-home-');
  const tmpProject = makeTempDir('harness-cmd-fault-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const identity = resolveProjectIdentity(tmpProject);
  const fakeSecret = ['ghp', 'SyntheticCommandLeakToken1234567890'].join('_');

  const faultCliPath = path.join(tmpHome, 'fault-cli.js');
  fs.writeFileSync(
    faultCliPath,
    `#!/usr/bin/env node
const mode = process.argv[2];
if (mode === 'nonzero') {
  process.stderr.write('CLI crashed with token ${fakeSecret}\\n');
  process.exit(1);
}
if (mode === 'timeout') {
  setTimeout(() => process.stdout.write('{}'), 5000);
}
if (mode === 'invalid') {
  process.stdout.write('not json at all');
}
if (mode === 'secret') {
  process.stdout.write(JSON.stringify({
    sessionDigest: {
      title: 'Secret Leak',
      summary: 'Do not save ${fakeSecret}'
    }
  }));
}
`,
    'utf8'
  );

  const baseEnv = {
    ...process.env,
    HOME: tmpHome,
    USERPROFILE: tmpHome,
    HARNESS_DATA_DIR: tmpDataDir,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'command',
    HARNESS_DISTILL_TIMEOUT_MS: '150',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
    HARNESS_DISTILL_MAX_RETRIES: '20',
  };

  try {
    seedPendingSession(tmpDataDir, identity.projectHash);
    writeVaultEntryAtomic(
      { id: 'cmd-existing', title: 'Existing Project Fact', body: 'Must stay untouched.', scope: 'project' },
      { cwd: tmpProject, env: baseEnv }
    );
    const summaryPath = path.join(tmpDataDir, 'user', 'memory_summary.md');
    fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
    fs.writeFileSync(summaryPath, '## User Profile\n- Untouched profile.\n', 'utf8');

    const snapshotHashes = () => ({
      user: hashDirectoryFiles(path.join(tmpDataDir, 'user')),
      vault: hashDirectoryFiles(path.join(tmpDataDir, 'vault')),
      memory: hashDirectoryFiles(path.join(tmpDataDir, 'memory')),
    });
    const beforeHashes = snapshotHashes();

    // 1. Non-zero exit with secret in stderr -> redacted!
    const rNonZero = await runDistillWorker({
      cwd: tmpProject,
      env: { ...baseEnv, HARNESS_DISTILL_COMMAND: `"${process.execPath}" "${faultCliPath}" nonzero` },
    });
    assert.equal(rNonZero.ok, false);
    assert.equal(rNonZero.code, 'COMMAND_EXIT_NONZERO');
    assert.equal(rNonZero.error.includes(fakeSecret), false, 'stderr secret must be redacted');
    assert.deepEqual(snapshotHashes(), beforeHashes);

    // 2. Timeout
    const rTimeout = await runDistillWorker({
      cwd: tmpProject,
      env: { ...baseEnv, HARNESS_DISTILL_COMMAND: `"${process.execPath}" "${faultCliPath}" timeout` },
    });
    assert.equal(rTimeout.ok, false);
    assert.equal(rTimeout.code, 'COMMAND_TIMEOUT');
    assert.deepEqual(snapshotHashes(), beforeHashes);

    // 3. Invalid JSON stdout
    const rInvalid = await runDistillWorker({
      cwd: tmpProject,
      env: { ...baseEnv, HARNESS_DISTILL_COMMAND: `"${process.execPath}" "${faultCliPath}" invalid` },
    });
    assert.equal(rInvalid.ok, false);
    assert.equal(rInvalid.code, 'INVALID_JSON');
    assert.deepEqual(snapshotHashes(), beforeHashes);

    // 4. Synthetic secret in stdout -> rejected with zero writes + redacted status in HUD & doctor
    const rSecret = await runDistillWorker({
      cwd: tmpProject,
      env: { ...baseEnv, HARNESS_DISTILL_COMMAND: `"${process.execPath}" "${faultCliPath}" secret` },
    });
    assert.equal(rSecret.ok, false);
    assert.equal(rSecret.code, 'SECRET_DETECTED');
    assert.deepEqual(snapshotHashes(), beforeHashes);

    const status = getDistillWorkerStatus({ env: baseEnv });
    assert.equal(status.status, 'error');
    assert.equal(status.driver, 'command');
    assert.equal(status.lastError.includes(fakeSecret), false);

    // Verify HUD & doctor expose the command driver error cleanly
    const hudJson = JSON.parse(
      execFileSync(process.execPath, [CLI_PATH, 'hud', '--home', tmpHome, '--json'], {
        cwd: tmpProject,
        env: baseEnv,
        encoding: 'utf8',
      })
    );
    assert.equal(hudJson.worker.driver, 'command');
    assert.equal(hudJson.worker.status, 'error');
    assert.equal(hudJson.worker.lastError.includes(fakeSecret), false);

    let doctorOut = '';
    try {
      doctorOut = execFileSync(process.execPath, [CLI_PATH, 'doctor', '--home', tmpHome, '--json'], {
        cwd: tmpProject,
        env: baseEnv,
        encoding: 'utf8',
      });
    } catch (err) {
      doctorOut = String(err.stdout || '');
    }
    const doctorJson = JSON.parse(doctorOut);
    const workerCheck = doctorJson.checks.find((c) => c.name === 'distill-worker');
    assert.ok(workerCheck);
    assert.equal(workerCheck.ok, false);
    assert.match(workerCheck.detail, /driver=command/);
    assert.equal(workerCheck.detail.includes(fakeSecret), false);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});
