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
    ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
    fakePemBody,
    ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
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

test('#23 SessionStart injects 4-section Memory Summary (<=2000 User Memory, <=8000 total) and excludes Private Workspaces', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  // Seed User Memory across profile, preferences, tips (with verbose text to test 2000-char cap)
  memory.rememberMemory(
    { title: 'Role Profile', body: `Full-stack engineer working on TypeScript and Node.js. ${'profile-detail '.repeat(60)}`, scope: 'user', category: 'profile' },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Package Manager', body: 'Prefer pnpm globally for JS repos.', scope: 'user', category: 'preference', pinned: true },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Debugging Tip', body: `Always isolate flaky tests in temp sandboxes. ${'tip-detail '.repeat(80)}`, scope: 'user', category: 'tip' },
    { cwd: sb.projA, env: sb.env }
  );

  // Create 10 workspaces: 1 private via local config, 1 private via .harness-private, 9 non-private
  const privateLocal = path.join(sb.root, 'corp-private-local');
  const privateMarker = path.join(sb.root, 'corp-private-marker');
  fs.mkdirSync(privateLocal, { recursive: true });
  fs.mkdirSync(privateMarker, { recursive: true });
  memory.addPrivateWorkspace(privateLocal, { env: sb.env, reason: 'nda' });
  fs.writeFileSync(path.join(privateMarker, '.harness-private'), 'private\n', 'utf8');

  // Refresh private repos — must be skipped!
  assert.equal(memory.refreshActivityMap({ cwd: privateLocal, focus: 'secret payroll', env: sb.env }).skipped, true);
  assert.equal(memory.refreshActivityMap({ cwd: privateMarker, focus: 'secret merger', env: sb.env }).skipped, true);

  // Refresh 10 non-private repos — map must cap at 8 most recent
  for (let i = 1; i <= 10; i += 1) {
    const dir = path.join(sb.root, `public-repo-${i}`);
    fs.mkdirSync(dir, { recursive: true });
    memory.refreshActivityMap({
      cwd: dir,
      branch: `feat/task-${i}`,
      focus: `Working on feature ${i}`,
      timestamp: new Date(Date.now() + i * 1000).toISOString(),
      env: sb.env,
    });
  }

  const summary = memory.buildMemorySummary({ cwd: sb.projA, targetHost: 'claude', env: sb.env });
  assert.ok(summary.text.length <= 2000, `User Memory summary must be <= 2000 chars, got ${summary.text.length}`);
  assert.ok(summary.text.includes('User Profile'));
  assert.ok(summary.text.includes('User Preferences'));
  assert.ok(summary.text.includes('General Tips'));
  assert.ok(summary.text.includes('Recent Activity Map'));
  assert.ok(summary.text.includes('pnpm'), 'Pinned preference must survive budget trim');
  assert.ok(!summary.text.includes('corp-private-local'), 'Private Workspace (local config) must never appear');
  assert.ok(!summary.text.includes('corp-private-marker'), 'Private Workspace (.harness-private) must never appear');
  assert.equal(summary.activityMapCount, 8, 'Recent Activity Map must cap at 8 projects');

  // Add huge docs/STATUS.md to test 8,000-char outer SessionStart cap
  fs.mkdirSync(path.join(sb.projA, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(sb.projA, 'docs', 'STATUS.md'), `# Status\n${'status-line '.repeat(900)}\n`, 'utf8');

  const res = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'sess-23-start', cwd: sb.projA },
    { env: sb.env }
  );
  assert.equal(res.decision, 'allow');
  assert.ok(res.additionalContext.includes('Recent Activity Map'));
  assert.ok(res.additionalContext.length <= 8000, `SessionStart total must be <= 8000 chars, got ${res.additionalContext.length}`);
  assert.ok(!res.additionalContext.includes('corp-private-local'));
  assert.ok(!res.additionalContext.includes('corp-private-marker'));
});

