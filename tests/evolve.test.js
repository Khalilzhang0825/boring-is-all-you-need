'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const evolve = require('../core/evolve');
const memory = require('../core/memory');
const { dispatchEvent } = require('../core/hooks/dispatcher');
const { routeSkills } = require('../core/hooks/lib/skill-router');

const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'harness.js');

function makeSandbox(t, prefix = 'harness-evolve-test-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(homeDir, '.local', 'share', 'boring-harness');
  const projA = path.join(root, 'proj-alpha');
  const projB = path.join(root, 'proj-beta');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    HARNESS_DATA_DIR: dataDir,
    HARNESS_NOTIFY: 'off',
    HARNESS_HOOK_PROFILE: 'standard',
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_SKILL_VAULT_INDEX: 'off',
  };
  return { root, homeDir, dataDir, projA, projB, env };
}

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: options.cwd || REPO_ROOT,
    env: options.env || process.env,
    encoding: 'utf8',
    timeout: 15000,
  });
}

test('Governed RSI: Observe -> Cluster (cross-session & cross-project) -> Propose -> Eval-Gate -> Promote -> Rollback', (t) => {
  const sb = makeSandbox(t);

  // 1. Observe recurring silent-failure across 2 sessions in projA and 1 session in projB
  evolve.observePattern({
    cwd: sb.projA,
    sessionId: 'sess-1',
    type: 'silent-failure',
    summary: '[SF01] Empty catch block in parser.js:12',
    detail: { ruleId: 'SF01', fixHint: 'Always rethrow or log error context in catch blocks.' },
    env: sb.env,
  });
  evolve.observePattern({
    cwd: sb.projA,
    sessionId: 'sess-2',
    type: 'silent-failure',
    summary: '[SF01] Empty catch block in api.js:48',
    detail: { ruleId: 'SF01', fixHint: 'Always rethrow or log error context in catch blocks.' },
    env: sb.env,
  });
  evolve.observePattern({
    cwd: sb.projB,
    sessionId: 'sess-3',
    type: 'silent-failure',
    summary: '[SF01] Empty catch block in worker.js:7',
    detail: { ruleId: 'SF01', fixHint: 'Always rethrow or log error context in catch blocks.' },
    env: sb.env,
  });

  // Ensure Stop never silently activated any instinct
  assert.equal(memory.listInstincts({ cwd: sb.projA, scope: 'all', env: sb.env }).length, 0);

  // 2. Propose across projects -> recommends global scope with evidence count 3 across 3 sessions & 2 projects
  const propRes = evolve.generateProposals({ cwd: sb.projA, allProjects: true, minCount: 2, env: sb.env });
  assert.equal(propRes.created.length, 1);
  const prop = propRes.created[0];
  assert.equal(prop.kind, 'instinct');
  assert.equal(prop.scope, 'global');
  assert.equal(prop.evidenceCount, 3);
  assert.equal(prop.sessions.length, 3);
  assert.equal(prop.projects.length, 2);
  assert.ok(prop.estimatedTokenDelta > 0 && prop.estimatedTokenDelta <= 120);

  // Diff preview works cleanly
  const diffText = evolve.formatProposalDiff(prop, { env: sb.env });
  assert.match(diffText, /Estimated Idle Context Delta/);
  assert.match(diffText, /Always rethrow or log error context/);

  // 3. Promote -> runs Eval-Gate -> PASS -> writes global instinct + snapshot
  const promo = evolve.promoteProposal(prop.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(promo.promoted, true);
  assert.equal(promo.blocked, false);
  assert.equal(promo.gate.ok, true);
  assert.ok(fs.existsSync(promo.snapshotPath));

  // Verify SessionStart injects the promoted instinct
  const bundle = memory.loadSessionStartBundle({ cwd: sb.projA, targetHost: 'pi', env: sb.env });
  assert.match(bundle.text, /Always rethrow or log error context/);

  // 4. Rollback -> removes promoted instinct and marks proposal rolled_back
  const rb = evolve.rollbackProposal(prop.id, { env: sb.env });
  assert.equal(rb.rolledBack, true);
  assert.equal(rb.proposal.status, 'rolled_back');
  assert.equal(memory.listInstincts({ cwd: sb.projA, scope: 'all', env: sb.env }).length, 0);
});

test('Governed RSI Eval-Gate blocks secret leakage, token bloat, and false-positive guard rules', (t) => {
  const sb = makeSandbox(t);

  // A. Secret leakage in proposal -> BLOCKED
  const fakeKey = ['sk', 'AbCdEfGhIjKlMnOpQrStUvWxYz1234'].join('-');
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `sec-${i}`,
      type: 'user-correction',
      summary: 'Do not leak token',
      detail: {
        pattern: 'leak-test',
        fixHint: `Use env var instead of ${fakeKey}`,
      },
      env: sb.env,
    });
  }
  const secProp = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created[0];
  const secPromo = evolve.promoteProposal(secProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(secPromo.promoted, false);
  assert.equal(secPromo.blocked, true);
  assert.ok(secPromo.gate.reasons.some((r) => /Secret leakage/i.test(r)));

  // B. Token budget overflow (> 120 tokens) -> BLOCKED
  const bloatedHint = 'Never repeat this long checklist: ' + 'detail '.repeat(120);
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `bloat-${i}`,
      type: 'user-correction',
      summary: 'Bloated instinct',
      detail: { pattern: 'bloat-test', fixHint: bloatedHint },
      env: sb.env,
    });
  }
  const bloatProp = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created[0];
  const bloatPromo = evolve.promoteProposal(bloatProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(bloatPromo.promoted, false);
  assert.equal(bloatPromo.blocked, true);
  assert.ok(bloatPromo.gate.reasons.some((r) => /Token delta/i.test(r)));

  // C. Guard-tuning rule that causes a false positive on benign `npm test` -> BLOCKED by FPR gate
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `fp-${i}`,
      type: 'user-correction',
      summary: 'Block npm test mistakenly',
      detail: {
        proposalKind: 'guard-tuning',
        pattern: 'bad-npm-rule',
        guardPattern: 'npm\\s+test',
        fixHint: 'Mistakenly block npm test',
      },
      env: sb.env,
    });
  }
  const fpProp = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created[0];
  const fpPromo = evolve.promoteProposal(fpProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(fpPromo.promoted, false);
  assert.equal(fpPromo.blocked, true);
  assert.ok(fpPromo.gate.reasons.some((r) => /fpr:benign-npm-test-allowed/i.test(r)));
});

