'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawnSync } = require('node:child_process');

const memory = require('../core/memory');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'harness.js');

function makeSandbox(t, prefix = 'harness-p2-test-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const home = path.join(root, 'fake-home');
  const dataDir = path.join(root, 'data');
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });
  return {
    root,
    home,
    dataDir,
    projA,
    projB,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HARNESS_DATA_DIR: dataDir,
      NODE_ENV: 'test',
    },
  };
}

function runCli(args, { cwd, env }) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('#21 two-tier User Memory + Project Memory isolation and v4.1 read-only compat', (t) => {
  const sb = makeSandbox(t);

  // Legacy v4.1 vault entries (both project and user) plus a pending handoff
  const legacyNote = memory.vaultSave(
    { title: 'Legacy v4 Note', body: 'Stored in v4.1 vault directory', scope: 'project' },
    { cwd: sb.projA, env: sb.env }
  );
  const legacyHandoff = memory.vaultHandoff(
    { fromHost: 'claude', toHost: 'codex', title: 'Legacy Handoff', body: 'Finish API migration' },
    { cwd: sb.projA, env: sb.env }
  );
  assert.ok(fs.existsSync(legacyNote.filePath));
  assert.ok(fs.existsSync(legacyHandoff.filePath));

  // New v5 two-tier entries
  const userEntry = memory.rememberMemory(
    { title: 'Prefer concise replies', body: 'Always answer concisely in Chinese.', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );
  const projAEntry = memory.rememberMemory(
    { title: 'ProjA API port', body: 'ProjA runs API server on port 4100.', scope: 'project', category: 'fact' },
    { cwd: sb.projA, env: sb.env }
  );
  const projBEntry = memory.rememberMemory(
    { title: 'ProjB DB engine', body: 'ProjB uses PostgreSQL 16.', scope: 'project', category: 'fact' },
    { cwd: sb.projB, env: sb.env }
  );

  // Verify storage isolation on disk: <dataDir>/user/ vs <dataDir>/projects/<hash>/
  const idA = memory.resolveProjectIdentity(sb.projA);
  const idB = memory.resolveProjectIdentity(sb.projB);
  assert.ok(userEntry.filePath.startsWith(path.join(sb.dataDir, 'user')));
  assert.ok(projAEntry.filePath.startsWith(path.join(sb.dataDir, 'projects', idA.projectHash)));
  assert.ok(projBEntry.filePath.startsWith(path.join(sb.dataDir, 'projects', idB.projectHash)));

  // Active reads from projA see User Memory + projA Project Memory + legacy v4.1 projA vault, never projB
  const projAActive = memory.listMemoryEntries({ cwd: sb.projA, scope: 'all', env: sb.env });
  const projAIds = projAActive.map((e) => e.id);
  assert.ok(projAIds.includes(userEntry.id), 'should include User Memory');
  assert.ok(projAIds.includes(projAEntry.id), 'should include ProjA Project Memory');
  assert.ok(projAIds.includes(legacyNote.id), 'should read legacy v4.1 vault note');
  assert.ok(!projAIds.includes(projBEntry.id), 'must not leak ProjB Project Memory into ProjA');

  // Legacy vault commands remain intact
  const legacyRead = memory.vaultRead(legacyNote.id, { cwd: sb.projA, env: sb.env });
  assert.equal(legacyRead.title, 'Legacy v4 Note');
  const ackRes = memory.vaultAckHandoff(legacyHandoff.id, { cwd: sb.projA, env: sb.env });
  assert.equal(ackRes.ok, true);
});

test('#21 Private Workspace zero-pollution local config and .harness-private marker', (t) => {
  const sb = makeSandbox(t);
  const secretRepo = path.join(sb.root, 'corp-secret');
  const markerRepo = path.join(sb.root, 'marker-secret');
  fs.mkdirSync(secretRepo, { recursive: true });
  fs.mkdirSync(markerRepo, { recursive: true });

  // Initially neither is private
  assert.equal(memory.isPrivateWorkspace(secretRepo, { env: sb.env }).isPrivate, false);
  assert.equal(memory.isPrivateWorkspace(markerRepo, { env: sb.env }).isPrivate, false);

  // Mark secretRepo via local config API — MUST NOT touch repo files
  const beforeFiles = fs.readdirSync(secretRepo);
  const added = memory.addPrivateWorkspace(secretRepo, { env: sb.env, reason: 'company repo' });
  assert.equal(added.ok, true);
  assert.deepEqual(fs.readdirSync(secretRepo), beforeFiles, 'local config must not pollute repo directory');

  const checkLocal = memory.isPrivateWorkspace(secretRepo, { env: sb.env });
  assert.equal(checkLocal.isPrivate, true);
  assert.equal(checkLocal.matchedBy, 'local-config');

  // Nested subdirectory inside secretRepo is also recognized as private
  const nested = path.join(secretRepo, 'src', 'pkg');
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(memory.isPrivateWorkspace(nested, { env: sb.env }).isPrivate, true);

  // Mark markerRepo via .harness-private file in repo root
  fs.writeFileSync(path.join(markerRepo, '.harness-private'), 'private\n', 'utf8');
  const checkMarker = memory.isPrivateWorkspace(markerRepo, { env: sb.env });
  assert.equal(checkMarker.isPrivate, true);
  assert.equal(checkMarker.matchedBy, 'marker-file');

  // Remove secretRepo from local config
  const removed = memory.removePrivateWorkspace(secretRepo, { env: sb.env });
  assert.equal(removed.ok, true);
  assert.equal(memory.isPrivateWorkspace(secretRepo, { env: sb.env }).isPrivate, false);
});

test('#21 explicit remember, forget/archive, and ignore via CLI and API', (t) => {
  const sb = makeSandbox(t);

  // CLI remember user preference & project fact
  const remUser = runCli(
    ['memory', 'remember', 'Default package manager is pnpm', '--scope', 'user', '--category', 'preference', '--json'],
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(remUser.status, 0, remUser.stderr);
  const savedUser = JSON.parse(remUser.stdout);
  assert.equal(savedUser.scope, 'user');
  assert.equal(savedUser.pinned, true);

  const remProj = runCli(
    ['memory', 'remember', '--title', 'Staging URL', '--body', 'Staging runs at staging.internal', '--scope', 'project', '--json'],
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(remProj.status, 0, remProj.stderr);
  const savedProj = JSON.parse(remProj.stdout);
  assert.equal(savedProj.scope, 'project');

  // Both appear in active reads
  const activeBefore = memory.listMemoryEntries({ cwd: sb.projA, scope: 'all', env: sb.env });
  assert.ok(activeBefore.some((e) => e.id === savedUser.id));
  assert.ok(activeBefore.some((e) => e.id === savedProj.id));

  // CLI forget/archive removes them from active reads
  const forgetRes = runCli(['memory', 'forget', savedUser.id, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(forgetRes.status, 0, forgetRes.stderr);
  const forgetJson = JSON.parse(forgetRes.stdout);
  assert.equal(forgetJson.ok, true);
  assert.ok(forgetJson.forgottenIds.includes(savedUser.id));

  const activeAfter = memory.listMemoryEntries({ cwd: sb.projA, scope: 'all', env: sb.env });
  assert.ok(!activeAfter.some((e) => e.id === savedUser.id), 'forgotten user memory must not appear in active reads');
  assert.ok(activeAfter.some((e) => e.id === savedProj.id), 'other memory remains active');

  // CLI ignore marks projB as Private Workspace without touching projB files
  const ignoreRes = runCli(['memory', 'ignore', sb.projB, '--reason', 'client-nda', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(ignoreRes.status, 0, ignoreRes.stderr);
  assert.equal(fs.readdirSync(sb.projB).length, 0, 'ignore CLI must not write files into target repo');
  assert.equal(memory.isPrivateWorkspace(sb.projB, { env: sb.env }).isPrivate, true);
});

test('#21 redacts single-line and multi-line secrets BEFORE truncation with zero residue on disk', (t) => {
  const sb = makeSandbox(t);
  const fakePemBody = [
    'MIIEpAIBAAKCAQEAtokenbodyline1secretdataABCDEF',
    'MIIEpAIBAAKCAQEAtokenbodyline2secretdataGHIJKL',
  ].join('\n');
  const fakePem = [
    '-----BEGIN RSA PRIVATE KEY-----',
    fakePemBody,
    '-----END RSA PRIVATE KEY-----',
  ].join('\n');
  const fakeApiKey = ['sk', 'ant', 'api03', '9876543210abcdefghijklMNOP'].join('-');
  const longPaddedSecret = `${'context '.repeat(10)}\n${fakePem}\nAPI_KEY=${fakeApiKey}\n${'tail '.repeat(40)}`;

  // Direct redactAndTruncate checks redaction happens BEFORE truncation (even across cut boundary)
  const boundaryInput = `${'a'.repeat(40)} ${fakeApiKey} ${fakePem}`;
  const safeShort = memory.redactAndTruncate(boundaryInput, 55);
  assert.ok(!safeShort.includes('9876543210'), 'truncated output must never expose partial API key');
  assert.ok(!safeShort.includes('tokenbodyline1'), 'truncated output must never expose PEM body');
  assert.ok(!safeShort.includes('BEGIN RSA PRIVATE KEY'), 'truncated output must redact PEM header');

  // rememberMemory redacts both single-line & multi-line secrets before writing to disk
  const saved = memory.rememberMemory(
    {
      title: `Deploy note with ${fakeApiKey}`,
      body: longPaddedSecret,
      scope: 'project',
      maxBodyChars: 240,
    },
    { cwd: sb.projA, env: sb.env }
  );

  const diskContent = fs.readFileSync(saved.filePath, 'utf8');
  assert.ok(!diskContent.includes('tokenbodyline1'), 'PEM line 1 must not exist on disk');
  assert.ok(!diskContent.includes('tokenbodyline2'), 'PEM line 2 must not exist on disk');
  assert.ok(!diskContent.includes(fakeApiKey), 'API key must not exist on disk');
  assert.ok(diskContent.includes('[REDACTED:private_key]'), 'redacted marker should be present');
  assert.ok(diskContent.includes('[REDACTED:anthropic_key]'), 'redacted API key marker should be present');
});