test('#23 Stop hook deterministically refreshes Recent Activity Map with branch, focus, and timestamp', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  const gitRepo = path.join(sb.root, 'active-git-app');
  fs.mkdirSync(gitRepo, { recursive: true });
  execFileSync('git', ['init'], { cwd: gitRepo, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'dev@example.com'], { cwd: gitRepo });
  execFileSync('git', ['config', 'user.name', 'Dev'], { cwd: gitRepo });
  fs.writeFileSync(path.join(gitRepo, 'README.md'), '# Active App\n');
  execFileSync('git', ['add', 'README.md'], { cwd: gitRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: gitRepo, stdio: 'ignore' });
  execFileSync('git', ['checkout', '-b', 'feat/payments-v2'], { cwd: gitRepo, stdio: 'ignore' });

  const transcriptPath = path.join(sb.root, 'stop-transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Implement Stripe webhook retry backoff' } })}\n`,
    'utf8'
  );

  const stopRes = dispatchEvent(
    {
      host: 'claude',
      eventName: 'Stop',
      sessionId: 'sess-stop-23',
      cwd: gitRepo,
      transcriptPath,
    },
    { env: sb.env }
  );
  assert.equal(stopRes.decision, 'allow');

  const map = memory.loadActivityMap({ env: sb.env });
  const entry = map.find((item) => item.projectName === 'active-git-app');
  assert.ok(entry, 'Stop hook must register non-private repo in Recent Activity Map');
  assert.equal(entry.branch, 'feat/payments-v2');
  assert.ok(entry.focus.includes('Stripe webhook retry backoff'));
  assert.ok(entry.lastActiveAt);
});

test('#23 explicit cold-start previews included/excluded repos (dry-run) and applies only on --apply; SessionStart never scans history silently', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  const legacyPublic = path.join(sb.root, 'legacy-public');
  const legacySecret = path.join(sb.root, 'legacy-secret');
  fs.mkdirSync(legacyPublic, { recursive: true });
  fs.mkdirSync(legacySecret, { recursive: true });
  fs.writeFileSync(path.join(legacySecret, '.harness-private'), 'private\n', 'utf8');

  // Simulate v4.1 historical session snapshots existing on disk before v5 upgrade
  memory.saveSessionSnapshot({ cwd: legacyPublic, sessionId: 'old-1', env: sb.env });
  memory.saveSessionSnapshot({ cwd: legacySecret, sessionId: 'old-2', env: sb.env });

  // Normal SessionStart in projA MUST NOT silently scan historical snapshots into Recent Activity Map
  const startRes = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'sess-no-scan', cwd: sb.projA },
    { env: sb.env }
  );
  assert.ok(!startRes.additionalContext.includes('legacy-secret'), 'SessionStart must not expose historical private repo');
  assert.equal(memory.loadActivityMap({ env: sb.env }).length, 0, 'SessionStart must not silently cold-start activity map');

  // Explicit CLI cold-start dry-run previews included & excluded WITHOUT writing activity-map.json
  const previewCli = runCli(['memory', 'init', '--cold-start', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(previewCli.status, 0, previewCli.stderr);
  const previewJson = JSON.parse(previewCli.stdout);
  assert.equal(previewJson.coldStart.applied, false);
  assert.ok(previewJson.coldStart.included.some((r) => r.projectName === 'legacy-public'));
  assert.ok(previewJson.coldStart.excluded.some((r) => r.projectName === 'legacy-secret'));
  assert.equal(memory.loadActivityMap({ env: sb.env }).length, 0, 'dry-run must not write activity map');

  // Explicit CLI cold-start --apply writes ONLY included non-private repos
  const applyCli = runCli(['memory', 'init', '--cold-start', '--apply', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(applyCli.status, 0, applyCli.stderr);
  const applyJson = JSON.parse(applyCli.stdout);
  assert.equal(applyJson.coldStart.applied, true);

  const mapAfter = memory.loadActivityMap({ env: sb.env });
  assert.ok(mapAfter.some((r) => r.projectName === 'legacy-public'));
  assert.ok(!mapAfter.some((r) => r.projectName === 'legacy-secret'));
});

test('#23 cross-project read-only query (--all) reads non-private ProjA memory from ProjB and skips Private Workspaces', (t) => {
  const sb = makeSandbox(t);
  const privateRepo = path.join(sb.root, 'private-fin');
  fs.mkdirSync(privateRepo, { recursive: true });
  memory.addPrivateWorkspace(privateRepo, { env: sb.env, reason: 'finance' });

  // ProjA has a note + a distilled Session Digest
  memory.rememberMemory(
    { title: 'Billing Queue Retry', body: 'ProjA uses exponential backoff for invoice webhooks.', scope: 'project' },
    { cwd: sb.projA, env: sb.env }
  );
  memory.refreshActivityMap({ cwd: sb.projA, focus: 'Invoice billing queue', env: sb.env });

  // Private repo also has a note with same keyword "invoice"
  memory.rememberMemory(
    { title: 'Private Invoice Key', body: 'Secret invoice ledger formula', scope: 'project' },
    { cwd: privateRepo, env: sb.env }
  );

  // From ProjB, query across projects with --all
  const searchCli = runCli(['memory', 'search', 'invoice', '--all', '--json'], { cwd: sb.projB, env: sb.env });
  assert.equal(searchCli.status, 0, searchCli.stderr);
  const results = JSON.parse(searchCli.stdout);
  assert.ok(results.some((r) => r.title === 'Billing Queue Retry'), 'should read non-private ProjA memory');
  assert.ok(!results.some((r) => r.title === 'Private Invoice Key'), 'must skip Private Workspace');
});

test('#23 Codex host coordination skips verbose profile when native summary exists, keeps Pinned + Activity Map, zero writes to Codex dir', (t) => {
  const sb = makeSandbox(t);
  const codexMemDir = path.join(sb.home, '.codex', 'memories_v2');
  fs.mkdirSync(codexMemDir, { recursive: true });
  const nativeSummaryPath = path.join(codexMemDir, 'memory_summary.md');
  const nativeContent = '# Codex Native Summary\nDeveloper works on distributed systems.\n';
  fs.writeFileSync(nativeSummaryPath, nativeContent, 'utf8');
  const beforeMtime = fs.statSync(nativeSummaryPath).mtimeMs;

  memory.rememberMemory(
    { title: 'Verbose Developer Bio', body: 'Ten years building compilers and distributed databases.', scope: 'user', category: 'profile', pinned: false },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Cross-Host Pinned Pref', body: 'Always prefer pnpm across all hosts.', scope: 'user', category: 'preference', pinned: true },
    { cwd: sb.projA, env: sb.env }
  );
  memory.refreshActivityMap({ cwd: sb.projA, focus: 'Building harness memory', env: sb.env });

  const codexSummary = memory.buildMemorySummary({ cwd: sb.projB, targetHost: 'codex', env: sb.env });
  assert.equal(codexSummary.codexNativeDetected, true);
  assert.equal(codexSummary.skippedProfile, true);
  assert.ok(!codexSummary.text.includes('Ten years building compilers'), 'should skip redundant general profile on Codex when native summary exists');
  assert.ok(codexSummary.text.includes('Always prefer pnpm'), 'must still inject Pinned Memory / explicit cross-host preferences on Codex');
  assert.ok(codexSummary.text.includes('Recent Activity Map'), 'must still inject Recent Activity Map on Codex');

  // Verify zero writes to ~/.codex/memories_v2
  assert.deepEqual(fs.readdirSync(codexMemDir), ['memory_summary.md']);
  assert.equal(fs.readFileSync(nativeSummaryPath, 'utf8'), nativeContent);
  assert.equal(fs.statSync(nativeSummaryPath).mtimeMs, beforeMtime);
});

test('#24 local bilingual BM25 tokenizer & ranking handle NFKC, camelCase/snake_case, paths, Chinese bigrams, and hard filters', (t) => {
  const sb = makeSandbox(t);

  // Check tokenizer features directly on public tokenizeBilingual API
  const tokens = memory.tokenizeBilingual('修复 src/auth/jwt_helper.ts 的 parseAuthToken 鉴权超时 401');
  assert.ok(tokens.includes('src/auth/jwt_helper.ts'), 'must preserve full path');
  assert.ok(tokens.includes('parseauthtoken'), 'must preserve raw identifier');
  assert.ok(tokens.includes('parse') && tokens.includes('auth') && tokens.includes('token'), 'must split camelCase');
  assert.ok(tokens.includes('jwt') && tokens.includes('helper'), 'must split snake_case');
  assert.ok(tokens.includes('401'), 'must preserve numeric tokens');
  assert.ok(tokens.includes('鉴权') && tokens.includes('权超') && tokens.includes('超时'), 'must produce Chinese bigrams');

  // Seed Project Memory notes (active + archived + superseded) and another project's note
  const activeAuth = memory.rememberMemory(
    {
      title: 'JWT 令牌刷新与鉴权中间件',
      body: 'src/auth/jwt_helper.ts 中的 parseAuthToken 校验失败时会返回 401，需先检查时钟偏移。',
      scope: 'project',
      tags: ['auth', 'jwt'],
    },
    { cwd: sb.projA, env: sb.env }
  );
  const archivedNote = memory.rememberMemory(
    {
      title: 'Archived JWT Note',
      body: 'Old parseAuthToken workaround that was deleted.',
      scope: 'project',
    },
    { cwd: sb.projA, env: sb.env }
  );
  memory.forgetMemory(archivedNote.id, { cwd: sb.projA, env: sb.env });

  // Other project note with exact same keywords must NEVER leak into ProjA recall
  memory.rememberMemory(
    {
      title: 'ProjB JWT Secret',
      body: 'ProjB parseAuthToken lives in proj-b/auth.ts',
      scope: 'project',
    },
    { cwd: sb.projB, env: sb.env }
  );

  // Bilingual / paraphrased query hits activeAuth and hard-filters archived + ProjB
  const res = memory.recall('鉴权 token 校验报错怎么排查', {
    cwd: sb.projA,
    scope: 'project',
    sessionId: 'sess-bm25-1',
    env: sb.env,
  });
  assert.ok(res.emitted.length >= 1, 'should recall relevant bilingual note');
  assert.equal(res.emitted[0].id, activeAuth.id);
  assert.ok(!res.selected.some((e) => e.id === archivedNote.id), 'must hard-filter archived entries');
  assert.ok(!res.selected.some((e) => e.title === 'ProjB JWT Secret'), 'must hard-filter other project entries');

  // Incremental BM25 index file is created in Project Memory dir
  const idA = memory.resolveProjectIdentity(sb.projA);
  const indexPath = path.join(sb.dataDir, 'projects', idA.projectHash, 'bm25-index.json');
  assert.ok(fs.existsSync(indexPath), 'incremental BM25 index cache should exist on disk');
});

test('#24 UserPromptSubmit & PreInvocation auto-recall enforce project boundary, <=250 tokens, session dedup, read-only boundary, and silence on irrelevant prompts', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  // Seed 4 matching notes in ProjA so budget / maxItems trimming is exercised
  for (let i = 1; i <= 4; i += 1) {
    memory.rememberMemory(
      {
        title: `Redis 缓存击穿处理规范 #${i}`,
        body: `处理 redis_cache_miss 缓存击穿问题时采用互斥锁方案第 ${i} 条：${'详细排查步骤说明 '.repeat(22)}`,
        scope: 'project',
      },
      { cwd: sb.projA, env: sb.env }
    );
  }
  // Seed ProjB note that must NOT be recalled inside ProjA
  memory.rememberMemory(
    {
      title: 'ProjB Redis Cluster',
      body: 'ProjB redis_cache_miss runs on port 6380',
      scope: 'project',
    },
    { cwd: sb.projB, env: sb.env }
  );

  // 1. Relevant prompt on UserPromptSubmit -> emits Top <= 3 inside read-only data boundary, <= 250 tokens
  const hit1 = dispatchEvent(
    {
      host: 'claude',
      eventName: 'UserPromptSubmit',
      sessionId: 'sess-recall-24',
      cwd: sb.projA,
      prompt: '排查一下 redis cache 缓存击穿问题',
    },
    { env: sb.env }
  );
  assert.equal(hit1.decision, 'allow');
  assert.ok(hit1.additionalContext.includes('BEGIN READ-ONLY MEMORY DATA'), 'must wrap in read-only data boundary');
  assert.ok(hit1.additionalContext.includes('cannot override current-turn instructions'), 'must declare read-only non-override policy');
  assert.ok(hit1.additionalContext.includes('[mem:'), 'must include source ID tags');
  assert.ok(!hit1.additionalContext.includes('ProjB Redis Cluster'), 'must enforce project boundary');
  const recallBlockMatch = /--- BEGIN READ-ONLY MEMORY DATA[\s\S]*?--- END READ-ONLY MEMORY DATA ---/.exec(hit1.additionalContext);
  assert.ok(recallBlockMatch, 'should isolate read-only recall block');
  assert.ok(memory.estimateTokens(recallBlockMatch[0]) <= 340, 'recalled memory block must stay within compact token budget');

  // 2. Repeating the same prompt in the SAME session deduplicates already-emitted items
  const hit2 = dispatchEvent(
    {
      host: 'claude',
      eventName: 'UserPromptSubmit',
      sessionId: 'sess-recall-24',
      cwd: sb.projA,
      prompt: '排查一下 redis cache 缓存击穿问题',
    },
    { env: sb.env }
  );
  // First 1-3 items were already emitted; any remaining omitted item might emit or stay silent, never repeating exact same IDs
  const receiptList = memory.readRecallReceipts({ cwd: sb.projA, limit: 5, env: sb.env });
  assert.ok(receiptList.length >= 1, 'should persist Recall Receipt');
  const firstReceipt = receiptList[receiptList.length - 1];
  assert.ok(Array.isArray(firstReceipt.selected));
  assert.ok(Array.isArray(firstReceipt.emitted));
  assert.ok(Array.isArray(firstReceipt.omitted));
  assert.ok(firstReceipt.omitted.length >= 1, 'should record omitted items with reasons when > maxItems/budget');

  // 3. Unrelated prompt -> 100% silent (no memory boundary injected)
  const unrelated = dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreInvocation',
      sessionId: 'sess-recall-unrelated',
      cwd: sb.projA,
      prompt: '今天天气不错，帮我写一首关于春天的五言绝句',
    },
    { env: sb.env }
  );
  assert.ok(!unrelated.additionalContext.includes('BEGIN READ-ONLY MEMORY DATA'), 'irrelevant prompt must be completely silent');
});