test('Governed RSI guard-tuning & skill-route proposals enforce at runtime after promotion and revert on rollback', (t) => {
  const sb = makeSandbox(t);

  // 1. Guard-tuning proposal for recurring dangerous custom command `kubectl delete namespace prod`
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `k8s-${i}`,
      type: 'user-correction',
      summary: 'Never delete prod namespace directly',
      detail: {
        proposalKind: 'guard-tuning',
        pattern: 'kubectl-delete-prod',
        guardPattern: 'kubectl\\s+delete\\s+.*prod',
        fixHint: 'Production kubectl delete requires change ticket.',
      },
      env: sb.env,
    });
  }

  // Before promotion: Static Harness allows custom kubectl command
  const beforeRes = dispatchEvent(
    { host: 'pi', eventName: 'PreToolUse', sessionId: 'rt-1', cwd: sb.projA, toolName: 'Bash', toolInput: { command: 'kubectl delete namespace prod' } },
    { env: sb.env }
  );
  assert.equal(beforeRes.decision, 'allow');

  // Propose & promote
  const guardProp = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created[0];
  assert.equal(guardProp.kind, 'guard-tuning');
  assert.equal(guardProp.estimatedTokenDelta, 0);
  const guardPromo = evolve.promoteProposal(guardProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(guardPromo.promoted, true);

  // After promotion: blocked deterministically with 0 idle prompt tokens
  const afterRes = dispatchEvent(
    { host: 'pi', eventName: 'PreToolUse', sessionId: 'rt-2', cwd: sb.projA, toolName: 'Bash', toolInput: { command: 'kubectl delete namespace prod' } },
    { env: sb.env }
  );
  assert.equal(afterRes.decision, 'block');
  assert.match(afterRes.reason, /change ticket/i);

  // Rollback reverts enforcement
  evolve.rollbackProposal(guardProp.id, { env: sb.env });
  const revertedRes = dispatchEvent(
    { host: 'pi', eventName: 'PreToolUse', sessionId: 'rt-3', cwd: sb.projA, toolName: 'Bash', toolInput: { command: 'kubectl delete namespace prod' } },
    { env: sb.env }
  );
  assert.equal(revertedRes.decision, 'allow');

  // 2. Skill-route proposal adds domain synonym for SkillRouter
  const vaultIdx = path.join(sb.root, 'INDEX.md');
  fs.writeFileSync(
    vaultIdx,
    '| Name | Keywords | Scene Tags | Source | Path |\n| --- | --- | --- | --- | --- |\n| k8s-ops | kubernetes, helm, deploy | ops | fixture | skills/k8s-ops |\n',
    'utf8'
  );
  const routeEnv = { ...sb.env, HARNESS_SKILL_VAULT_INDEX: vaultIdx };
  assert.equal(routeSkills('发布上线到集群', { cwd: sb.projA, env: routeEnv }).matches.length, 0);

  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `route-${i}`,
      type: 'user-correction',
      summary: 'Route cluster release prompts to k8s-ops',
      detail: {
        proposalKind: 'skill-route',
        pattern: 'cluster-release-route',
        routePatterns: ['发布上线', '集群发布'],
        routeTokens: ['kubernetes', 'deploy'],
      },
      env: routeEnv,
    });
  }
  const routeProp = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: routeEnv }).created[0];
  assert.equal(routeProp.kind, 'skill-route');
  const routePromo = evolve.promoteProposal(routeProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: routeEnv });
  assert.equal(routePromo.promoted, true);

  const routed = routeSkills('发布上线到集群', { cwd: sb.projA, env: routeEnv });
  assert.equal(routed.matches.length, 1);
  assert.equal(routed.matches[0].name, 'k8s-ops');
});

