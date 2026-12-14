'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const REPO_ROOT = path.resolve(__dirname, '..');
const memory = require(path.join(REPO_ROOT, 'core', 'memory'));
const { evaluateProposalGate } = require(path.join(REPO_ROOT, 'core', 'evolve', 'gate'));
const { runDistillWorker } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
const { dispatchEvent } = require(path.join(REPO_ROOT, 'core', 'hooks', 'dispatcher'));

function makeSandbox(t, prefix = 'harness-repairs-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const home = path.join(root, 'fake-home');
  const dataDir = path.join(home, '.local', 'share', 'boring-harness');
  const projA = path.join(root, 'proj-alpha');
  const projB = path.join(root, 'proj-beta');
  for (const d of [home, dataDir, projA, projB]) {
    fs.mkdirSync(d, { recursive: true });
  }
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

test('Repair #2: multi-line YAML secret block is rejected by distill.js, worker, and evolve Eval-Gate without JSON.stringify bypass', async (t) => {
  const sb = makeSandbox(t, 'harness-repair-yaml-');
  const yamlSecretBlock = 'api_key: |\n  super_secret_prod_token_9876543210';

  // 1. core/memory/distill.js validateDistillationOutput rejects multi-line YAML secret in memorySummary
  const distillVal = memory.validateDistillationOutput(
    { memorySummary: yamlSecretBlock },
    { cwd: sb.projA, rejectSecrets: true, env: sb.env }
  );
  assert.equal(distillVal.ok, false, 'distill.js must reject multi-line YAML secret in memorySummary');
  assert.ok(distillVal.secretFindings.length > 0);

  // 2. Background Distillation Worker rejects multi-line YAML secret in memorySummary and NEVER writes it to memory_summary.md
  memory.recordCompletedSession({
    cwd: sb.projA,
    sessionId: 'sess-yaml-1',
    userMessages: ['Refactored deployment pipeline configuration'],
    env: sb.env,
  });
  const workerEnv = {
    ...sb.env,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({ memorySummary: yamlSecretBlock }),
        },
      }],
    }),
  });
  const workerRes = await runDistillWorker({ cwd: sb.projA, env: workerEnv, fetchImpl: fakeFetch });
  assert.equal(workerRes.ok, false, 'worker must reject multi-line YAML secret block');
  assert.equal(workerRes.code, 'SECRET_DETECTED');
  const summaryPath = path.join(sb.dataDir, 'user', 'memory_summary.md');
  if (fs.existsSync(summaryPath)) {
    assert.equal(fs.readFileSync(summaryPath, 'utf8').includes('super_secret_prod_token_9876543210'), false);
  }

  // 3. core/evolve/gate.js evaluateProposalGate rejects raw multi-line YAML secret in proposal payload
  const gateRes = evaluateProposalGate(
    {
      id: 'prop-yaml-secret',
      kind: 'instinct',
      scope: 'project',
      title: 'Deployment note',
      payload: {
        instinct: {
          title: 'Deploy config',
          action: `Always configure:\n${yamlSecretBlock}`,
          scope: 'project',
          confidence: 0.8,
        },
      },
      evidence: [],
    },
    { cwd: sb.projA, env: sb.env, persistTelemetry: false }
  );
  const secretCheck = gateRes.checks.find((c) => c.name === 'gate:zero-secrets');
  assert.ok(secretCheck);
  assert.equal(secretCheck.ok, false, 'Eval-Gate must reject raw multi-line YAML secret block');
  assert.equal(gateRes.ok, false);
});

