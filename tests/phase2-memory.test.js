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

test('#22 3-step classifier routes explicit/ownership/gray-zone and suggests promotion after >= 2 projects', (t) => {
  const sb = makeSandbox(t);

  // Step 1: Explicit scope cues
  const c1 = memory.classifyMemoryScope({ text: '以后跨项目默认都用 pnpm 管理依赖' });
  assert.equal(c1.scope, 'user');
  assert.equal(c1.step, 1);

  const c2 = memory.classifyMemoryScope({ text: '仅本项目使用 vitest 跑单测' });
  assert.equal(c2.scope, 'project');
  assert.equal(c2.step, 1);

  // Step 2: Ownership attribute (developer vs repository)
  const c3 = memory.classifyMemoryScope({ text: '我习惯先给结论再给详细步骤，回答尽量简明' });
  assert.equal(c3.scope, 'user');
  assert.equal(c3.step, 2);

  const c4 = memory.classifyMemoryScope({ text: 'Order checkout webhook lives in src/billing/webhook.ts on port 8081' });
  assert.equal(c4.scope, 'project');
  assert.equal(c4.step, 2);

  // Step 3: Ambiguous gray zone conservatively lands in project
  const c5 = memory.classifyMemoryScope({ text: 'Keep migration scripts idempotent with timestamp prefixes' });
  assert.equal(c5.scope, 'project');
  assert.equal(c5.step, 3);
  assert.equal(c5.ambiguous, true);
  assert.ok(c5.promotionCandidateKey);

  // Saving same gray-zone rule in 2 distinct non-private projects triggers promotion suggestion
  memory.rememberMemory(
    { body: 'Keep migration scripts idempotent with timestamp prefixes', scope: 'auto' },
    { cwd: sb.projA, env: sb.env }
  );
  const beforeSecond = memory.detectPromotionCandidates({ env: sb.env });
  assert.equal(beforeSecond.length, 0, '1 project should not trigger promotion yet');

  const secondSaved = memory.rememberMemory(
    { body: 'Keep migration scripts idempotent with timestamp prefixes', scope: 'auto' },
    { cwd: sb.projB, env: sb.env }
  );
  assert.equal(secondSaved.scope, 'project');
  const candidates = memory.detectPromotionCandidates({ env: sb.env });
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].suggestedScope, 'user');
  assert.ok(candidates[0].projectHashes.length >= 2);
});