test('CLI `harness evolve` lifecycle and `harness hud` RSI telemetry in sandbox', (t) => {
  const sb = makeSandbox(t);

  for (let i = 0; i < 2; i += 1) {
    const obs = runCli(
      ['evolve', 'observe', '--home', sb.homeDir, '--type', 'user-correction', '--pattern', 'run-migrations-safely', '--summary', 'Always dry-run DB migrations first', '--fix', 'Run migration dry-run before applying to prod', '--json'],
      { cwd: sb.projA, env: sb.env }
    );
    assert.equal(obs.status, 0, obs.stderr);
  }

  const propCli = runCli(['evolve', 'propose', '--home', sb.homeDir, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(propCli.status, 0, propCli.stderr);
  const propJson = JSON.parse(propCli.stdout);
  assert.equal(propJson.created.length, 1);
  const propId = propJson.created[0].id;

  const listCli = runCli(['evolve', 'list', '--home', sb.homeDir, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(listCli.status, 0, listCli.stderr);
  assert.equal(JSON.parse(listCli.stdout).length, 1);

  const diffCli = runCli(['evolve', 'diff', propId, '--home', sb.homeDir], { cwd: sb.projA, env: sb.env });
  assert.equal(diffCli.status, 0, diffCli.stderr);
  assert.match(diffCli.stdout, /Estimated Idle Context Delta/);

  const evalCli = runCli(['evolve', 'eval', propId, '--home', sb.homeDir, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(evalCli.status, 0, evalCli.stderr);
  assert.equal(JSON.parse(evalCli.stdout).ok, true);

  const promoteCli = runCli(['evolve', 'promote', propId, '--home', sb.homeDir, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(promoteCli.status, 0, promoteCli.stderr);
  assert.equal(JSON.parse(promoteCli.stdout).promoted, true);

  const hudCli = runCli(['hud', '--home', sb.homeDir, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(hudCli.status, 0, hudCli.stderr);
  const hud = JSON.parse(hudCli.stdout);
  assert.ok(hud.evolve, 'HUD JSON must include evolve telemetry');
  assert.equal(hud.evolve.totalObservations, 2);
  assert.equal(hud.evolve.proposals.promoted, 1);
  assert.equal(hud.evolve.latestEval.passRate, 100);

  const hudHuman = runCli(['hud', '--home', sb.homeDir], { cwd: sb.projA, env: sb.env });
  assert.equal(hudHuman.status, 0, hudHuman.stderr);
  assert.match(hudHuman.stdout, /Evolve \(RSI\):/);
  assert.match(hudHuman.stdout, /latestEval=100%/);

  const rbCli = runCli(['evolve', 'rollback', propId, '--home', sb.homeDir, '--json'], { cwd: sb.projA, env: sb.env });
  assert.equal(rbCli.status, 0, rbCli.stderr);
  assert.equal(JSON.parse(rbCli.stdout).rolledBack, true);
});

test('Governed RSI P0/P1 hardening: evidence secret gate, out-of-order rollback safety, cross-cwd instinct promotion, warn FPR, ReDoS, and --tokens', (t) => {
  const sb = makeSandbox(t, 'harness-evolve-hardening-');

  // 1. Secret hidden in observation summary (evidence) with clean fixHint MUST be blocked by Eval-Gate
  const fakeKey = ['sk', 'AbCdEfGhIjKlMnOpQrStUvWxYz1234'].join('-');
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `ev-sec-${i}`,
      type: 'user-correction',
      summary: `Leaked ${fakeKey} in error log`,
      detail: { pattern: 'ev-secret-leak', fixHint: 'Always sanitize logs before printing.' },
      env: sb.env,
    });
  }
  const evSecProp = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created[0];
  const evSecPromo = evolve.promoteProposal(evSecProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(evSecPromo.promoted, false);
  assert.equal(evSecPromo.blocked, true);

  // 2. Warn-mode FPR spam + ReDoS nested quantifier MUST be blocked by Eval-Gate
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `warn-fp-${i}`,
      type: 'user-correction',
      summary: 'Noisy warn rule',
      detail: { proposalKind: 'guard-tuning', pattern: 'warn-fp', guardPattern: 'git\\s+status', decision: 'warn', fixHint: 'Noisy warn' },
      env: sb.env,
    });
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `redos-${i}`,
      type: 'user-correction',
      summary: 'ReDoS regex rule',
      detail: { proposalKind: 'guard-tuning', pattern: 'redos-bad', guardPattern: '(a+)+$', decision: 'block', fixHint: 'Bad regex' },
      env: sb.env,
    });
  }
  const badProps = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created;
  for (const bp of badProps) {
    const res = evolve.promoteProposal(bp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
    assert.equal(res.blocked, true, `Expected ${bp.id} to be blocked`);
  }

  // 3. Out-of-order rollback: promote instinct A, then promote guard-tuning B, then roll back A -> B MUST stay active
  for (let i = 0; i < 2; i += 1) {
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `ooo-a-${i}`,
      type: 'user-correction',
      summary: 'Always check schema version before deploy',
      detail: { pattern: 'schema-check', fixHint: 'Verify schema migration version before deploying.' },
      env: sb.env,
    });
    evolve.observePattern({
      cwd: sb.projA,
      sessionId: `ooo-b-${i}`,
      type: 'user-correction',
      summary: 'Block terraform destroy on prod',
      detail: { proposalKind: 'guard-tuning', pattern: 'tf-destroy-prod', guardPattern: 'terraform\\s+destroy\\s+.*prod', fixHint: 'Use approval pipeline for terraform destroy.' },
      env: sb.env,
    });
  }
  const oooProps = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created;
  const propA = oooProps.find((p) => p.kind === 'instinct');
  const propB = oooProps.find((p) => p.kind === 'guard-tuning');

  // Promote project-scoped instinct A from a DIFFERENT cwd (projB) -> must still write to projA's hash & rollback cleanly!
  const promoA = evolve.promoteProposal(propA.id, { cwd: sb.projB, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(promoA.promoted, true);
  assert.equal(memory.listInstincts({ cwd: sb.projA, scope: 'project', env: sb.env }).length, 1);
  assert.equal(memory.listInstincts({ cwd: sb.projB, scope: 'project', env: sb.env }).length, 0);

  // Rejecting an already-promoted proposal must throw
  assert.throws(() => evolve.rejectProposal(propA.id, { env: sb.env }), /rollback/i);

  const promoB = evolve.promoteProposal(propB.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(promoB.promoted, true);
  assert.equal(evolve.readOverrides(sb.env).guardRules.length, 1);

  // Roll back instinct A -> projA instinct removed, AND guard-tuning B remains untouched in overrides.json!
  const rbA = evolve.rollbackProposal(propA.id, { env: sb.env });
  assert.equal(rbA.rolledBack, true);
  assert.equal(memory.listInstincts({ cwd: sb.projA, scope: 'project', env: sb.env }).length, 0);
  assert.equal(evolve.readOverrides(sb.env).guardRules.length, 1, 'Rolling back instinct A must not clobber guard-tuning B');

  // 4. CLI `evolve observe --kind skill-route --pattern ... --tokens ...`
  for (let i = 0; i < 2; i += 1) {
    const cliObs = runCli(
      ['evolve', 'observe', '--home', sb.homeDir, '--type', 'user-correction', '--kind', 'skill-route', '--pattern', '压测,性能分析', '--tokens', 'benchmark,profiling', '--summary', 'Route perf prompts'],
      { cwd: sb.projA, env: sb.env }
    );
    assert.equal(cliObs.status, 0, cliObs.stderr);
  }
  const srProps = evolve.generateProposals({ cwd: sb.projA, minCount: 2, env: sb.env }).created;
  const srProp = srProps.find((p) => p.kind === 'skill-route');
  assert.ok(srProp);
  assert.deepEqual(srProp.payload.synonym.tokens, ['benchmark', 'profiling']);
  const srPromo = evolve.promoteProposal(srProp.id, { cwd: sb.projA, repoRoot: REPO_ROOT, env: sb.env });
  assert.equal(srPromo.promoted, true);
});