test('Repair #1: phase2-bridge is lean without pre-merge shims; worker distillation feeds canonical User Memory, SessionStart, and preserves Recent Activity Map', async (t) => {
  const sb = makeSandbox(t, 'harness-repair-bridge-');

  const bridgeSrc = fs.readFileSync(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge.js'), 'utf8');
  assert.equal(bridgeSrc.includes('tryLoadOptionalModule'), false, 'phase2-bridge.js must not contain pre-merge tryLoadOptionalModule shim');
  assert.ok(bridgeSrc.split(/\r?\n/).length < 300, `phase2-bridge.js should stay lean (<300 lines), got ${bridgeSrc.split(/\r?\n/).length}`);

  // Seed Project A activity map + substantive session
  memory.refreshActivityMap({ cwd: sb.projA, focus: 'Working on payment webhook retries', env: sb.env });
  memory.recordCompletedSession({
    cwd: sb.projA,
    sessionId: 'sess-bridge-1',
    userMessages: ['Please remember concise Chinese explanations for all reviews'],
    env: sb.env,
  });

  const workerEnv = {
    ...sb.env,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };
  const fakeFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            sessionDigest: {
              title: 'Webhook Review Consolidation',
              summary: 'Consolidated webhook retry guidance.',
            },
            memorySummary: {
              userPreferences: ['Worker distilled preference alpha'],
            },
          }),
        },
      }],
    }),
  });

  const workerRes = await runDistillWorker({ cwd: sb.projA, env: workerEnv, fetchImpl: fakeFetch });
  assert.equal(workerRes.ok, true, workerRes.error || JSON.stringify(workerRes));

  // No parallel <dataDir>/memory/ fallback directory should be created
  assert.equal(fs.existsSync(path.join(sb.dataDir, 'memory')), false, 'must not create legacy parallel <dataDir>/memory/ directory');

  // memory_summary.md on disk preserves Recent Activity Map AND includes worker-distilled preference
  const summaryPath = path.join(sb.dataDir, 'user', 'memory_summary.md');
  const summaryDisk = fs.readFileSync(summaryPath, 'utf8');
  assert.ok(summaryDisk.includes('Worker distilled preference alpha'), 'memory_summary.md must include distilled preference');
  assert.ok(summaryDisk.includes('Recent Activity Map'), 'memory_summary.md must preserve Recent Activity Map');
  assert.ok(summaryDisk.includes('proj-alpha'), 'Recent Activity Map must retain proj-alpha');

  // SessionStart actually sees worker-distilled preference from canonical User Memory!
  const startB = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'sess-start-after-worker', cwd: sb.projB },
    { env: sb.env }
  );
  assert.ok(
    startB.additionalContext.includes('Worker distilled preference alpha'),
    'SessionStart must see worker-distilled User Memory preferences'
  );
});


test('Repair #3: Private Workspace (.harness-private) is isolated across --all recall, activity-map, promotions, Stop hook, and background Distillation Worker', async (t) => {
  const sb = makeSandbox(t, 'harness-repair-private-');
  const { spawnDistillWorkerIfNeeded } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { handleStop } = require(path.join(REPO_ROOT, 'core', 'hooks', 'lifecycle'));

  const privateDotRepo = path.join(sb.root, 'nda-dot-repo');
  fs.mkdirSync(privateDotRepo, { recursive: true });
  // Marked ONLY via .harness-private file (NOT in private-workspaces.json!)
  fs.writeFileSync(path.join(privateDotRepo, '.harness-private'), 'confidential\n', 'utf8');

  // Write identical rule in projA and privateDotRepo to test cross-project recall, query, cold-start, and promotion detection
  const sharedRuleBody = 'Always route payroll batches through internal-vault-99 service.';
  memory.rememberMemory(
    { title: 'Payroll Routing Rule', body: sharedRuleBody, scope: 'project', category: 'rule' },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Payroll Routing Rule', body: sharedRuleBody, scope: 'project', category: 'rule' },
    { cwd: privateDotRepo, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Secret NDA Token Flow', body: 'nda-omega-7711 runs exclusively inside confidential payroll enclave.', scope: 'project', category: 'fact' },
    { cwd: privateDotRepo, env: sb.env }
  );

  // 1. Cross-project --all BM25 recall from projB must NOT return privateDotRepo entry
  const privHash = memory.resolveProjectIdentity(privateDotRepo).projectHash;
  const recalledAll = memory.recall('nda-omega-7711 confidential enclave', {
    cwd: sb.projB,
    scope: 'all',
    includeAllProjects: true,
    minScore: 0.01,
    recordReceipt: false,
    env: sb.env,
  });
  assert.equal(recalledAll.emitted.length, 0, 'cross-project --all BM25 recall must exclude .harness-private workspace');
  const recalledSharedTerm = memory.recall('payroll internal-vault-99', {
    cwd: sb.projB,
    scope: 'all',
    includeAllProjects: true,
    minScore: 0.01,
    recordReceipt: false,
    env: sb.env,
  });
  assert.equal(
    recalledSharedTerm.emitted.some((e) => e.projectHash === privHash),
    false,
    'cross-project --all BM25 recall must never emit entries from .harness-private workspace even on shared terms'
  );

  // 2. queryCrossProjectMemory(--all) from projB must NOT return privateDotRepo entry
  const crossQuery = memory.queryCrossProjectMemory('nda-omega-7711', {
    cwd: sb.projB,
    all: true,
    env: sb.env,
  });
  assert.equal(crossQuery.length, 0, 'queryCrossProjectMemory must exclude .harness-private workspace');

  // 3. previewColdStartActivityMap must exclude privateDotRepo even when discovered from disk
  const coldPreview = memory.previewColdStartActivityMap({ env: sb.env });
  assert.equal(
    coldPreview.included.some((p) => p.projectHash === privHash),
    false,
    'cold-start discovery must exclude .harness-private workspace'
  );

  // 4. detectPromotionCandidates must NOT count privateDotRepo toward >= 2 projects
  const promotions = memory.detectPromotionCandidates({ env: sb.env, minProjects: 2 });
  assert.equal(
    promotions.some((c) => c.body.includes('internal-vault-99')),
    false,
    'detectPromotionCandidates must exclude .harness-private workspace'
  );

  // 5. Stop hook in privateDotRepo must NOT enqueue pending sessions OR spawn background worker
  const tPath = path.join(sb.root, 'private-transcript.jsonl');
  fs.writeFileSync(
    tPath,
    `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'Updated secret NDA payroll integration handler' } })}\n`,
    'utf8'
  );
  const workerEnv = {
    ...sb.env,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
    HARNESS_DISABLED_HOOKS: 'H22',
  };
  let spawnCount = 0;
  const fakeSpawn = () => {
    spawnCount += 1;
    return { pid: 12345, unref() {} };
  };
  handleStop(
    { cwd: privateDotRepo, sessionId: 'priv-stop-1', host: 'claude', transcriptPath: tPath },
    { env: workerEnv, spawnWorker: fakeSpawn }
  );
  assert.equal(spawnCount, 0, 'Stop hook must never spawn worker for Private Workspace');
  assert.equal(memory.getDistillStatus({ env: sb.env }).pendingSessions, 0, 'Stop hook must never enqueue Private Workspace session');

  // 6. Direct spawnDistillWorkerIfNeeded & runDistillWorker must skip Private Workspace even if snapshot files exist on disk
  const spawnRes = spawnDistillWorkerIfNeeded({ cwd: privateDotRepo, env: workerEnv, spawnImpl: fakeSpawn });
  assert.equal(spawnRes.spawned, false);
  assert.equal(spawnRes.reason, 'private-workspace');
  assert.equal(spawnCount, 0);

  let fetchCalled = false;
  const runRes = await runDistillWorker({
    cwd: privateDotRepo,
    env: workerEnv,
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('must not call fetch for private workspace');
    },
  });
  assert.equal(runRes.ok, true);
  assert.equal(runRes.skipped, true);
  assert.equal(runRes.reason, 'private-workspace');
  assert.equal(fetchCalled, false);
});