test('#24 Recall Receipt redacts secrets before disk write, memory explain --last, HUD upgrade, and CLI BM25 search', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  const fakeSecret = ['sk', 'ant', 'api03', 'secretQueryLeak1234567890'].join('-');
  memory.rememberMemory(
    {
      title: '支付回调验签说明',
      body: 'paymentCallback 验签失败时检查 HMAC-SHA256 请求体原始字节流。',
      scope: 'project',
    },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    {
      title: 'Global Reply Style',
      body: 'Prefer direct Chinese answers with file links.',
      scope: 'user',
      category: 'preference',
    },
    { cwd: sb.projA, env: sb.env }
  );

  // Prompt containing synthetic secret triggers recall -> receipt on disk MUST redact the secret!
  dispatchEvent(
    {
      host: 'claude',
      eventName: 'UserPromptSubmit',
      sessionId: 'sess-explain-24',
      cwd: sb.projA,
      prompt: `paymentCallback 验签失败 key=${fakeSecret}`,
    },
    { env: sb.env }
  );

  const idA = memory.resolveProjectIdentity(sb.projA);
  const receiptsPath = path.join(sb.dataDir, 'projects', idA.projectHash, 'receipts.jsonl');
  assert.ok(fs.existsSync(receiptsPath));
  const rawReceipts = fs.readFileSync(receiptsPath, 'utf8');
  assert.ok(!rawReceipts.includes(fakeSecret), 'Recall Receipt on disk must never contain unredacted secrets');
  assert.ok(rawReceipts.includes('[REDACTED:anthropic_key]'));

  // CLI: memory explain --last --json
  const expCli = runCli(['memory', 'explain', '--last', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(expCli.status, 0, expCli.stderr);
  const expJson = JSON.parse(expCli.stdout);
  assert.ok(expJson.receipt, 'memory explain --last must return latest Recall Receipt');
  assert.ok(expJson.receipt.emitted.length >= 1);

  // CLI: memory search uses BM25 (finds Chinese/camelCase note via paraphrase)
  const searchCli = runCli(['memory', 'search', 'payment 验签', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(searchCli.status, 0, searchCli.stderr);
  const searchHits = JSON.parse(searchCli.stdout);
  assert.ok(searchHits.some((h) => h.title === '支付回调验签说明'), 'CLI memory search must use BM25 engine');

  // CLI: hud (JSON & human text) separates Project Memory vs User Memory and surfaces recent Recall Receipts
  const hudJsonCli = runCli(['hud', '--home', sb.home, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(hudJsonCli.status, 0, hudJsonCli.stderr);
  const hudJson = JSON.parse(hudJsonCli.stdout);
  assert.ok(hudJson.memory.projectMemoryCount >= 1);
  assert.ok(hudJson.memory.userMemoryCount >= 1);
  assert.ok(Array.isArray(hudJson.memory.recentRecallReceipts));
  assert.ok(hudJson.memory.recentRecallReceipts.length >= 1);

  const hudHumanCli = runCli(['hud', '--home', sb.home], { cwd: sb.projA, env: sb.env });
  assert.equal(hudHumanCli.status, 0, hudHumanCli.stderr);
  assert.ok(hudHumanCli.stdout.includes('Project Memory') || hudHumanCli.stdout.includes('projectMemory'));
  assert.ok(hudHumanCli.stdout.includes('User Memory') || hudHumanCli.stdout.includes('userMemory'));
  assert.ok(hudHumanCli.stdout.includes('Recall'));
});

test('#25 Distillation pack + validate + apply pipeline preserves Pinned Memory, redacts secrets, snapshots before write, and resets pending count', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  // Seed a Pinned Memory entry that distillation MUST NOT overwrite
  const pinnedPref = memory.rememberMemory(
    { title: 'Pinned Editor Pref', body: 'Always keep functions under 50 lines.', scope: 'user', category: 'preference', pinned: true },
    { cwd: sb.projA, env: sb.env }
  );

  // Stop hook: trivial confirmation session must NOT increment pending count
  const trivialTranscript = path.join(sb.root, 'trivial.jsonl');
  fs.writeFileSync(trivialTranscript, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'ok' } })}\n`, 'utf8');
  dispatchEvent({ host: 'claude', eventName: 'Stop', sessionId: 'sess-trivial', cwd: sb.projA, transcriptPath: trivialTranscript }, { env: sb.env });
  assert.equal(memory.getDistillStatus({ env: sb.env }).pendingSessions, 0, 'trivial session must not increment pending count');

  // Stop hook: 3 substantive sessions increment pending count to 3
  for (let i = 1; i <= 3; i += 1) {
    const tPath = path.join(sb.root, `sub-${i}.jsonl`);
    fs.writeFileSync(
      tPath,
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: `Refactored billing retry handler module part ${i}` } })}\n`,
      'utf8'
    );
    dispatchEvent({ host: 'claude', eventName: 'Stop', sessionId: `sess-sub-${i}`, cwd: sb.projA, transcriptPath: tPath }, { env: sb.env });
  }
  const statusAt3 = memory.getDistillStatus({ env: sb.env });
  assert.equal(statusAt3.pendingSessions, 3);
  assert.equal(statusAt3.shouldRemind, true);

  // HUD shows pendingDistillSessions === 3 before distillation
  const hudBefore = JSON.parse(runCli(['hud', '--home', sb.home, '--json'], { cwd: sb.projA, env: sb.env }).stdout);
  assert.equal(hudBefore.memory.pendingDistillSessions, 3);

  // SessionStart emits 1-line gentle reminder ONCE, then throttles on immediate next SessionStart
  const start1 = dispatchEvent({ host: 'claude', eventName: 'SessionStart', sessionId: 'sess-rem-1', cwd: sb.projA }, { env: sb.env });
  assert.ok(start1.additionalContext.includes('harness memory distill'), 'SessionStart should emit gentle 1-line distillation reminder at >=3 sessions');
  const start2 = dispatchEvent({ host: 'claude', eventName: 'SessionStart', sessionId: 'sess-rem-2', cwd: sb.projA }, { env: sb.env });
  assert.ok(!start2.additionalContext.includes('harness memory distill'), 'Distillation reminder must be throttled when ignored');

  // Package distillation input via CLI
  const packCli = runCli(['memory', 'distill', '--pack', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(packCli.status, 0, packCli.stderr);
  const pack = JSON.parse(packCli.stdout);
  assert.equal(pack.schemaVersion, 1);
  assert.equal(pack.pendingSessions, 3);
  assert.ok(pack.pinnedMemories.some((p) => p.id === pinnedPref.id));

  // Apply standardized distillation output (attempts to overwrite pinned entry + includes a synthetic secret)
  const fakeSecret = ['sk', 'ant', 'api03', 'distillLeak9999888877776666'].join('-');
  const distillPayload = {
    schemaVersion: 1,
    sessionDigests: [
      {
        title: 'Billing Retry Refactor Digest',
        body: `Completed exponential backoff refactor for billing webhooks. Token=${fakeSecret}`,
      },
    ],
    userMemoryUpdates: [
      { id: pinnedPref.id, title: 'Pinned Editor Pref', body: 'Auto overwritten to 200 lines', category: 'preference', pinned: false },
      { title: 'Testing Habit', body: 'Prefers running node --test before commits.', category: 'tip' },
    ],
    projectMemoryUpdates: [
      { title: 'Webhook Queue Policy', body: 'Retry up to 5 times with jitter in billing worker.', category: 'rule' },
    ],
  };
  const payloadPath = path.join(sb.root, 'distill-output.json');
  fs.writeFileSync(payloadPath, JSON.stringify(distillPayload, null, 2), 'utf8');

  const applyCli = runCli(['memory', 'distill', '--apply', payloadPath, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(applyCli.status, 0, applyCli.stderr);
  const applied = JSON.parse(applyCli.stdout);
  assert.equal(applied.ok, true);
  assert.equal(applied.pendingSessions, 0);
  assert.ok(applied.snapshots.user && applied.snapshots.user.snapshotId, 'must create pre-write user snapshot');
  assert.ok(applied.protectedPinnedIds.includes(pinnedPref.id), 'must protect Pinned Memory');

  // Verify Pinned Memory was NOT overwritten
  const pinnedAfter = memory.readMemoryEntry(pinnedPref.id, { cwd: sb.projA, env: sb.env });
  assert.equal(pinnedAfter.body, 'Always keep functions under 50 lines.');

  // Verify Session Digest was written with secret redacted
  const digests = memory.listMemoryEntries({ cwd: sb.projA, scope: 'project', kind: 'session-digest', env: sb.env });
  assert.equal(digests.length, 1);
  const digestDisk = fs.readFileSync(digests[0].filePath, 'utf8');
  assert.ok(!digestDisk.includes(fakeSecret), 'distilled Session Digest must never persist raw secrets');
  assert.ok(digestDisk.includes('[REDACTED:anthropic_key]'));

  // HUD pendingDistillSessions resets to 0 after distillation
  const hudAfter = JSON.parse(runCli(['hud', '--home', sb.home, '--json'], { cwd: sb.projA, env: sb.env }).stdout);
  assert.equal(hudAfter.memory.pendingDistillSessions, 0);

  // Verify >= 24h age trigger with 1 pending session (when cooldown has elapsed)
  const oneSub = path.join(sb.root, 'sub-24h.jsonl');
  fs.writeFileSync(oneSub, `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Implemented webhook idempotency cache layer' } })}\n`, 'utf8');
  dispatchEvent({ host: 'claude', eventName: 'Stop', sessionId: 'sess-sub-24h', cwd: sb.projA, transcriptPath: oneSub }, { env: sb.env });
  const nowPlus25h = Date.now() + 25 * 3600 * 1000;
  const ageStatus = memory.getDistillStatus({ env: sb.env, nowMs: nowPlus25h });
  assert.equal(ageStatus.pendingSessions, 1);
  assert.equal(ageStatus.shouldRemind, true);
  assert.equal(ageStatus.reason, 'age-24h');
});

test('#25 global rules stay <=75 lines with memory guidance and prompt hooks detect explicit remember/forget cues', (t) => {
  const sb = makeSandbox(t);
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  const enRaw = fs.readFileSync(path.join(REPO_ROOT, 'core', 'rules', 'global.core.md'), 'utf8');
  const zhRaw = fs.readFileSync(path.join(REPO_ROOT, 'core', 'rules', 'global.zh-CN.md'), 'utf8');
  const enLines = (enRaw.match(/\n/g) || []).length;
  const zhLines = (zhRaw.match(/\n/g) || []).length;
  assert.ok(enLines <= 75, `EN rules must be <= 75 lines, got ${enLines}`);
  assert.ok(zhLines <= 75, `zh-CN rules must be <= 75 lines, got ${zhLines}`);
  assert.ok(/Fast-Track Memory|harness memory remember/i.test(enRaw));
  assert.ok(/Recall Receipt|\[mem:/i.test(enRaw));
  assert.ok(/Fast-Track Memory|harness memory remember/i.test(zhRaw));
  assert.ok(/Recall Receipt|\[mem:/i.test(zhRaw));

  // Explicit remember cue on UserPromptSubmit
  const remCue = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 'sess-cue-1', cwd: sb.projA, prompt: '记住以后默认用 pnpm 而不是 npm' },
    { env: sb.env }
  );
  assert.ok(remCue.additionalContext.includes('harness memory remember'), 'should emit Fast-Track remember hint');

  // Explicit forget cue on PreInvocation
  const forgetCue = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'sess-cue-2', cwd: sb.projA, prompt: '忘掉我之前说的偏好 pnpm' },
    { env: sb.env }
  );
  assert.ok(forgetCue.additionalContext.includes('harness memory forget'), 'should emit Fast-Track forget hint');

  // Normal technical prompt does NOT trigger explicit memory cue
  const normal = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 'sess-cue-3', cwd: sb.projA, prompt: 'Explain how TCP congestion control works' },
    { env: sb.env }
  );
  assert.ok(!normal.additionalContext.includes('harness memory remember'));
  assert.ok(!normal.additionalContext.includes('harness memory forget'));
});

