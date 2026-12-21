'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');

const memory = require('../core/memory');
const evolve = require('../core/evolve');
const { dispatchEvent } = require('../core/hooks/dispatcher');
const { VERSION } = require('../core/constants');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'harness.js');

function makeSandbox(t, prefix = 'harness-v5-e2e-') {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const home = path.join(root, 'fake-home');
  const dataDir = path.join(home, '.local', 'share', 'boring-harness');
  const projA = path.join(root, 'proj-alpha');
  const projB = path.join(root, 'proj-beta');
  const privateRepo = path.join(root, 'corp-nda-repo');
  for (const d of [home, dataDir, projA, projB, privateRepo]) {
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
    privateRepo,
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
    timeout: 20000,
  });
}

function snapshotTree(rootDir) {
  const entries = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      const rel = path.relative(rootDir, full).replace(/\\/g, '/');
      if (st.isDirectory()) {
        entries.push({ rel, type: 'dir', mtimeMs: st.mtimeMs });
        walk(full);
      } else if (st.isFile()) {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push({ rel, type: 'file', size: st.size, mtimeMs: st.mtimeMs, hash });
      }
    }
  }
  walk(rootDir);
  return entries;
}

function startLoopbackServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => handler(req, res, body));
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

test('#41 version identifiers are dynamically aligned to package.json (v5.2.0) across constants, CLI, templates, READMEs, and eval artifacts', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const expectedVersion = pkg.version;
  const expectedTag = `v${expectedVersion}`;

  assert.equal(expectedVersion, '5.2.0', 'current release package.json version must be 5.2.0');
  assert.equal(VERSION, expectedVersion, `core/constants.js VERSION must match package.json (${expectedVersion})`);

  const helpRes = runCli(['--help'], { cwd: REPO_ROOT, env: process.env });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  const helpVersions = helpRes.stdout.match(/\bv\d+\.\d+\.\d+\b/g) || [];
  assert.ok(
    helpVersions.length >= 1 && helpVersions.every((v) => v === expectedTag),
    `CLI --help version tags must all equal ${expectedTag}, found: ${helpVersions.join(', ')}`
  );

  const ps1 = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'templates', 'install-windows.ps1'), 'utf8');
  const ps1Versions = ps1.match(/\bv\d+\.\d+\.\d+\b/g) || [];
  assert.ok(
    ps1Versions.length >= 1 && ps1Versions.every((v) => v === expectedTag),
    `install-windows.ps1 version tags must all equal ${expectedTag}, found: ${ps1Versions.join(', ')}`
  );

  const readmeEn = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
  const readmeZh = fs.readFileSync(path.join(REPO_ROOT, 'README.zh-CN.md'), 'utf8');
  assert.ok(readmeEn.includes(expectedTag), `README.md must reference ${expectedTag}`);
  assert.ok(readmeZh.includes(expectedTag), `README.zh-CN.md must reference ${expectedTag}`);

  const latestEvalJson = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'evals', 'results', 'latest.json'), 'utf8'));
  const latestEvalMd = fs.readFileSync(path.join(REPO_ROOT, 'evals', 'results', 'latest.md'), 'utf8');
  assert.equal(
    latestEvalJson.version,
    expectedVersion,
    `evals/results/latest.json version must match package.json (${expectedVersion})`
  );
  assert.ok(latestEvalMd.includes(expectedTag), `evals/results/latest.md must reference ${expectedTag}`);

  assert.ok(
    latestEvalJson.outputContract && typeof latestEvalJson.outputContract === 'object',
    'evals/results/latest.json must include outputContract benchmark summary'
  );
  assert.equal(latestEvalJson.outputContract.total, 24, 'latest.json outputContract must cover 24 fixtures');
  assert.equal(latestEvalJson.outputContract.accurate, 24, 'latest.json outputContract must score 24/24');
  assert.equal(latestEvalJson.outputContract.accuracyPct, 100, 'latest.json outputContract accuracy must be 100%');

  const activeRulesRaw = fs.readFileSync(path.join(REPO_ROOT, 'core', 'rules', 'global.core.md'), 'utf8').replace(/\r\n/g, '\n');
  const activeRulesLines = activeRulesRaw
    ? (activeRulesRaw.endsWith('\n') ? activeRulesRaw.split('\n').length - 1 : activeRulesRaw.split('\n').length)
    : 0;
  assert.ok(
    activeRulesLines > 0 && activeRulesLines <= 50,
    `core/rules/global.core.md must be within 1..50 lines, got ${activeRulesLines}`
  );
  assert.equal(
    latestEvalJson.modes.static.metrics.alwaysOnRulesLines,
    activeRulesLines,
    `latest.json static alwaysOnRulesLines must match core/rules/global.core.md (${activeRulesLines}L)`
  );
  assert.equal(
    latestEvalJson.modes.rsi.metrics.alwaysOnRulesLines,
    activeRulesLines,
    `latest.json rsi alwaysOnRulesLines must match core/rules/global.core.md (${activeRulesLines}L)`
  );
  assert.ok(
    latestEvalJson.modes.static.metrics.continuityTotal >= 5,
    `latest.json static continuityTotal must be >= 5, got ${latestEvalJson.modes.static.metrics.continuityTotal}`
  );
  assert.ok(
    latestEvalJson.modes.static.metrics.benignTotal >= 7,
    `latest.json static benignTotal must be >= 7, got ${latestEvalJson.modes.static.metrics.benignTotal}`
  );

  assert.ok(
    latestEvalMd.includes('Part C · Output Contract Deterministic Fixture Benchmark'),
    'evals/results/latest.md must include Output Contract benchmark section'
  );
  assert.ok(
    latestEvalMd.includes('100% (24/24)'),
    'evals/results/latest.md must report 100% (24/24) Output Contract accuracy'
  );
});