test('Repair #4: composite scope=all snapshots are isolated from scope=user and from other projects on list and rollback', (t) => {
  const sb = makeSandbox(t, 'harness-repair-snap-');

  const userU1 = memory.rememberMemory(
    { title: 'User Pref 1', body: 'Initial user pref.', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );
  const entryA1 = memory.rememberMemory(
    { title: 'ProjA Entry 1', body: 'Initial Project A entry.', scope: 'project', category: 'fact' },
    { cwd: sb.projA, env: sb.env }
  );

  // Create composite scope='all' snapshot in Project A
  const snapAllA = memory.createMemorySnapshot({ scope: 'all', cwd: sb.projA, reason: 'codex-import', env: sb.env });
  assert.equal(snapAllA.ok, true);

  // User adds newer Project A entry AFTER snapAllA
  const entryA2 = memory.rememberMemory(
    { title: 'ProjA Entry 2', body: 'Newer Project A entry that must survive.', scope: 'project', category: 'fact' },
    { cwd: sb.projA, env: sb.env }
  );

  // 1. listMemorySnapshots({ scope: 'user' }) must NEVER return scope='all' snapshots
  const userSnapsBefore = memory.listMemorySnapshots({ scope: 'user', cwd: sb.projA, env: sb.env });
  assert.equal(userSnapsBefore.some((s) => s.snapshotId === snapAllA.snapshotId), false, 'scope=user listing must exclude scope=all snapshots');

  // 2. Rollback --scope user when only snapAllA exists must NOT select snapAllA or delete entryA2
  const rbUserNone = memory.rollbackMemorySnapshot('latest', { scope: 'user', cwd: sb.projA, env: sb.env });
  assert.equal(rbUserNone.ok, false, 'scope=user rollback must fail cleanly when no scope=user snapshot exists');
  assert.ok(memory.readMemoryEntry(entryA2.id, { cwd: sb.projA, env: sb.env }), 'Project A entryA2 must not be deleted by scope=user rollback');

  // 3. Create a true scope='user' snapshot, add userU2, then rollback --scope user -> removes userU2, preserves entryA2
  const snapUser = memory.createMemorySnapshot({ scope: 'user', cwd: sb.projA, reason: 'user-write', env: sb.env });
  const userU2 = memory.rememberMemory(
    { title: 'User Pref 2', body: 'Temporary user pref.', scope: 'user', category: 'preference' },
    { cwd: sb.projA, env: sb.env }
  );
  const rbUser = memory.rollbackMemorySnapshot('latest', { scope: 'user', cwd: sb.projA, env: sb.env });
  assert.equal(rbUser.ok, true);
  assert.equal(rbUser.snapshotId, snapUser.snapshotId);
  assert.equal(memory.readMemoryEntry(userU2.id, { cwd: sb.projA, env: sb.env }), null);
  assert.ok(memory.readMemoryEntry(userU1.id, { cwd: sb.projA, env: sb.env }));
  assert.ok(memory.readMemoryEntry(entryA2.id, { cwd: sb.projA, env: sb.env }), 'scope=user rollback must never delete Project A files');

  // 4. From Project B, listing or rolling back scope='all' must NEVER select Project A's composite snapshot or mutate Project A
  const snapsAllB = memory.listMemorySnapshots({ scope: 'all', cwd: sb.projB, env: sb.env });
  assert.equal(snapsAllB.length, 0, 'Project B must not see Project A composite snapshots');

  const rbAllB = memory.rollbackMemorySnapshot('latest', { scope: 'all', cwd: sb.projB, env: sb.env });
  assert.equal(rbAllB.ok, false, 'Project B scope=all rollback must not select Project A snapshot');
  assert.ok(memory.readMemoryEntry(entryA2.id, { cwd: sb.projA, env: sb.env }), 'Project A entryA2 must remain intact');

  const rbAllBExplicit = memory.rollbackMemorySnapshot(snapAllA.snapshotId, { scope: 'all', cwd: sb.projB, env: sb.env });
  assert.equal(rbAllBExplicit.ok, false, 'Project B must not be able to rollback Project A snapshot by ID');
  assert.ok(memory.readMemoryEntry(entryA2.id, { cwd: sb.projA, env: sb.env }));

  // 5. Rolling back snapAllA from Project A itself succeeds cleanly and removes entryA2 while restoring entryA1
  const rbAllA = memory.rollbackMemorySnapshot(snapAllA.snapshotId, { scope: 'all', cwd: sb.projA, env: sb.env });
  assert.equal(rbAllA.ok, true);
  assert.ok(memory.readMemoryEntry(entryA1.id, { cwd: sb.projA, env: sb.env }));
  assert.equal(memory.readMemoryEntry(entryA2.id, { cwd: sb.projA, env: sb.env }), null);
});

test('Repair #5: Codex import and non-explicit sources never archive or overwrite existing Pinned Memory on conflictKey or title', (t) => {
  const sb = makeSandbox(t, 'harness-repair-codex-pin-');

  // 1. Seed a Pinned Memory entry with package-manager=pnpm
  const pinnedEntry = memory.rememberMemory(
    {
      title: 'Global Tooling',
      body: 'Always use pnpm globally.',
      scope: 'user',
      category: 'preference',
      pinned: true,
    },
    { cwd: sb.projA, env: sb.env }
  );

  // 2. Import Codex memory with DIFFERENT title but conflicting package-manager=yarn
  const codexDir = path.join(sb.home, '.codex', 'memories_v2');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'memory_summary.md'),
    '## User preferences\n- Prefer yarn for JS repos.\n',
    'utf8'
  );

  const importRes = memory.importCodexMemory({ cwd: sb.projA, env: sb.env });
  assert.equal(importRes.ok, true);
  assert.equal(importRes.added, 1);

  // Verify imported entry is recorded with source='codex-import' (NOT 'explicit') and pinned=false
  const importedSaved = memory.readMemoryEntry(importRes.items[0].id, { cwd: sb.projA, env: sb.env });
  assert.ok(importedSaved);
  assert.equal(importedSaved.source, 'codex-import', 'Codex import must persist source=codex-import');
  assert.equal(importedSaved.pinned, false);

  // Pinned entry MUST remain active and NOT archived/superseded!
  const pinnedAfterImport = memory.readMemoryEntry(pinnedEntry.id, { cwd: sb.projA, env: sb.env });
  assert.equal(pinnedAfterImport.status, 'active', 'Codex import must NEVER archive Pinned Memory on conflict topic');
  assert.equal(pinnedAfterImport.supersededBy, null);
  assert.equal(pinnedAfterImport.body, 'Always use pnpm globally.');

  // Precedence still respects Pinned Memory (pnpm) over non-pinned codex-import (yarn)
  const prec = memory.resolveMemoryPrecedence({ cwd: sb.projA, env: sb.env });
  const pmDecision = prec.decisions.find((d) => d.topic === 'package-manager');
  assert.ok(pmDecision);
  assert.equal(pmDecision.winner, 'pnpm', 'Pinned User Memory must win over non-pinned codex-import on same tier');

  // 3. Non-explicit sources (distill, codex-import, auto-sync) must NEVER overwrite or archive Pinned Memory by id, title, or conflictKey
  memory.rememberMemory(
    { id: pinnedEntry.id, title: 'Global Tooling', body: 'Auto switched to npm', scope: 'user', source: 'distill' },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Global Tooling', body: 'Auto switched to npm', scope: 'user', source: 'codex-import' },
    { cwd: sb.projA, env: sb.env }
  );
  memory.rememberMemory(
    { title: 'Other Title', body: 'Use npm everywhere', scope: 'user', source: 'auto-sync' },
    { cwd: sb.projA, env: sb.env }
  );
  const pinnedAfterNonExplicit = memory.readMemoryEntry(pinnedEntry.id, { cwd: sb.projA, env: sb.env });
  assert.equal(pinnedAfterNonExplicit.status, 'active');
  assert.equal(pinnedAfterNonExplicit.body, 'Always use pnpm globally.');

  // 4. Explicit user-authored write STILL supersedes old preference cleanly
  const explicitOverride = memory.rememberMemory(
    { title: 'Updated Tooling', body: 'Always use bun globally.', scope: 'user', source: 'explicit' },
    { cwd: sb.projA, env: sb.env }
  );
  assert.ok(explicitOverride.supersedes.includes(pinnedEntry.id));
  assert.equal(memory.readMemoryEntry(pinnedEntry.id, { cwd: sb.projA, env: sb.env }).status, 'archived');
});