test('#22 4-tier conflict precedence: Current-Turn > Repo Truth > Project Memory > User Memory', (t) => {
  const sb = makeSandbox(t);
  const yarnRepo = path.join(sb.root, 'yarn-repo');
  fs.mkdirSync(yarnRepo, { recursive: true });
  fs.writeFileSync(path.join(yarnRepo, 'yarn.lock'), '# yarn lockfile v1\n', 'utf8');

  // Global User Memory prefers pnpm
  const globalPref = memory.rememberMemory(
    { title: 'Package Manager', body: 'Default package manager is pnpm', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );

  // In yarnRepo, Repo Truth (yarn.lock) overrides User Memory (pnpm) without mutating User Memory
  const resRepoTruth = memory.resolveMemoryPrecedence({ cwd: yarnRepo, env: sb.env });
  const pmDecision = resRepoTruth.decisions.find((d) => d.topic === 'package-manager');
  assert.ok(pmDecision, 'should resolve package-manager conflict');
  assert.equal(pmDecision.winner, 'yarn');
  assert.equal(pmDecision.winnerTier, 'repo-truth');

  // User Memory itself remains pnpm untouched
  const userStill = memory.readMemoryEntry(globalPref.id, { cwd: yarnRepo, env: sb.env });
  assert.ok(userStill.body.includes('pnpm'), 'global User Memory must remain intact');

  // In projA (no lockfile), Project Memory (npm) overrides User Memory (pnpm)
  memory.rememberMemory(
    { title: 'Repo Package Manager', body: 'This project uses npm ci for installs', scope: 'project', category: 'rule' },
    { cwd: sb.projA, env: sb.env }
  );
  const resProj = memory.resolveMemoryPrecedence({ cwd: sb.projA, env: sb.env });
  const pmProj = resProj.decisions.find((d) => d.topic === 'package-manager');
  assert.equal(pmProj.winner, 'npm');
  assert.equal(pmProj.winnerTier, 'project-memory');

  // Current-Turn Instruction overrides even Repo Truth (yarn.lock)
  const resTurn = memory.resolveMemoryPrecedence({
    cwd: yarnRepo,
    currentTurnInstructions: 'Please run tests with bun for this turn',
    env: sb.env,
  });
  const pmTurn = resTurn.decisions.find((d) => d.topic === 'package-manager');
  assert.equal(pmTurn.winner, 'bun');
  assert.equal(pmTurn.winnerTier, 'current-turn');
});

test('#22 Pinned Memory cannot be overwritten by auto-distill and explicit contradiction supersedes old entry', (t) => {
  const sb = makeSandbox(t);

  // Explicit remember creates Pinned Memory
  const pinnedPref = memory.rememberMemory(
    { title: 'Package Manager Preference', body: 'Prefer pnpm globally', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(pinnedPref.pinned, true);

  // Automatic distillation attempt trying to overwrite or drop the pinned entry must be blocked/preserved
  const existing = memory.listMemoryEntries({ cwd: sb.projA, scope: 'user', env: sb.env });
  const protectedResult = memory.enforcePinnedProtection(existing, [
    { id: pinnedPref.id, title: 'Package Manager Preference', body: 'Auto switched to npm', source: 'distill', pinned: false },
  ]);
  const preserved = protectedResult.entries.find((e) => e.id === pinnedPref.id);
  assert.ok(preserved, 'pinned entry must be preserved');
  assert.equal(preserved.body, 'Prefer pnpm globally', 'auto-distill must not overwrite pinned body');
  assert.ok(protectedResult.protectedIds.includes(pinnedPref.id));

  // Explicit contradictory preference supersedes & archives the old preference
  const newerPref = memory.rememberMemory(
    { title: 'Package Manager Preference', body: 'Prefer bun globally from now on', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(newerPref.pinned, true);
  assert.ok(newerPref.supersedes.includes(pinnedPref.id), 'new preference should record supersedes');

  const oldReloaded = memory.readMemoryEntry(pinnedPref.id, { cwd: sb.projA, env: sb.env });
  assert.equal(oldReloaded.status, 'archived', 'contradicted old preference must be archived');
  assert.equal(oldReloaded.supersededBy, newerPref.id);

  const activeUser = memory.listMemoryEntries({ cwd: sb.projA, scope: 'user', status: 'active', env: sb.env });
  assert.equal(activeUser.filter((e) => e.id === pinnedPref.id).length, 0);
  assert.equal(activeUser.filter((e) => e.id === newerPref.id).length, 1);
});

test('#22 rolling pre-write snapshots and one-click rollback isolate unrelated projects', (t) => {
  const sb = makeSandbox(t);

  const u1 = memory.rememberMemory(
    { title: 'Reply Language', body: 'Always reply in Chinese', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );
  const pB = memory.rememberMemory(
    { title: 'ProjB Secret Fact', body: 'ProjB uses port 9999', scope: 'project', category: 'fact' },
    { cwd: sb.projB, env: sb.env }
  );

  // Take pre-write snapshot of User Memory
  const snap = memory.createMemorySnapshot({ scope: 'user', reason: 'pre-distill', env: sb.env });
  assert.equal(snap.ok, true);
  assert.ok(snap.snapshotId);

  // Mutate User Memory (add entry + overwrite u1)
  const u2 = memory.rememberMemory(
    { title: 'Bad Auto Note', body: 'Unwanted consolidated note', scope: 'user', category: 'tip', pinned: false, source: 'distill' },
    { cwd: sb.projA, env: sb.env }
  );
  memory.updateMemoryEntry(u1.id, { body: 'Changed to English' }, { cwd: sb.projA, env: sb.env });

  // Rollback via CLI
  const rbCli = runCli(['memory', 'rollback', '--scope', 'user', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(rbCli.status, 0, rbCli.stderr);
  const rbJson = JSON.parse(rbCli.stdout);
  assert.equal(rbJson.ok, true);
  assert.equal(rbJson.snapshotId, snap.snapshotId);

  // Verify User Memory restored cleanly
  const u1Restored = memory.readMemoryEntry(u1.id, { cwd: sb.projA, env: sb.env });
  assert.equal(u1Restored.body, 'Always reply in Chinese');
  assert.equal(memory.readMemoryEntry(u2.id, { cwd: sb.projA, env: sb.env }), null);

  // Verify unrelated Project B data was completely untouched
  const pBStill = memory.readMemoryEntry(pB.id, { cwd: sb.projB, env: sb.env });
  assert.ok(pBStill);
  assert.equal(pBStill.body, 'ProjB uses port 9999');
});