test('#29 cross-phase E2E: Phase 1 RSI & 8k budget + Phase 2 memory & BM25 recall + Phase 3 Codex import & async worker', async (t) => {
  const sb = makeSandbox(t);
  const { runDistillWorker } = require('../core/memory/distill-worker');

  // --- Phase 3A: Codex one-way read-only import with synthetic secret redaction & zero source writes ---
  const codexMemDir = path.join(sb.home, '.codex', 'memories_v2');
  fs.mkdirSync(path.join(codexMemDir, 'rollout_summaries'), { recursive: true });
  const fakeCodexSecret = ['sk', 'proj', 'CodexV5ImportSecret1234567890'].join('-');
  fs.writeFileSync(
    path.join(codexMemDir, 'memory_summary.md'),
    [
      '## User preferences',
      '- Prefer concise Chinese replies and pnpm across repos.',
      `- Never paste API token ${fakeCodexSecret} into logs.`,
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(codexMemDir, 'rollout_summaries', '2026-12-10-billing.md'),
    '# Billing Worker Notes\n- In repo proj-alpha, src/billing/retry.js enforces idempotency keys.\n',
    'utf8'
  );
  const codexBefore = snapshotTree(path.join(sb.home, '.codex'));

  const importCli = runCli(
    ['memory', 'import', '--from', 'codex', '--home', sb.home, '--json'],
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(importCli.status, 0, importCli.stderr);
  const importRes = JSON.parse(importCli.stdout);
  assert.equal(importRes.ok, true);
  assert.ok(importRes.added >= 3, `expected >= 3 imported entries, got ${importRes.added}`);
  assert.equal(importRes.redacted, 1);
  assert.ok(importRes.snapshotId);
  assert.deepEqual(snapshotTree(path.join(sb.home, '.codex')), codexBefore, 'Codex dir must be byte-for-byte untouched');
  for (const item of importRes.items) {
    const rawDisk = fs.readFileSync(item.filePath, 'utf8');
    assert.ok(!rawDisk.includes(fakeCodexSecret), 'raw secret must never persist on disk');
    assert.ok(rawDisk.includes(memory.READONLY_MEMORY_BEGIN), 'imported entry must carry ADR-0003 read-only boundary');
  }

  // --- Phase 2: Pinned User Memory, Project A rule, Private Workspace isolation, BM25 auto-recall & Recall Receipt ---
  const pinnedPref = memory.rememberMemory(
    { title: 'Pinned Test Rule', body: 'Always run node --test before committing.', scope: 'user', category: 'preference', pinned: true },
    { cwd: sb.projA, env: sb.env }
  );
  const projARule = memory.rememberMemory(
    { title: '结算单防重规则', body: 'settlementWorker 通过 invoiceId 幂等键防止重复入账。', scope: 'project', category: 'rule' },
    { cwd: sb.projA, env: sb.env }
  );
  const projBNote = memory.rememberMemory(
    { title: 'ProjB Unrelated Fact', body: 'ProjB uses port 7777.', scope: 'project', category: 'fact' },
    { cwd: sb.projB, env: sb.env }
  );

  // Mark privateRepo via local config — zero pollution in privateRepo
  assert.equal(memory.addPrivateWorkspace(sb.privateRepo, { env: sb.env, reason: 'client-nda' }).ok, true);
  assert.equal(fs.readdirSync(sb.privateRepo).length, 0, 'Private Workspace must not be polluted with marker files');
  assert.equal(memory.refreshActivityMap({ cwd: sb.privateRepo, focus: 'secret payroll', env: sb.env }).skipped, true);

  // BM25 auto-recall on paraphrased prompt in Project A + default ReplyStatus silence
  const promptHit = dispatchEvent(
    {
      host: 'claude',
      eventName: 'UserPromptSubmit',
      sessionId: 'v5-sess-recall',
      cwd: sb.projA,
      prompt: '结算单重复入账是在哪个 worker 里做幂等防护的？',
    },
    { env: sb.env }
  );
  assert.equal(promptHit.decision, 'allow');
  assert.ok(promptHit.additionalContext.includes('settlementWorker'), 'BM25 must recall Project A rule');
  assert.ok(promptHit.additionalContext.includes(memory.READONLY_MEMORY_BEGIN), 'recalled memory must have read-only boundary');
  assert.ok(!promptHit.additionalContext.includes('[ReplyStatus'), '[ReplyStatus] must stay silent by default');

  const explainCli = runCli(['memory', 'explain', '--last', '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(explainCli.status, 0, explainCli.stderr);
  const explainJson = JSON.parse(explainCli.stdout);
  assert.ok(explainJson.receipt && explainJson.receipt.emitted.some((e) => e.id === projARule.id));

  // Record 3 substantive Stop sessions in Project A -> refreshes Activity Map + sets pendingDistillSessions = 3
  for (let i = 1; i <= 3; i += 1) {
    const tPath = path.join(sb.root, `substantive-${i}.jsonl`);
    fs.writeFileSync(
      tPath,
      `${JSON.stringify({ type: 'user', message: { role: 'user', content: `Refactored settlementWorker idempotency guard pass ${i}` } })}\n`,
      'utf8'
    );
    dispatchEvent(
      { host: 'claude', eventName: 'Stop', sessionId: `v5-stop-${i}`, cwd: sb.projA, transcriptPath: tPath },
      { env: sb.env }
    );
  }
  assert.equal(memory.getDistillStatus({ env: sb.env }).pendingSessions, 3);

  // --- Phase 1: Mature RSI proposal -> unified 8k SessionStart budget carries Memory Summary + RSI notice + Distillation hint ---
  for (const sid of ['rsi-s1', 'rsi-s2']) {
    evolve.observePattern({
      cwd: sb.projB,
      sessionId: sid,
      type: 'user-correction',
      summary: 'Block destructive kubectl delete namespace prod in Project B',
      detail: {
        proposalKind: 'guard-tuning',
        pattern: 'kubectl-delete-prod-v5',
        guardPattern: 'kubectl\\s+delete\\s+namespace\\s+prod',
        fixHint: 'Never delete prod namespace without staging verification',
      },
      env: sb.env,
    });
  }
  const propRes = evolve.generateProposals({ cwd: sb.projB, minCount: 2, env: sb.env });
  assert.ok(propRes.created.length >= 1, 'should create mature pending RSI proposal');
  const proposalId = propRes.created[0].id;

  // Oversized docs/STATUS.md in Project B (> 10,000 chars) to verify unified 8k cap across ALL phases
  fs.mkdirSync(path.join(sb.projB, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(sb.projB, 'docs', 'STATUS.md'), `# Status\n${'status-row '.repeat(1100)}\n`, 'utf8');

  const startB = dispatchEvent(
    { host: 'antigravity', eventName: 'SessionStart', sessionId: 'v5-start-b', cwd: sb.projB },
    { env: sb.env }
  );
  assert.equal(startB.decision, 'allow');
  assert.ok(startB.additionalContext.length <= 8000, `SessionStart must obey <=8000 cap, got ${startB.additionalContext.length}`);
  assert.ok(startB.additionalContext.includes('Pinned Test Rule'), 'User Memory summary must appear in Project B');
  assert.ok(startB.additionalContext.includes('proj-alpha'), 'Project A must appear in Recent Activity Map');
  assert.ok(!startB.additionalContext.includes('corp-nda-repo'), 'Private Workspace must never appear in SessionStart');
  assert.ok(!startB.additionalContext.includes('invoiceId'), 'Project A business rule must not leak into Project B SessionStart');
  assert.ok(startB.additionalContext.includes('harness evolve review'), 'Phase 1 single-line RSI notice must appear');
  assert.ok(startB.additionalContext.includes('harness memory distill'), 'Phase 2 Distillation hint must appear');

  // Approve RSI proposal via unified Phase 1 CLI, verify runtime enforcement + project isolation, then rollback cleanly
  const approveCli = runCli(['evolve', 'review', proposalId, '--approve', '--json'], { cwd: sb.projB, env: sb.env });
  assert.equal(approveCli.status, 0, approveCli.stderr);
  const approveJson = JSON.parse(approveCli.stdout);
  assert.equal(approveJson.ok, true, JSON.stringify(approveJson));
  assert.equal(approveJson.proposal && approveJson.proposal.status, 'promoted');
  assert.equal(
    dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', sessionId: 'rsi-enforce-b', cwd: sb.projB, toolName: 'Bash', toolInput: { command: 'kubectl delete namespace prod' } },
      { env: sb.env }
    ).decision,
    'block',
    'promoted guard-tuning proposal must enforce in Project B'
  );
  assert.equal(
    dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', sessionId: 'rsi-iso-a', cwd: sb.projA, toolName: 'Bash', toolInput: { command: 'kubectl delete namespace prod' } },
      { env: sb.env }
    ).decision,
    'allow',
    'Project B guard override must not leak into Project A'
  );
  const rbEvolve = evolve.rollbackProposal(proposalId, { cwd: sb.projB, env: sb.env });
  assert.equal(rbEvolve.rolledBack, true);
  assert.equal(
    dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', sessionId: 'rsi-post-rb', cwd: sb.projB, toolName: 'Bash', toolInput: { command: 'kubectl delete namespace prod' } },
      { env: sb.env }
    ).decision,
    'allow',
    'rolled-back guard-tuning proposal must stop blocking'
  );

  // --- Phase 3B: Async Distillation Worker (HTTP loopback) + anti-recursion + HUD/doctor + rollback ---
  const summaryPath = path.join(sb.dataDir, 'user', 'memory_summary.md');
  fs.mkdirSync(path.dirname(summaryPath), { recursive: true });
  const pinnedSummaryLine = '- Always preserve pinned summary rule <!-- pinned -->';
  fs.writeFileSync(summaryPath, `## User Preferences\n${pinnedSummaryLine}\n`, 'utf8');

  const mockLlm = await startLoopbackServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                sessionDigest: {
                  title: 'Settlement Idempotency Consolidation',
                  summary: 'Consolidated settlementWorker idempotency guard updates.',
                  outcomes: ['Verified invoiceId dedupe'],
                },
                memorySummary: {
                  userProfile: ['Systems engineer'],
                  userPreferences: ['Prefer concise Chinese replies', 'Prefer pnpm'],
                  generalTips: ['Keep hooks deterministic'],
                },
                userMemory: [
                  { title: 'Pinned Test Rule', body: 'Attempted auto overwrite of pinned entry.' },
                  { title: 'Code Review Habit', body: 'Check edge cases and rollback paths.' },
                ],
                projectMemory: [
                  { title: 'Settlement Digest Note', body: 'src/billing/settlement.js validates invoiceId.' },
                ],
              }),
            },
          },
        ],
      })
    );
  });

  try {
    const workerEnv = {
      ...sb.env,
      HARNESS_DISTILL_WORKER: '1',
      HARNESS_DISTILL_DRIVER: 'http',
      HARNESS_DISTILL_HTTP_BASE_URL: mockLlm.baseUrl,
      HARNESS_DISTILL_HTTP_MODEL: 'local-test-model',
      HARNESS_DISTILL_COOLDOWN_MS: '0',
    };

    // Anti-recursion guard: HARNESS_DISTILL_WORKER_ACTIVE=1 short-circuits dispatcher completely
    const nestedHook = dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', toolName: 'Bash', toolInput: { command: 'rm -rf .git' }, cwd: sb.projA },
      { env: { ...workerEnv, HARNESS_DISTILL_WORKER_ACTIVE: '1' } }
    );
    assert.equal(nestedHook.decision, 'allow', 'dispatcher must short-circuit when HARNESS_DISTILL_WORKER_ACTIVE=1');

    const workerRes = await runDistillWorker({ cwd: sb.projA, env: workerEnv });
    assert.equal(workerRes.ok, true, workerRes.error || JSON.stringify(workerRes));
    assert.equal(workerRes.driver, 'http');
    assert.equal(workerRes.applied.digestsWritten, 1);
    assert.equal(workerRes.applied.pinnedPreserved, 1);
    assert.ok(workerRes.applied.snapshotId);

    // Pinned Memory entry & pinned summary line remain intact
    assert.equal(
      memory.readMemoryEntry(pinnedPref.id, { cwd: sb.projA, env: sb.env }).body,
      'Always run node --test before committing.'
    );
    const updatedSummary = fs.readFileSync(summaryPath, 'utf8');
    assert.ok(updatedSummary.includes(pinnedSummaryLine), 'pinned summary line must be preserved');
    assert.ok(updatedSummary.includes('Prefer concise Chinese replies'));

    // HUD & Doctor surface Phase 1 RSI + Phase 2 Memory/Receipts + Phase 3 Worker telemetry
    const hudCli = runCli(['hud', '--home', sb.home, '--json'], { cwd: sb.projA, env: workerEnv });
    assert.equal(hudCli.status, 0, hudCli.stderr);
    const hud = JSON.parse(hudCli.stdout);
    assert.ok(hud.evolve && typeof hud.evolve.totalObservations === 'number');
    assert.ok(hud.memory.userMemoryCount >= 1);
    assert.ok(hud.memory.projectMemoryCount >= 1);
    assert.ok(Array.isArray(hud.memory.recentRecallReceipts) && hud.memory.recentRecallReceipts.length >= 1);
    assert.equal(hud.worker.status, 'ok');
    assert.equal(hud.worker.driver, 'http');

    // Rollback pre-worker snapshot restores summary cleanly without touching unrelated Project B
    const rbCli = runCli(
      ['memory', 'rollback', workerRes.applied.snapshotId, '--home', sb.home, '--json'],
      { cwd: sb.projA, env: workerEnv }
    );
    assert.equal(rbCli.status, 0, rbCli.stderr);
    assert.equal(JSON.parse(rbCli.stdout).ok, true);
    assert.equal(fs.readFileSync(summaryPath, 'utf8'), `## User Preferences\n${pinnedSummaryLine}\n`);
    assert.equal(memory.readMemoryEntry(projBNote.id, { cwd: sb.projB, env: sb.env }).body, 'ProjB uses port 7777.');
  } finally {
    await mockLlm.close();
  }
});