test('Repair #6: distill-state.json removes only packaged sessions on apply, preserving overflow and concurrent sessions', async (t) => {
  const sb = makeSandbox(t, 'harness-repair-queue-');

  // Record 12 pending sessions (exceeding default maxSessions=10)
  for (let i = 1; i <= 12; i += 1) {
    memory.recordCompletedSession({
      cwd: sb.projA,
      sessionId: `sess-q-${i}`,
      userMessages: [`Completed refactor step ${i} for settlement worker`],
      env: sb.env,
    });
  }
  assert.equal(memory.getDistillStatus({ env: sb.env }).pendingSessions, 12);

  // Package maxSessions=10 (packages last 10: sess-q-3..sess-q-12, leaving overflow sess-q-1, sess-q-2)
  const pack = memory.packageDistillationInput({ cwd: sb.projA, maxSessions: 10, env: sb.env });
  assert.equal(pack.sessions.length, 10);
  assert.equal(pack.packagedSessions.length, 10);

  // Concurrent session finishes in Project B while distillation is in flight!
  memory.recordCompletedSession({
    cwd: sb.projB,
    sessionId: 'sess-concurrent-b',
    userMessages: ['Implemented GraphQL rate limiter in Project B'],
    env: sb.env,
  });
  assert.equal(memory.getDistillStatus({ env: sb.env }).pendingSessions, 13);

  // Apply with exact packagedSessions -> removes ONLY the 10 packaged sessions; leaves 2 overflow + 1 concurrent = 3
  const applied = memory.applyDistillationOutput(
    {
      schemaVersion: 1,
      sessionDigests: [{ title: 'Batch 1 Digest', body: 'Consolidated 10 sessions.' }],
    },
    {
      cwd: sb.projA,
      processedSessions: pack.packagedSessions,
      env: sb.env,
    }
  );
  assert.equal(applied.ok, true);
  assert.equal(applied.pendingSessions, 3);

  const remaining = memory.getDistillStatus({ env: sb.env });
  assert.equal(remaining.pendingSessions, 3);
  const remainingIds = remaining.pendingSessionList.map((s) => s.sessionId).sort();
  assert.deepEqual(remainingIds, ['sess-concurrent-b', 'sess-q-1', 'sess-q-2']);

  // Also test worker in-flight concurrency: a new session arrives while HTTP fetch is awaiting!
  const workerEnv = {
    ...sb.env,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };
  const concurrentFetch = async () => {
    memory.recordCompletedSession({
      cwd: sb.projA,
      sessionId: 'sess-arrived-mid-flight',
      userMessages: ['Fixed caching invalidation bug while worker was busy'],
      env: sb.env,
    });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              sessionDigest: { title: 'Batch 2 Digest', summary: 'Consolidated remaining 3 sessions.' },
            }),
          },
        }],
      }),
    };
  };
  const workerRes = await runDistillWorker({ cwd: sb.projA, env: workerEnv, fetchImpl: concurrentFetch });
  assert.equal(workerRes.ok, true);

  const afterWorker = memory.getDistillStatus({ env: sb.env });
  assert.equal(afterWorker.pendingSessions, 1, 'session recorded while worker was in flight must NOT be wiped');
  assert.equal(afterWorker.pendingSessionList[0].sessionId, 'sess-arrived-mid-flight');
});