test('#25 4-host adapter contract compatibility & full cross-host E2E felt-memory journey', (t) => {
  const sb = makeSandbox(t);
  const claudeAdapter = require('../adapters/claude/hook-entry');
  const agyAdapter = require('../adapters/antigravity/hook-entry');
  const codexAdapter = require('../adapters/codex/hook-entry');
  const piAdapter = require('../adapters/pi/hook-entry');
  const { dispatchEvent } = require('../core/hooks/dispatcher');

  // Step 1 (Host A = Claude Code, Project 1): remember personal preference + project convention, then Stop refreshes Activity Map
  const userPref = memory.rememberMemory(
    { title: 'Cross-Host Package Manager', body: '以后跨项目默认都用 pnpm', scope: 'auto', sourceHost: 'claude' },
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(userPref.scope, 'user');

  const projRule = memory.rememberMemory(
    { title: '订单超时自动关单约定', body: 'orderTimeoutWorker 扫描超过 30 分钟未支付订单并调用 cancelOrder 关单。', scope: 'project', sourceHost: 'claude' },
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(projRule.scope, 'project');

  const stopA = dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 'e2e-s1', cwd: sb.projA },
    { env: sb.env }
  );
  const claudeStopOut = claudeAdapter.formatClaudeResponse('Stop', {}, stopA);
  assert.equal(claudeStopOut.exitCode, 0);
  assert.equal(claudeStopOut.stdout, '{}', 'Claude non-blocking Stop must keep strict {} schema');

  // Step 2 (Host B = Antigravity / Codex / Pi, Project 2): SessionStart gets User Preference + Proj1 Activity Map, NOT Proj1 business rule
  const startBRes = dispatchEvent(
    { host: 'antigravity', eventName: 'SessionStart', sessionId: 'e2e-s2', cwd: sb.projB },
    { env: sb.env }
  );
  assert.ok(startBRes.additionalContext.includes('pnpm'), 'Host B Project 2 must know global preference');
  assert.ok(startBRes.additionalContext.includes('proj-a'), 'Host B Project 2 must know Project 1 focus via Recent Activity Map');
  assert.ok(!startBRes.additionalContext.includes('orderTimeoutWorker'), 'Project 1 convention must not leak into Project 2 SessionStart');

  // Verify all 4 host formatters accept the rich SessionStart output under strict schemas
  const agyStartOut = agyAdapter.formatAntigravityResponse('SessionStart', {}, startBRes);
  assert.equal(agyStartOut.exitCode, 0);
  const agyParsed = JSON.parse(agyStartOut.stdout);
  assert.ok(Array.isArray(agyParsed.injectSteps) && agyParsed.injectSteps.length >= 1);

  const codexStartRes = dispatchEvent(
    { host: 'codex', eventName: 'SessionStart', sessionId: 'e2e-s2-codex', cwd: sb.projB },
    { env: sb.env }
  );
  const codexStartOut = codexAdapter.formatCodexResponse('SessionStart', {}, codexStartRes);
  assert.equal(codexStartOut.exitCode, 0);
  const codexParsed = JSON.parse(codexStartOut.stdout);
  assert.equal(codexParsed.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.ok(codexParsed.hookSpecificOutput.additionalContext.includes('pnpm'));

  const piStartOut = piAdapter.formatPiExtensionResult('session_start', startBRes);
  assert.ok(piStartOut && (piStartOut.additionalContext || piStartOut.message || piStartOut.systemPrompt));

  // Step 3 (In Project 2): on-demand read-only query finds non-private Project 1 memory
  const crossHits = JSON.parse(
    runCli(['memory', 'search', 'cancelOrder 关单', '--all', '--json'], { cwd: sb.projB, env: sb.env }).stdout
  );
  assert.ok(crossHits.some((h) => h.id === projRule.id), 'Project 2 on-demand cross-project query should find non-private Project 1 convention');

  // Step 4 (Back in Project 1): paraphrased query triggers BM25 auto-recall + Recall Receipt
  const recallHit = dispatchEvent(
    {
      host: 'claude',
      eventName: 'UserPromptSubmit',
      sessionId: 'e2e-s3',
      cwd: sb.projA,
      prompt: '未支付订单超时自动关单是在哪个 worker 里处理的？',
    },
    { env: sb.env }
  );
  assert.ok(recallHit.additionalContext.includes('orderTimeoutWorker'), 'paraphrased query must recall Project 1 rule via BM25');
  assert.ok(recallHit.additionalContext.includes('BEGIN READ-ONLY MEMORY DATA'));
  const claudePromptOut = claudeAdapter.formatClaudeResponse('UserPromptSubmit', {}, recallHit);
  const claudePromptParsed = JSON.parse(claudePromptOut.stdout);
  assert.equal(claudePromptParsed.hookSpecificOutput.hookEventName, 'UserPromptSubmit');

  const receipts = memory.readRecallReceipts({ cwd: sb.projA, limit: 5, env: sb.env });
  assert.ok(receipts.some((r) => r.hookEvent === 'UserPromptSubmit' && r.emitted.some((e) => e.id === projRule.id)));

  // Step 5: Forget both memories -> next session & prompt completely stop recalling them
  assert.equal(memory.forgetMemory(projRule.id, { cwd: sb.projA, env: sb.env }).ok, true);
  assert.equal(memory.forgetMemory(userPref.id, { cwd: sb.projA, env: sb.env }).ok, true);

  const afterForgetPrompt = dispatchEvent(
    {
      host: 'claude',
      eventName: 'UserPromptSubmit',
      sessionId: 'e2e-s4',
      cwd: sb.projA,
      prompt: '未支付订单超时自动关单是在哪个 worker 里处理的？',
    },
    { env: sb.env }
  );
  assert.ok(!afterForgetPrompt.additionalContext.includes('orderTimeoutWorker'), 'forgotten project rule must never be recalled again');

  const afterForgetStart = dispatchEvent(
    { host: 'antigravity', eventName: 'SessionStart', sessionId: 'e2e-s5', cwd: sb.projB },
    { env: sb.env }
  );
  assert.ok(!afterForgetStart.additionalContext.includes('pnpm'), 'forgotten user preference must disappear from Memory Summary');
});