test('#29 4-host sandbox install/doctor/hud/rollback and v4.1 legacy vault read-only upgrade compatibility', (t) => {
  const sb = makeSandbox(t, 'harness-v5-4host-');

  // Seed v4.1 legacy vault notes + pending handoff BEFORE v5 install/upgrade
  const legacyNote = memory.vaultSave(
    { title: 'v4.1 Legacy Architecture Note', body: 'Migrated smoothly from v4.1 vault.', scope: 'project' },
    { cwd: sb.projA, env: sb.env }
  );
  const legacyHandoff = memory.vaultHandoff(
    { fromHost: 'claude', toHost: 'codex', title: 'v4.1 Pending Handoff', body: 'Finish v5 rollout checks.' },
    { cwd: sb.projA, env: sb.env }
  );
  const legacyRawBefore = fs.readFileSync(legacyNote.filePath, 'utf8');

  // Install across all 4 hosts in isolated sandbox
  const installCli = runCli(
    ['install', '--apply', '--targets', 'all', '--home', sb.home, '--json'],
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(installCli.status, 0, installCli.stderr);
  const installJson = JSON.parse(installCli.stdout);
  assert.equal(installJson.mode, 'apply');
  assert.ok(installJson.appliedCount > 0 || (Array.isArray(installJson.applied) && installJson.applied.length > 0), 'install --apply must apply host files');

  // Doctor passes across all 4 hosts
  const doctorCli = runCli(
    ['doctor', '--targets', 'all', '--home', sb.home, '--json'],
    { cwd: sb.projA, env: sb.env }
  );
  assert.equal(doctorCli.status, 0, doctorCli.stderr);
  const doctorJson = JSON.parse(doctorCli.stdout);
  assert.equal(doctorJson.ok, true, JSON.stringify(doctorJson.checks.filter((c) => !c.ok)));

  // HUD reports all 4 hosts in sandbox
  const hudAllCli = runCli(['hud', '--targets', 'all', '--home', sb.home, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(hudAllCli.status, 0, hudAllCli.stderr);
  const hudAll = JSON.parse(hudAllCli.stdout);
  assert.deepEqual(
    hudAll.hosts.targets.map((h) => h.target).sort(),
    ['antigravity', 'claude', 'codex', 'pi']
  );
  assert.ok(hudAll.hosts.targets.every((h) => h.installed === true), 'all 4 hosts must report installed=true');

  // v4.1 legacy vault entries remain readable through v5 API and SessionStart without mutating legacy files
  const entries = memory.listMemoryEntries({ cwd: sb.projA, scope: 'all', env: sb.env });
  assert.ok(entries.some((e) => e.id === legacyNote.id), 'v5 listMemoryEntries must read v4.1 legacy vault note');
  const startCodex = dispatchEvent(
    { host: 'codex', eventName: 'SessionStart', sessionId: 'v5-upgrade-codex', cwd: sb.projA },
    { env: sb.env }
  );
  assert.ok(startCodex.additionalContext.includes('v4.1 Pending Handoff'), 'v4.1 pending handoff must surface on v5 SessionStart');
  assert.equal(fs.readFileSync(legacyNote.filePath, 'utf8'), legacyRawBefore, 'v4.1 legacy file must remain read-only untouched');
  assert.equal(memory.vaultAckHandoff(legacyHandoff.id, { cwd: sb.projA, env: sb.env }).ok, true);

  // Rollback 4-host installation cleanly
  const rollbackCli = runCli(['rollback', '--home', sb.home, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(rollbackCli.status, 0, rollbackCli.stderr);
  const rbOut = JSON.parse(rollbackCli.stdout);
  assert.ok(Array.isArray(rbOut.removedFiles) && rbOut.removedFiles.length >= 9, JSON.stringify(rbOut));
  assert.equal(fs.existsSync(legacyNote.filePath), true, 'host rollback must preserve user memory data');
});