test('Repair #7: fitFinalContextOutput never truncates away --- END READ-ONLY MEMORY DATA --- boundary marker', () => {
  const longBody = Array.from({ length: 80 }, (_, i) => `- [mem:u${i}] Long historical memory entry number ${i}`).join('\n');
  const wrapped = memory.wrapReadOnlyMemory(longBody, { label: 'Memory Summary', sourceIds: ['u1'] });

  // 1. Truncated content section keeps BOTH BEGIN and END markers within maxChars
  const fittedContent = memory.fitFinalContextOutput({
    header: '[Harness Session Context]',
    sections: [
      { id: 'memorySummary', heading: '## Memory Summary', priority: 90, content: wrapped, allowTruncate: true },
    ],
    maxChars: 500,
  });
  assert.ok(fittedContent.text.length <= 500, `output ${fittedContent.text.length} exceeded 500`);
  assert.equal(fittedContent.truncated, true);
  assert.ok(fittedContent.text.includes(memory.READONLY_MEMORY_BEGIN), 'BEGIN marker must remain');
  assert.ok(fittedContent.text.includes(memory.READONLY_MEMORY_END), 'END marker must remain intact on truncation');

  // 2. Truncated items section keeps BOTH BEGIN and END markers within maxChars
  const fittedItems = memory.fitFinalContextOutput({
    header: '[Harness Session Context]',
    sections: [
      { id: 'recalled', heading: '## Recalled', priority: 90, items: [wrapped], allowTruncate: true },
    ],
    maxChars: 500,
  });
  assert.ok(fittedItems.text.length <= 500);
  assert.equal(fittedItems.truncated, true);
  assert.ok(fittedItems.text.includes(memory.READONLY_MEMORY_BEGIN));
  assert.ok(fittedItems.text.includes(memory.READONLY_MEMORY_END));

  // 3. Ultra-tight budget never emits an unclosed BEGIN without END
  const fittedTiny = memory.fitFinalContextOutput({
    header: '[Harness]',
    sections: [
      { id: 'memorySummary', heading: '## Memory Summary', priority: 90, content: wrapped, allowTruncate: true },
    ],
    maxChars: 120,
  });
  assert.ok(fittedTiny.text.length <= 120);
  if (fittedTiny.text.includes(memory.READONLY_MEMORY_BEGIN)) {
    assert.ok(fittedTiny.text.includes(memory.READONLY_MEMORY_END), 'must never emit unclosed BEGIN marker');
  }
});

test('Repair #8: H13 default check-only mode reports formatting warnings for JS, Go, and Python without mutating files', (t) => {
  const { runStopGuards } = require(path.join(REPO_ROOT, 'core', 'hooks', 'guards', 'quality-and-batch'));
  const sb = makeSandbox(t, 'harness-repair-h13-');
  const proj = sb.projA;
  const localBin = path.join(proj, 'node_modules', '.bin');
  const pathBin = path.join(sb.root, 'mock-path-bin');
  const blackOnlyBin = path.join(sb.root, 'mock-black-only-bin');
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(pathBin, { recursive: true });
  fs.mkdirSync(blackOnlyBin, { recursive: true });

  const makeMockCmd = (dir, name, jsBody) => {
    if (process.platform === 'win32') {
      const script = path.join(dir, `${name}-mock.js`);
      fs.writeFileSync(script, jsBody, 'utf8');
      fs.writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "${script}" %*\r\nexit /b %ERRORLEVEL%\r\n`, 'utf8');
    } else {
      fs.writeFileSync(path.join(dir, name), `#!${process.execPath}\n${jsBody}`, { mode: 0o755 });
    }
  };

  makeMockCmd(
    localBin,
    'prettier',
    'const fs=require("fs");const f=process.argv[process.argv.length-1];if(process.argv.includes("--check")){console.log(f);process.exit(1);}if(process.argv.includes("--write")){fs.appendFileSync(f,"// prettier\\n");}\n'
  );
  makeMockCmd(
    pathBin,
    'gofmt',
    'const fs=require("fs");const f=process.argv[process.argv.length-1];if(process.argv.includes("-l")){console.log(f);process.exit(0);}if(process.argv.includes("-w")){fs.appendFileSync(f,"// gofmt\\n");}\n'
  );
  makeMockCmd(
    pathBin,
    'ruff',
    'const fs=require("fs");const f=process.argv[process.argv.length-1];if(process.argv.includes("--check")){console.log("Would reformat: "+f);process.exit(1);}if(process.argv.includes("format")){fs.appendFileSync(f,"# ruff\\n");}\n'
  );
  makeMockCmd(
    blackOnlyBin,
    'black',
    'const fs=require("fs");const f=process.argv[process.argv.length-1];if(process.argv.includes("--check")){console.error("would reformat "+f);process.exit(1);}fs.appendFileSync(f,"# black\\n");\n'
  );

  const jsFile = path.join(proj, 'app.js');
  const goFile = path.join(proj, 'main.go');
  const pyFile = path.join(proj, 'worker.py');
  fs.writeFileSync(jsFile, 'const x=1;\n', 'utf8');
  fs.writeFileSync(goFile, 'package main\nfunc main(){}\n', 'utf8');
  fs.writeFileSync(pyFile, 'x=1\n', 'utf8');

  const checkEnv = {
    ...process.env,
    PATH: `${pathBin}${path.delimiter}${process.env.PATH || ''}`,
  };
  delete checkEnv.HARNESS_AUTO_FORMAT;

  // 1. Default check-only mode reports warnings for JS, Go, and Python WITHOUT modifying any file
  const checkRes = runStopGuards(
    { cwd: proj, stopIteration: 1 },
    { state: { editedFiles: [jsFile, goFile, pyFile] }, env: checkEnv }
  );
  assert.equal(checkRes.decision, 'allow');
  assert.ok(checkRes.warnings.some((w) => w.includes('[H13/format]') && w.includes('app.js')), `expected JS format warning, got ${JSON.stringify(checkRes.warnings)}`);
  assert.ok(checkRes.warnings.some((w) => w.includes('[H13/format]') && w.includes('main.go')), `expected Go format warning, got ${JSON.stringify(checkRes.warnings)}`);
  assert.ok(checkRes.warnings.some((w) => w.includes('[H13/format]') && w.includes('worker.py')), `expected Python ruff format warning, got ${JSON.stringify(checkRes.warnings)}`);
  assert.equal(fs.readFileSync(jsFile, 'utf8'), 'const x=1;\n', 'check-only must not mutate JS file');
  assert.equal(fs.readFileSync(goFile, 'utf8'), 'package main\nfunc main(){}\n', 'check-only must not mutate Go file');
  assert.equal(fs.readFileSync(pyFile, 'utf8'), 'x=1\n', 'check-only must not mutate Python file');

  // 2. Python falls back to black --check when ruff is unavailable
  const blackCheckRes = runStopGuards(
    { cwd: proj, stopIteration: 1 },
    { state: { editedFiles: [pyFile] }, env: { ...process.env, PATH: blackOnlyBin } }
  );
  assert.ok(blackCheckRes.warnings.some((w) => w.includes('[H13/format]') && w.includes('black --check')), `expected black --check warning, got ${JSON.stringify(blackCheckRes.warnings)}`);
  assert.equal(fs.readFileSync(pyFile, 'utf8'), 'x=1\n', 'black --check must not mutate Python file');

  // 3. Explicit HARNESS_AUTO_FORMAT=1 opts into formatting writeback
  const writeRes = runStopGuards(
    { cwd: proj, stopIteration: 1 },
    { state: { editedFiles: [jsFile, goFile, pyFile] }, env: { ...checkEnv, HARNESS_AUTO_FORMAT: '1' } }
  );
  assert.equal(writeRes.decision, 'allow');
  assert.match(fs.readFileSync(jsFile, 'utf8'), /\/\/ prettier/);
  assert.match(fs.readFileSync(goFile, 'utf8'), /\/\/ gofmt/);
  assert.match(fs.readFileSync(pyFile, 'utf8'), /# ruff/);
});

test('Repair #9a: BM25 reloaded index prevents Object.prototype pollution and NaN scores on constructor/toString/valueOf', (t) => {
  const sb = makeSandbox(t, 'harness-repair-bm25-');

  memory.rememberMemory(
    {
      title: 'Database Backup Schedule',
      body: 'Run nightly pg_dump snapshot at 02:00 UTC.',
      scope: 'project',
      category: 'fact',
    },
    { cwd: sb.projA, env: sb.env }
  );

  // First recall builds & persists bm25-index.json on disk
  const warm = memory.recall('pg_dump backup', { cwd: sb.projA, recordReceipt: false, env: sb.env });
  assert.equal(warm.emitted.length, 1);

  // Second recall reloads bm25-index.json via JSON.parse and queries Object.prototype property names
  const protoRecall = memory.recall('constructor toString valueOf hasOwnProperty', {
    cwd: sb.projA,
    recordReceipt: false,
    env: sb.env,
  });
  assert.equal(protoRecall.selected.length, 0, 'Object.prototype terms must not produce NaN or match unrelated docs');
  assert.equal(protoRecall.emitted.length, 0);

  // Direct scoreBM25Candidates check on hydrated index
  const entries = memory.listMemoryEntries({ cwd: sb.projA, scope: 'project', env: sb.env });
  const hash = memory.resolveProjectIdentity(sb.projA).projectHash;
  const scored = memory.scoreBM25Candidates('constructor toString valueOf', entries, {
    projectHash: hash,
    persistIndex: true,
    env: sb.env,
  });
  assert.equal(scored.length, 0, 'scoreBM25Candidates must ignore Object.prototype keys and never return NaN scores');
});

test('Repair #9b: distill-worker-status.json lives outside runtime/ so HUD never miscounts it and 14-day sweep never deletes it', async (t) => {
  const { execFileSync } = require('node:child_process');
  const { getWorkerStatusPath, getWorkerLockPath } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const { sweepExpiredStates } = require(path.join(REPO_ROOT, 'core', 'hooks', 'lib', 'state'));
  const sb = makeSandbox(t, 'harness-repair-worker-path-');

  const statusPath = getWorkerStatusPath(sb.env);
  const lockPath = getWorkerLockPath(sb.env);
  const runtimeDir = path.join(sb.dataDir, 'runtime');
  assert.equal(
    path.dirname(statusPath) === runtimeDir,
    false,
    `distill-worker-status.json must not live directly in runtime/ (got ${statusPath})`
  );
  assert.equal(
    path.dirname(lockPath) === runtimeDir,
    false,
    `distill-worker.lock must not live directly in runtime/ (got ${lockPath})`
  );

  // Run worker to persist distill-worker-status.json
  memory.recordCompletedSession({
    cwd: sb.projA,
    sessionId: 'sess-hud-check',
    userMessages: ['Verified runtime telemetry isolation for background worker'],
    env: sb.env,
  });
  const workerEnv = {
    ...sb.env,
    HARNESS_DISTILL_WORKER: '1',
    HARNESS_DISTILL_DRIVER: 'http',
    HARNESS_DISTILL_HTTP_BASE_URL: 'http://127.0.0.1:1/v1',
    HARNESS_DISTILL_COOLDOWN_MS: '0',
  };
  await runDistillWorker({
    cwd: sb.projA,
    env: workerEnv,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ sessionDigest: { title: 'HUD Check', summary: 'Isolated.' } }) } }],
      }),
    }),
  });
  assert.equal(fs.existsSync(statusPath), true);

  // 1. HUD must report 0 active/total runtime sessions (not miscounting distill-worker-status.json)
  const hudJson = JSON.parse(
    execFileSync(process.execPath, [path.join(REPO_ROOT, 'bin', 'harness.js'), 'hud', '--home', sb.home, '--json'], {
      cwd: sb.projA,
      env: workerEnv,
      encoding: 'utf8',
    })
  );
  assert.equal(hudJson.runtime.totalSessions, 0, 'HUD must not count distill-worker-status.json as a runtime session');
  assert.equal(hudJson.runtime.activeSessionCount, 0);
  assert.equal(hudJson.worker.status, 'ok');

  // 2. Backdating distill-worker-status.json by 30 days and running sweepExpiredStates must NOT delete it
  const oldDate = new Date(Date.now() - 30 * 86400 * 1000);
  fs.utimesSync(statusPath, oldDate, oldDate);
  fs.mkdirSync(runtimeDir, { recursive: true });
  sweepExpiredStates(runtimeDir);
  assert.equal(fs.existsSync(statusPath), true, 'sweepExpiredStates must never delete distill-worker-status.json');
});

test('Repair #9c: worker lock handles ENOENT gracefully and avoids evicting a live lock; runHttpDriver enforces 1MB response body cap', async (t) => {
  const {
    inspectWorkerLock,
    acquireWorkerLock,
    releaseWorkerLock,
    runHttpDriver,
  } = require(path.join(REPO_ROOT, 'core', 'memory', 'distill-worker'));
  const sb = makeSandbox(t, 'harness-repair-worker-hardening-');

  // 1. inspectWorkerLock gracefully returns { exists: false } when file disappears concurrently (simulated via non-existent path)
  const missingLock = path.join(sb.dataDir, 'worker', 'vanished.lock');
  assert.deepEqual(inspectWorkerLock(missingLock), { exists: false, stale: false, data: null });

  // 2. acquireWorkerLock evicts stale lock cleanly and does not steal a live lock
  const testLockPath = path.join(sb.dataDir, 'worker', 'race-test.lock');
  fs.mkdirSync(path.dirname(testLockPath), { recursive: true });
  const now = Date.now();
  fs.writeFileSync(
    testLockPath,
    JSON.stringify({ pid: 99999999, token: 'dead-holder', startedAt: new Date(now - 600000).toISOString(), startedAtMs: now - 600000 }),
    'utf8'
  );
  const acq1 = acquireWorkerLock(testLockPath, { staleLockMs: 5000, nowMs: now });
  assert.equal(acq1.acquired, true);
  // Second concurrent acquire sees live lock and does NOT unlink it
  const acq2 = acquireWorkerLock(testLockPath, { staleLockMs: 5000, nowMs: now + 100 });
  assert.equal(acq2.acquired, false);
  assert.equal(fs.existsSync(testLockPath), true, 'live lock must remain intact');
  releaseWorkerLock(testLockPath, acq1.token);
  assert.equal(fs.existsSync(testLockPath), false);

  // 3. runHttpDriver enforces 1MB max response body size (both Content-Length header and streamed/buffered body)
  const cfg = {
    timeoutMs: 5000,
    http: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: '', model: 'test-model' },
  };
  const headerOversizeRes = await runHttpDriver(
    { promptText: 'test' },
    cfg,
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(2 * 1024 * 1024) }),
        text: async () => 'x'.repeat(2 * 1024 * 1024),
      }),
    }
  );
  assert.equal(headerOversizeRes.ok, false);
  assert.equal(headerOversizeRes.code, 'RESPONSE_TOO_LARGE');

  const bodyOversizeRes = await runHttpDriver(
    { promptText: 'test' },
    cfg,
    {
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        body: new ReadableStream({
          start(controller) {
            const chunk = new Uint8Array(256 * 1024).fill(65);
            for (let i = 0; i < 5; i += 1) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        }),
      }),
    }
  );
  assert.equal(bodyOversizeRes.ok, false);
  assert.equal(bodyOversizeRes.code, 'RESPONSE_TOO_LARGE');
});
