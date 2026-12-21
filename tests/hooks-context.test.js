'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const { isHookEnabled, resolveHookProfile } = require('../core/hooks/lib/flags');
const {
  sanitizeSessionId,
  loadState,
  saveState,
  sweepExpiredStates,
  createDefaultState,
  getStateFilePath,
  isUnsafeObjectKey,
} = require('../core/hooks/lib/state');
const {
  extractEventFilePath,
  buildLoopTargetKey,
  incrementFileFailureCount,
  evaluateStuckCircuitBreaker,
} = require('../core/hooks/lib/loop-breaker');
const { normalizePathKey } = require('../core/hooks/guards/utils');
const { routeSkills, loadAvailableSkills } = require('../core/hooks/lib/skill-router');
const {
  sendDesktopNotification,
  shouldSendDesktopNotification,
  escapeAppleScriptString,
  applyPostCompactionReset,
  handlePostCompact,
  recordPreToolObservation,
  recordPostToolObservation,
} = require('../core/hooks/lifecycle');
const { dispatchEvent, normalizeEvent } = require('../core/hooks/dispatcher');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createStubMemory(overrides = {}) {
  const calls = {
    loadSessionStartBundle: [],
    saveSessionSnapshot: [],
    readTranscriptUsage: [],
    recordObservation: [],
    evaluateSessionObservations: [],
  };
  const dataDir = overrides.dataDir || makeTempDir('harness-stub-data-');

  const memory = {
    calls,
    resolveDataDir(env = process.env) {
      return (env && env.HARNESS_DATA_DIR) || dataDir;
    },
    loadSessionStartBundle(args) {
      calls.loadSessionStartBundle.push(args);
      if (overrides.loadSessionStartBundle) {
        return overrides.loadSessionStartBundle(args);
      }
      return {
        text: 'Mock Session Bundle',
        sections: { statusDoc: '', handoffs: '', lastSession: '', instincts: '', projectMeta: '' },
        truncated: false,
      };
    },
    saveSessionSnapshot(args) {
      calls.saveSessionSnapshot.push(args);
      if (overrides.saveSessionSnapshot) {
        return overrides.saveSessionSnapshot(args);
      }
      return { savedPath: path.join(dataDir, 'sessions', 'latest-session.md'), statusStaleWarning: '' };
    },
    readTranscriptUsage(transcriptPath) {
      calls.readTranscriptUsage.push(transcriptPath);
      if (overrides.readTranscriptUsage) {
        return overrides.readTranscriptUsage(transcriptPath);
      }
      return null;
    },
    recordObservation(args) {
      calls.recordObservation.push(args);
      if (overrides.recordObservation) {
        return overrides.recordObservation(args);
      }
    },
    evaluateSessionObservations(args) {
      calls.evaluateSessionObservations.push(args);
      if (overrides.evaluateSessionObservations) {
        return overrides.evaluateSessionObservations(args);
      }
    },
  };

  return memory;
}

function createNoopGuards(overrides = {}) {
  const allow = { decision: 'allow', reason: '', additionalContext: '', warnings: [] };
  return {
    runPreToolGuards: overrides.runPreToolGuards || (() => ({ ...allow })),
    runPostToolGuards: overrides.runPostToolGuards || (() => ({ ...allow })),
    runStopGuards: overrides.runStopGuards || (() => ({ ...allow })),
  };
}

function baseEnv(dataDir, extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'test',
    HARNESS_NOTIFY: 'off',
    HARNESS_DATA_DIR: dataDir,
    HARNESS_HOOK_PROFILE: 'standard',
    HARNESS_DISABLED_HOOKS: '',
    ...extra,
  };
}

test('flags: profile handling and disabling by H-code and canonical ID', () => {
  assert.equal(resolveHookProfile({}), 'standard');
  assert.equal(resolveHookProfile({ HARNESS_HOOK_PROFILE: 'STRICT' }), 'strict');
  assert.equal(resolveHookProfile({ HARNESS_HOOK_PROFILE: 'unknown-mode' }), 'standard');

  assert.equal(isHookEnabled('H01', { env: { HARNESS_HOOK_PROFILE: 'off' } }), false);
  assert.equal(
    isHookEnabled('H02', { profiles: ['standard', 'strict'], env: { HARNESS_HOOK_PROFILE: 'minimal' } }),
    false
  );
  assert.equal(
    isHookEnabled('H01', { profiles: ['minimal', 'standard', 'strict'], env: { HARNESS_HOOK_PROFILE: 'minimal' } }),
    true
  );

  // Disabling by short code disables canonical ID too (case-insensitive)
  const disableCodeEnv = { HARNESS_DISABLED_HOOKS: 'h01, H08' };
  assert.equal(isHookEnabled('H01', { env: disableCodeEnv }), false);
  assert.equal(isHookEnabled('session:start', { env: disableCodeEnv }), false);
  assert.equal(isHookEnabled('pre:gateguard', { env: disableCodeEnv }), false);
  assert.equal(isHookEnabled('H02', { env: disableCodeEnv }), true);

  // Disabling by canonical ID disables code and that canonical ID, without breaking sibling IDs
  const disableCanonicalEnv = { HARNESS_DISABLED_HOOKS: 'post:context-monitor, post:silent-failure' };
  assert.equal(isHookEnabled('H03', { env: disableCanonicalEnv }), false);
  assert.equal(isHookEnabled('post:context-monitor', { env: disableCanonicalEnv }), false);
  assert.equal(isHookEnabled('post:silent-failure', { env: disableCanonicalEnv }), false);
  assert.equal(isHookEnabled('stop:silent-failure', { env: disableCanonicalEnv }), true);
  assert.equal(isHookEnabled('H15', { env: disableCanonicalEnv }), true);
  assert.equal(isHookEnabled('H15', { env: { HARNESS_DISABLED_HOOKS: 'post:silent-failure, stop:silent-failure' } }), false);
});

test('state: atomic save, sanitization, corruption recovery, and 14-day auto-sweep', (t) => {
  const dataDir = makeTempDir('harness-state-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const env = baseEnv(dataDir);
  const resolveDataDir = (e) => e.HARNESS_DATA_DIR;

  assert.equal(sanitizeSessionId('../etc/passwd?a=1'), '___etc_passwd_a_1');

  const initial = loadState('sess/1', { env, resolveDataDir });
  assert.equal(initial.toolCallCount, 0);
  assert.deepEqual(initial.recentTools, []);

  initial.toolCallCount = 7;
  initial.readFiles.push('/tmp/a.js');
  const savedPath = saveState('sess/1', initial, { env, resolveDataDir });
  assert.ok(fs.existsSync(savedPath));

  // Verify no stray .tmp files left behind
  const runtimeFiles = fs.readdirSync(path.dirname(savedPath));
  assert.equal(runtimeFiles.some((f) => f.endsWith('.tmp')), false);

  const reloaded = loadState('sess/1', { env, resolveDataDir });
  assert.equal(reloaded.toolCallCount, 7);
  assert.deepEqual(reloaded.readFiles, ['/tmp/a.js']);

  // Corrupt JSON recovery
  const corruptFile = getStateFilePath('corrupt-sess', { env, resolveDataDir });
  fs.writeFileSync(corruptFile, '{bad-json', 'utf8');
  const recovered = loadState('corrupt-sess', { env, resolveDataDir });
  assert.equal(recovered.toolCallCount, 0);
  assert.equal(fs.existsSync(corruptFile), false);

  // 14-day sweep
  const runtimeDir = path.dirname(savedPath);
  const oldFile = path.join(runtimeDir, 'expired-session.json');
  const freshFile = path.join(runtimeDir, 'fresh-session.json');
  fs.writeFileSync(oldFile, '{}', 'utf8');
  fs.writeFileSync(freshFile, '{}', 'utf8');
  const sixteenDaysAgo = new Date(Date.now() - 16 * 24 * 60 * 60 * 1000);
  fs.utimesSync(oldFile, sixteenDaysAgo, sixteenDaysAgo);

  const swept = sweepExpiredStates(runtimeDir, { excludeFile: 'sess_1.json' });
  assert.equal(swept, 1);
  assert.equal(fs.existsSync(oldFile), false);
  assert.equal(fs.existsSync(freshFile), true);
  assert.equal(fs.existsSync(savedPath), true);
});

test('H07 skill-router: matches Chinese and English prompts against fixture and real INDEX.md (<50ms)', (t) => {
  const tmpDir = makeTempDir('harness-skills-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fixtureIndex = path.join(tmpDir, 'INDEX.md');
  fs.writeFileSync(
    fixtureIndex,
    [
      '# Skill Vault Index',
      '',
      '| Name | Keywords | Scene Tags | Source | Path |',
      '| --- | --- | --- | --- | --- |',
      '| sepia | sepia, writing, prose, de-ai, humanize, story | writing, prose, de-ai | fixture | skills/sepia |',
      '| perf-audit | performance, profiling, benchmark | perf, optimization | fixture | skills/perf-audit |',
    ].join('\n'),
    'utf8'
  );

  const workspaceSkills = path.join(tmpDir, 'ws', '.agents', 'skills', 'custom-browser');
  fs.mkdirSync(workspaceSkills, { recursive: true });
  fs.writeFileSync(
    path.join(workspaceSkills, 'SKILL.md'),
    [
      '---',
      'name: custom-browser',
      'description: |',
      '  Automate browser testing and take web screenshots.',
      '---',
      '# Custom Browser',
    ].join('\n'),
    'utf8'
  );

  const envFixture = {
    HARNESS_SKILL_VAULT_INDEX: fixtureIndex,
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
  };

  const t0 = performance.now();
  const zhRes = routeSkills('帮我润色文章去除AI味', { cwd: path.join(tmpDir, 'ws'), env: envFixture });
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 50, `Expected skill-router < 50ms, took ${elapsed.toFixed(2)}ms`);
  assert.match(zhRes.formatted, /\[SkillHint\] Relevant skills in Vault\/Workspace:/);
  assert.match(zhRes.formatted, /sepia \(writing, prose, de-ai\)/);
  assert.doesNotMatch(zhRes.formatted, /custom-browser/);

  const enRes = routeSkills('prose de-ai', { cwd: path.join(tmpDir, 'ws'), env: envFixture });
  assert.match(enRes.formatted, /sepia/);

  const browserRes = routeSkills('打开浏览器截图网页', { cwd: path.join(tmpDir, 'ws'), env: envFixture });
  assert.match(browserRes.formatted, /custom-browser/);

  const noneRes = routeSkills('calculate fibonacci sum', { cwd: path.join(tmpDir, 'ws'), env: envFixture });
  assert.equal(noneRes.formatted, '');
});

test('H02 suggest-compact: token thresholds (200k & 1M) and toolCallCount fallback (50, +25)', (t) => {
  const dataDir = makeTempDir('harness-h02-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let mockUsage = { contextTokens: 150000, windowTokens: 200000 };
  const memory = createStubMemory({
    dataDir,
    readTranscriptUsage: () => mockUsage,
  });
  const guards = createNoopGuards();
  const env = baseEnv(dataDir);

  // Below 160k on 200k window -> silent
  let res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-token', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(res.additionalContext, '');

  // Cross 160k -> triggers bucket 1
  mockUsage = { contextTokens: 160000, windowTokens: 200000 };
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-token', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(res.additionalContext, /\[SuggestCompact\]/);

  // Within same 60k bucket -> does not spam
  mockUsage = { contextTokens: 190000, windowTokens: 200000 };
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-token', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Write', toolInput: { filePath: 'a.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(res.additionalContext, '');

  // Cross 160k + 60k = 220k (or via HARNESS_CONTEXT_WINDOW_TOKENS=1000000 testing 250k / 310k)
  mockUsage = { contextTokens: 240000, windowTokens: 1000000 };
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-1m', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(res.additionalContext, '');

  mockUsage = { contextTokens: 250000, windowTokens: 1000000 };
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-1m', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(res.additionalContext, /250k\/1000k/);

  mockUsage = { contextTokens: 310000, windowTokens: 1000000 };
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-1m', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'MultiEdit', toolInput: { filePath: 'a.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(res.additionalContext, /310k\/1000k/);

  // Env override HARNESS_CONTEXT_WINDOW_TOKENS overrides transcript window
  mockUsage = { contextTokens: 160000, windowTokens: 1000000 };
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-override', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env: { ...env, HARNESS_CONTEXT_WINDOW_TOKENS: '200000' }, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(res.additionalContext, /160k\/200k/);

  // Secondary signal: toolCallCount === 50, then 75
  const noTokenMem = createStubMemory({ dataDir, readTranscriptUsage: () => null });
  const seedState = createDefaultState('s-count');
  seedState.toolCallCount = 48;
  saveState('s-count', seedState, { env, resolveDataDir: noTokenMem.resolveDataDir });

  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-count', cwd: dataDir, toolName: 'Edit', toolInput: { filePath: 'b.js' } },
    { env, memory: noTokenMem, guards, resolveDataDir: noTokenMem.resolveDataDir }
  );
  assert.equal(res.additionalContext, ''); // count 49

  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-count', cwd: dataDir, toolName: 'Edit', toolInput: { filePath: 'b.js' } },
    { env, memory: noTokenMem, guards, resolveDataDir: noTokenMem.resolveDataDir }
  );
  assert.match(res.additionalContext, /50 tool calls/); // count 50

  const state74 = loadState('s-count', { env, resolveDataDir: noTokenMem.resolveDataDir });
  state74.toolCallCount = 74;
  saveState('s-count', state74, { env, resolveDataDir: noTokenMem.resolveDataDir });
  res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-count', cwd: dataDir, toolName: 'Write', toolInput: { filePath: 'b.js' } },
    { env, memory: noTokenMem, guards, resolveDataDir: noTokenMem.resolveDataDir }
  );
  assert.match(res.additionalContext, /75 tool calls/);
});

test('H03 context-monitor: 5/5 loop detection, >20 editedFiles scope creep, and 35%/25% context warnings', (t) => {
  const dataDir = makeTempDir('harness-h03-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let mockUsage = null;
  const memory = createStubMemory({ dataDir, readTranscriptUsage: () => mockUsage });
  const guards = createNoopGuards();
  const env = baseEnv(dataDir);

  // 4 identical reads -> no loop warning; 5th identical read -> Loop Warning
  for (let i = 0; i < 4; i += 1) {
    const r = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 's-loop', cwd: dataDir, toolName: 'Read', toolInput: { filePath: 'src/app.js' } },
      { env, memory, guards, resolveDataDir: memory.resolveDataDir }
    );
    assert.equal(r.warnings.length, 0);
  }
  const loopRes = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 's-loop', cwd: dataDir, toolName: 'Read', toolInput: { filePath: 'src/app.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.ok(loopRes.warnings.some((w) => w.includes('Loop Warning')));

  // Scope creep (> 20 editedFiles)
  const scopeState = createDefaultState('s-scope');
  scopeState.editedFiles = Array.from({ length: 20 }, (_, idx) => `/tmp/file-${idx}.js`);
  saveState('s-scope', scopeState, { env, resolveDataDir: memory.resolveDataDir });

  const scopeRes = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 's-scope', cwd: dataDir, toolName: 'Edit', toolInput: { filePath: 'file-20.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.ok(scopeRes.warnings.some((w) => w.includes('Scope Creep')));

  // Context warnings: <=35% WARNING, <=25% CRITICAL + docs/STATUS.md reminder
  mockUsage = { contextTokens: 132000, windowTokens: 200000 }; // 34% remaining
  const warnRes = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 's-ctx', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Read', toolInput: { filePath: 'x.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.ok(warnRes.warnings.some((w) => w.includes('Context WARNING')));

  mockUsage = { contextTokens: 154000, windowTokens: 200000 }; // 23% remaining
  const critRes = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 's-ctx', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Read', toolInput: { filePath: 'y.js' } },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  assert.ok(critRes.warnings.some((w) => w.includes('Context CRITICAL') && w.includes('docs/STATUS.md')));
});

test('H01, H04, H05, H06, H20, H22, and Antigravity PreInvocation flush', (t) => {
  const dataDir = makeTempDir('harness-lifecycle-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let mockUsage = { contextTokens: 160000, windowTokens: 200000 }; // 20% remaining
  const memory = createStubMemory({
    dataDir,
    readTranscriptUsage: () => mockUsage,
    saveSessionSnapshot: () => ({ savedPath: '/tmp/snap.md', statusStaleWarning: 'docs/STATUS.md appears stale' }),
  });
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  // H01 SessionStart
  const startRes = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 's-life', cwd: dataDir },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(startRes.additionalContext, 'Mock Session Bundle');
  assert.equal(memory.calls.loadSessionStartBundle[0].maxChars, 8000);

  // H20 PostToolUse records observations on toolError, guard warning, and edit, but not plain Read
  const guardsWarn = createNoopGuards({
    runPostToolGuards: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: ['[H15] possible empty catch'] }),
  });
  dispatchEvent(
    { host: 'antigravity', eventName: 'PostToolUse', sessionId: 's-ag', cwd: dataDir, toolName: 'Edit', toolInput: { filePath: 'app.js' } },
    { env, memory, guards: guardsWarn, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(memory.calls.recordObservation.length, 1);
  assert.equal(memory.calls.recordObservation[0].type, 'guard-warn');

  const noOpGuards = createNoopGuards();
  dispatchEvent(
    { host: 'antigravity', eventName: 'PostToolUse', sessionId: 's-ag', cwd: dataDir, toolName: 'Read', toolInput: { filePath: 'app.js' } },
    { env, memory, guards: noOpGuards, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(memory.calls.recordObservation.length, 1);

  dispatchEvent(
    { host: 'antigravity', eventName: 'PostToolUse', sessionId: 's-ag', cwd: dataDir, toolName: 'Bash', toolInput: { command: 'npm test' }, toolError: 'exit 1' },
    { env, memory, guards: noOpGuards, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(memory.calls.recordObservation.length, 2);
  assert.equal(memory.calls.recordObservation[1].type, 'tool-failure');

  // PreInvocation flushes pendingContext from Antigravity PostToolUse AND auto-triggers H04 once when <= 25%
  const preInv1 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 's-ag', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', prompt: 'continue' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(preInv1.additionalContext, /\[H15\] possible empty catch/);
  assert.match(preInv1.additionalContext, /\[AutoPreCompact\]/);
  assert.equal(memory.calls.saveSessionSnapshot.length, 1);
  assert.equal(memory.calls.saveSessionSnapshot[0].trigger, 'pre-compact');

  // Second PreInvocation at <= 25% does NOT re-trigger H04 auto-compact or repeat flushed pendingContext
  const preInv2 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 's-ag', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', prompt: 'next step' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(preInv2.additionalContext, '');
  assert.equal(memory.calls.saveSessionSnapshot.length, 1);

  // Explicit PreCompact
  const preCompactRes = dispatchEvent(
    { host: 'claude', eventName: 'PreCompact', sessionId: 's-life', cwd: dataDir, transcriptPath: '/tmp/t.jsonl' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(preCompactRes.additionalContext, /Session checkpoint saved/);
  assert.ok(preCompactRes.warnings.includes('docs/STATUS.md appears stale'));

  // Stop (H05 + H20 observe-only under Governed RSI + H22)
  const stopRes = dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 's-life', cwd: dataDir, transcriptPath: '/tmp/t.jsonl' },
    { env, memory, guards: noOpGuards, resolveDataDir: memory.resolveDataDir }
  );
  assert.ok(stopRes.warnings.includes('docs/STATUS.md appears stale'));
  assert.equal(memory.calls.evaluateSessionObservations.length, 0, 'Governed RSI must not silently auto-promote instincts on Stop');

  // SessionEnd (H06) clears transient buffers & sets endedAt
  dispatchEvent(
    { host: 'claude', eventName: 'SessionEnd', sessionId: 's-life', cwd: dataDir },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  const endedState = loadState('s-life', { env, resolveDataDir: memory.resolveDataDir });
  assert.ok(endedState.endedAt);
  assert.deepEqual(endedState.recentTools, []);
  assert.deepEqual(endedState.pendingContext, []);

  // H22 desktop notification: suppressed in test/off, escapes & dispatches safely when enabled
  assert.equal(sendDesktopNotification({ env: { NODE_ENV: 'test' }, platform: 'darwin' }), false);
  assert.equal(sendDesktopNotification({ env: { HARNESS_NOTIFY: 'off' }, platform: 'darwin' }), false);

  let itermOut = '';
  const itermSent = sendDesktopNotification({
    title: 'Harness',
    message: 'Done',
    env: { TERM_PROGRAM: 'iTerm.app' },
    platform: 'darwin',
    writeItermFn: (seq) => { itermOut = seq; },
  });
  assert.equal(itermSent, true);
  assert.equal(itermOut, '\x1b]9;Harness: Done\x07');

  let osaArgs = null;
  const osaSent = sendDesktopNotification({
    title: 'Harness',
    message: 'Quote "here"\nline2',
    env: { TERM_PROGRAM: 'Apple_Terminal' },
    platform: 'darwin',
    execSyncFn: (cmd, args) => { osaArgs = { cmd, args }; },
  });
  assert.equal(osaSent, true);
  assert.equal(osaArgs.cmd, 'osascript');
  assert.match(osaArgs.args[1], /Quote \\"here\\" line2/);
  assert.equal(escapeAppleScriptString('a"b\\c\nd'), 'a\\"b\\\\c d');
});

test('dispatcher: guard blocks propagate while lifecycle errors never block', (t) => {
  const dataDir = makeTempDir('harness-disp-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const env = baseEnv(dataDir);
  const brokenMemory = createStubMemory({
    dataDir,
    loadSessionStartBundle: () => { throw new Error('simulated vault failure'); },
    readTranscriptUsage: () => { throw new Error('corrupt transcript'); },
  });

  // Broken lifecycle telemetry MUST NOT block
  const startRes = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 's-err', cwd: dataDir },
    { env, memory: brokenMemory, resolveDataDir: brokenMemory.resolveDataDir }
  );
  assert.equal(startRes.decision, 'allow');
  assert.ok(startRes.warnings.some((w) => w.includes('simulated vault failure')));

  const preRes = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-err', cwd: dataDir, transcriptPath: '/tmp/t.jsonl', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env, memory: brokenMemory, guards: createNoopGuards(), resolveDataDir: brokenMemory.resolveDataDir }
  );
  assert.equal(preRes.decision, 'allow');

  // Guard block propagates cleanly
  const blockingGuards = createNoopGuards({
    runPreToolGuards: () => ({
      decision: 'block',
      reason: 'GateGuard: Read existing file first',
      additionalContext: '',
      warnings: [],
    }),
  });
  const blockRes = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 's-block', cwd: dataDir, toolName: 'Edit', toolInput: { filePath: 'existing.js' } },
    { env, memory: brokenMemory, guards: blockingGuards, resolveDataDir: brokenMemory.resolveDataDir }
  );
  assert.equal(blockRes.decision, 'block');
  assert.match(blockRes.reason, /GateGuard/);
});

test('integration with real core/memory: SessionStart, transcript threshold, H20 observation->instinct, Stop snapshot', (t) => {
  const dataDir = makeTempDir('harness-int-data-');
  const projectDir = makeTempDir('harness-int-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'docs', 'STATUS.md'), '# STATUS\n- Ready for testing\n', 'utf8');
  const oldTime = new Date(Date.now() - 60000);
  fs.utimesSync(path.join(projectDir, 'docs', 'STATUS.md'), oldTime, oldTime);

  const editedSource = path.join(projectDir, 'app.js');
  fs.writeFileSync(editedSource, 'const x = 1;\n', 'utf8');

  const transcriptPath = path.join(dataDir, 'claude-transcript.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({
        type: 'assistant',
        message: {
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 150000, cache_read_input_tokens: 12000, cache_creation_input_tokens: 0 },
          content: [{ type: 'tool_use', name: 'Edit', input: { file_path: editedSource } }],
        },
      }),
    ].join('\n'),
    'utf8'
  );

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const guards = createNoopGuards();

  // 1. Real SessionStart reads docs/STATUS.md
  const s1 = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'int-1', cwd: projectDir },
    { env, guards }
  );
  assert.equal(s1.decision, 'allow');
  assert.match(s1.additionalContext, /Ready for testing/);
  assert.ok(s1.additionalContext.length <= 8000);

  // 2. Real PreToolUse reads transcript (162k / 200k) -> triggers H02 SuggestCompact
  const preRes = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 'int-1', cwd: projectDir, transcriptPath, toolName: 'Edit', toolInput: { filePath: editedSource } },
    { env, guards }
  );
  assert.match(preRes.additionalContext, /\[SuggestCompact\]/);

  // 3. Repeated tool errors -> H20 records observations -> Stop evaluates & snapshots
  for (let i = 0; i < 2; i += 1) {
    const postRes = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 'int-1', cwd: projectDir, transcriptPath, toolName: 'Bash', toolInput: { command: 'npm test' }, toolError: 'ERR_ASSERTION' },
      { env, guards }
    );
    if (i === 0) {
      assert.ok(postRes.warnings.some((w) => w.includes('Context CRITICAL')));
    } else {
      assert.equal(postRes.warnings.some((w) => w.includes('Context CRITICAL')), false);
    }
  }

  const stopRes = dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 'int-1', cwd: projectDir, transcriptPath },
    { env, guards }
  );
  assert.equal(stopRes.decision, 'allow');
  assert.ok(stopRes.warnings.some((w) => w.includes('STATUS.md')));

  // 4. Subsequent SessionStart loads saved prior-session snapshot with Stale-Replay Guard
  const s2 = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'int-2', cwd: projectDir },
    { env, guards }
  );
  assert.match(s2.additionalContext, /HISTORICAL REFERENCE ONLY/);
});

test('integration with real core/hooks/guards + core/memory: GateGuard Read->Edit flow & Stop silent failure gate', (t) => {
  const dataDir = makeTempDir('harness-full-data-');
  const projectDir = makeTempDir('harness-full-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const targetFile = path.join(projectDir, 'index.js');
  fs.writeFileSync(targetFile, 'function run() { return 1; }\n', 'utf8');
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  // Unread existing file Edit -> blocked by real GateGuard (H08)
  const blocked = dispatchEvent(
    {
      host: 'claude',
      eventName: 'PreToolUse',
      sessionId: 'full-1',
      cwd: projectDir,
      toolName: 'Edit',
      toolInput: { filePath: targetFile, oldString: 'return 1;', newString: 'try { foo(); } catch (e) {}' },
    },
    { env }
  );
  assert.equal(blocked.decision, 'block');

  // Read updates state.readFiles via PostToolUse -> subsequent Edit allowed
  dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 'full-1', cwd: projectDir, toolName: 'Read', toolInput: { filePath: targetFile } },
    { env }
  );

  const allowedEdit = dispatchEvent(
    {
      host: 'claude',
      eventName: 'PreToolUse',
      sessionId: 'full-1',
      cwd: projectDir,
      toolName: 'Edit',
      toolInput: { filePath: targetFile, oldString: 'return 1;', newString: 'try { foo(); } catch (e) {}' },
    },
    { env }
  );
  assert.equal(allowedEdit.decision, 'allow');

  // Simulate written file with empty catch -> PostToolUse records editedFiles & warns -> Stop blocks once, allows on iteration 2
  fs.writeFileSync(targetFile, 'function run() { try { foo(); } catch (e) {} }\n', 'utf8');
  const postEdit = dispatchEvent(
    {
      host: 'claude',
      eventName: 'PostToolUse',
      sessionId: 'full-1',
      cwd: projectDir,
      toolName: 'Edit',
      toolInput: { filePath: targetFile, oldString: 'return 1;', newString: 'try { foo(); } catch (e) {}' },
    },
    { env }
  );
  assert.ok(postEdit.warnings.some((w) => w.includes('SF01')));

  const stop1 = dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 'full-1', cwd: projectDir, stopIteration: 1 },
    { env }
  );
  assert.equal(stop1.decision, 'block');

  const stop2 = dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 'full-1', cwd: projectDir, stopIteration: 2 },
    { env }
  );
  assert.equal(stop2.decision, 'allow');
});

test('flags & state: H04 post-compact aliases and extended session state persistence/sanitization', (t) => {
  const dataDir = makeTempDir('harness-state-v2-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  assert.equal(isHookEnabled('session:post-compact', { env: { HARNESS_HOOK_PROFILE: 'standard' } }), true);
  assert.equal(isHookEnabled('post:compact', { env: { HARNESS_HOOK_PROFILE: 'standard' } }), true);
  assert.equal(isHookEnabled('session:post-compact', { env: { HARNESS_DISABLED_HOOKS: 'H04' } }), false);
  assert.equal(isHookEnabled('post:compact', { env: { HARNESS_DISABLED_HOOKS: 'H04' } }), false);
  assert.equal(
    isHookEnabled('session:post-compact', { env: { HARNESS_DISABLED_HOOKS: 'session:pre-compact' } }),
    true
  );

  const env = baseEnv(dataDir);
  const resolveDataDir = (e) => e.HARNESS_DATA_DIR;
  const defaults = createDefaultState('s-ext');
  assert.deepEqual(defaults.sessionEditedFiles, []);
  assert.equal(defaults.lastContextTokens, 0);
  assert.equal(defaults.lastSeenCompactionCount, 0);

  defaults.sessionEditedFiles.push('/tmp/one.js');
  defaults.lastContextTokens = 64000;
  defaults.lastSeenCompactionCount = 2;
  saveState('s-ext', defaults, { env, resolveDataDir });

  const reloaded = loadState('s-ext', { env, resolveDataDir });
  assert.deepEqual(reloaded.sessionEditedFiles, ['/tmp/one.js']);
  assert.equal(reloaded.lastContextTokens, 64000);
  assert.equal(reloaded.lastSeenCompactionCount, 2);

  // Corrupt numeric values sanitize safely to 0
  const filePath = getStateFilePath('s-ext', { env, resolveDataDir });
  const rawObj = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  rawObj.lastContextTokens = -50;
  rawObj.lastSeenCompactionCount = 'bad';
  rawObj.sessionEditedFiles = ['valid.js', 42, '', null];
  fs.writeFileSync(filePath, JSON.stringify(rawObj), 'utf8');

  const sanitized = loadState('s-ext', { env, resolveDataDir });
  assert.deepEqual(sanitized.sessionEditedFiles, ['valid.js']);
  assert.equal(sanitized.lastContextTokens, 0);
  assert.equal(sanitized.lastSeenCompactionCount, 0);
});

test('post-compaction recovery: Claude SessionStart(compact), Codex PostCompact, and GateGuard re-enforcement', (t) => {
  const dataDir = makeTempDir('harness-compact-data-');
  const projectDir = makeTempDir('harness-compact-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'docs', 'STATUS.md'), '# STATUS\n- Milestone: Phase 2\n', 'utf8');
  fs.writeFileSync(path.join(projectDir, 'docs', 'HANDOFF.md'), '# HANDOFF\n## Latest\n- Verify git status first\n', 'utf8');
  const sourceFile = path.join(projectDir, 'module.js');
  fs.writeFileSync(sourceFile, 'const ok = true;\n', 'utf8');

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  // Verify normalizeEvent preserves source & modelName
  const norm = normalizeEvent({
    host: 'claude',
    eventName: 'SessionStart',
    rawPayload: { session_source: 'compact', model: 'claude-sonnet-4-5[1m]' },
  });
  assert.equal(norm.source, 'compact');
  assert.equal(norm.modelName, 'claude-sonnet-4-5[1m]');

  // Read file so GateGuard allows editing before compaction
  dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 'c-1', cwd: projectDir, toolName: 'Read', toolInput: { filePath: sourceFile } },
    { env }
  );
  const preCompactEdit = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 'c-1', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: sourceFile } },
    { env }
  );
  assert.equal(preCompactEdit.decision, 'allow');

  // Seed compact bucket & gatedFiles to prove existing state is reset on compact SessionStart
  const seeded = loadState('c-1', { env });
  seeded.gatedFiles.push(path.join(projectDir, 'other.js'));
  seeded.lastCompactBucket = 3;
  seeded.preCompactTriggeredAtBucket = 3;
  saveState('c-1', seeded, { env });

  // (a) Claude SessionStart with source: 'compact'
  const claudeCompact = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'c-1', cwd: projectDir, source: 'compact' },
    { env }
  );
  assert.match(claudeCompact.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.match(claudeCompact.additionalContext, /docs\/STATUS\.md/);
  assert.match(claudeCompact.additionalContext, /docs\/HANDOFF\.md/);
  assert.match(claudeCompact.additionalContext, /git status/);
  assert.match(claudeCompact.additionalContext, /Milestone: Phase 2/);
  assert.match(claudeCompact.additionalContext, /Verify git status first/);

  const afterClaudeCompact = loadState('c-1', { env });
  assert.deepEqual(afterClaudeCompact.readFiles, []);
  assert.deepEqual(afterClaudeCompact.gatedFiles, []);
  assert.equal(afterClaudeCompact.lastCompactBucket, 0);
  assert.equal(afterClaudeCompact.preCompactTriggeredAtBucket, 0);
  assert.equal(afterClaudeCompact.lastSeenCompactionCount, 1);

  // GateGuard MUST re-enforce Read before Edit after compaction
  const blockedAfterCompact = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 'c-1', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: sourceFile } },
    { env }
  );
  assert.equal(blockedAfterCompact.decision, 'block');
  assert.match(blockedAfterCompact.reason, /GateGuard/);

  // (b) Codex PostCompact gated by H04 / session:post-compact
  const codexState = createDefaultState('codex-1');
  codexState.readFiles = [sourceFile];
  codexState.gatedFiles = [sourceFile];
  saveState('codex-1', codexState, { env });

  const codexDisabled = handlePostCompact(
    { host: 'codex', eventName: 'PostCompact', sessionId: 'codex-1', cwd: projectDir },
    { env: { ...env, HARNESS_DISABLED_HOOKS: 'session:post-compact' }, state: loadState('codex-1', { env }) }
  );
  assert.equal(codexDisabled.additionalContext, '');

  const codexRes = dispatchEvent(
    { host: 'codex', eventName: 'PostCompact', sessionId: 'codex-1', cwd: projectDir },
    { env }
  );
  assert.match(codexRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.match(codexRes.additionalContext, /Milestone: Phase 2/);
  const afterCodex = loadState('codex-1', { env });
  assert.deepEqual(afterCodex.readFiles, []);
  assert.deepEqual(afterCodex.gatedFiles, []);

  // Direct export smoke check for applyPostCompactionReset
  const directState = createDefaultState('direct-1');
  directState.readFiles = ['/tmp/stale.js'];
  const directRecovery = applyPostCompactionReset(directState, { cwd: projectDir, host: 'claude' }, { env });
  assert.deepEqual(directState.readFiles, []);
  assert.match(directRecovery.additionalContext, /\[Harness Post-Compaction Recovery\]/);
});

test('Antigravity PreInvocation compaction detection: compactionCount jump, >=45% token drop, and modelHint forwarding', (t) => {
  const dataDir = makeTempDir('harness-ag-compact-');
  const projectDir = makeTempDir('harness-ag-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'docs', 'STATUS.md'), '# STATUS\n- Ag recovery active\n', 'utf8');

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const receivedHints = [];
  let mockUsage = { inputTokens: 80000, contextTokens: 80000, windowTokens: 1000000, compactionCount: 0 };
  const memory = createStubMemory({
    dataDir,
    loadSessionStartBundle: () => ({
      text: 'Status: Ag recovery active',
      sections: { statusDoc: 'Ag recovery active', handoffs: '', lastSession: '', instincts: '', projectMeta: '' },
      truncated: false,
    }),
  });
  memory.readTranscriptUsage = (tp, opts) => {
    receivedHints.push({ tp, opts });
    return mockUsage;
  };

  // Seed readFiles before compaction
  const seed = createDefaultState('ag-count');
  seed.readFiles = ['/tmp/old-read.js'];
  saveState('ag-count', seed, { env, resolveDataDir: memory.resolveDataDir });

  // Turn 1: baseline 80k tokens, compactionCount 0
  const t1 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-count', cwd: projectDir, transcriptPath: '/tmp/ag.jsonl', modelName: 'gemini-3-pro' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(t1.additionalContext, '');
  assert.equal(receivedHints[0].opts.modelHint, 'gemini-3-pro');
  let st = loadState('ag-count', { env, resolveDataDir: memory.resolveDataDir });
  assert.equal(st.lastContextTokens, 80000);
  assert.equal(st.lastSeenCompactionCount, 0);

  // Turn 2: compactionCount increments to 1 with inputTokens: 0 right after boundary
  mockUsage = { inputTokens: 0, contextTokens: 0, windowTokens: 1000000, compactionCount: 1 };
  const t2 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-count', cwd: projectDir, transcriptPath: '/tmp/ag.jsonl', modelName: 'gemini-3-pro' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(t2.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.match(t2.additionalContext, /Ag recovery active/);
  st = loadState('ag-count', { env, resolveDataDir: memory.resolveDataDir });
  assert.deepEqual(st.readFiles, []);
  assert.equal(st.lastSeenCompactionCount, 1);

  // Turn 3: same compactionCount 1 -> does NOT re-trigger
  mockUsage = { inputTokens: 12000, contextTokens: 12000, windowTokens: 1000000, compactionCount: 1 };
  const t3 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-count', cwd: projectDir, transcriptPath: '/tmp/ag.jsonl' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(t3.additionalContext, '');

  // Path B: >=45% token drop from >=40k without compactionCount increment
  const dropSeed = createDefaultState('ag-drop');
  dropSeed.readFiles = ['/tmp/stale-drop.js'];
  dropSeed.lastContextTokens = 90000;
  dropSeed.lastSeenCompactionCount = 0;
  saveState('ag-drop', dropSeed, { env, resolveDataDir: memory.resolveDataDir });

  mockUsage = { inputTokens: 30000, contextTokens: 30000, windowTokens: 1000000, compactionCount: 0 };
  const dropRes = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-drop', cwd: projectDir, transcriptPath: '/tmp/ag.jsonl' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(dropRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  const dropState = loadState('ag-drop', { env, resolveDataDir: memory.resolveDataDir });
  assert.deepEqual(dropState.readFiles, []);
  assert.equal(dropState.lastContextTokens, 30000);

  // Follow-up turn at 35k should not re-trigger
  mockUsage = { inputTokens: 35000, contextTokens: 35000, windowTokens: 1000000, compactionCount: 0 };
  const noRepeat = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-drop', cwd: projectDir, transcriptPath: '/tmp/ag.jsonl' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(noRepeat.additionalContext, '');

  // Integration check with real core/memory readTranscriptUsage (<CONTEXT_SUMMARY> boundary)
  const agTranscript = path.join(dataDir, 'ag-real.jsonl');
  fs.writeFileSync(
    agTranscript,
    [
      JSON.stringify({ type: 'USER_INPUT', content: 'Initial large task' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: '<CONTEXT_SUMMARY>compacted</CONTEXT_SUMMARY>' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'Continue after compact' }),
    ].join('\n'),
    'utf8'
  );
  const realRes = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-real', cwd: projectDir, transcriptPath: agTranscript, modelName: 'gemini-3-pro' },
    { env }
  );
  assert.match(realRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
});

test('H03 multi-turn scope creep: survives Stop editedFiles wipe and clears on SessionEnd', (t) => {
  const dataDir = makeTempDir('harness-scope-multi-');
  const projectDir = makeTempDir('harness-scope-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const memory = createStubMemory({ dataDir });
  const guards = createNoopGuards({
    runStopGuards: (_evt, opts) => {
      opts.state.editedFiles = [];
      return { decision: 'allow', reason: '', additionalContext: '', warnings: [] };
    },
  });

  // Turn 1: edit 12 distinct files -> Stop wipes editedFiles
  for (let i = 0; i < 12; i += 1) {
    const res = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 'multi-1', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: `file-${i}.js` } },
      { env, memory, guards, resolveDataDir: memory.resolveDataDir }
    );
    assert.equal(res.warnings.some((w) => w.includes('Scope Creep')), false);
  }
  dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 'multi-1', cwd: projectDir },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  const midState = loadState('multi-1', { env, resolveDataDir: memory.resolveDataDir });
  assert.deepEqual(midState.editedFiles, []);
  assert.equal(midState.sessionEditedFiles.length, 12);

  // Turn 2: edit 9 more distinct files -> 21 total -> triggers Scope Creep
  let scopeWarnings = [];
  for (let i = 12; i < 21; i += 1) {
    const res = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 'multi-1', cwd: projectDir, toolName: 'Write', toolInput: { filePath: `file-${i}.js` } },
      { env, memory, guards, resolveDataDir: memory.resolveDataDir }
    );
    if (res.warnings.some((w) => w.includes('Scope Creep'))) {
      scopeWarnings.push(i);
    }
  }
  assert.deepEqual(scopeWarnings, [20]);

  // Subsequent non-edit Reads do NOT spam Scope Creep
  for (let r = 0; r < 6; r += 1) {
    const readRes = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 'multi-1', cwd: projectDir, toolName: 'Read', toolInput: { filePath: `other-${r}.js` } },
      { env, memory, guards, resolveDataDir: memory.resolveDataDir }
    );
    assert.equal(readRes.warnings.some((w) => w.includes('Scope Creep')), false);
  }

  // Edits 22..25 stay quiet, edit 26 (index 25, +5 from 21) warns once more
  for (let i = 21; i < 26; i += 1) {
    const res = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 'multi-1', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: `file-${i}.js` } },
      { env, memory, guards, resolveDataDir: memory.resolveDataDir }
    );
    assert.equal(res.warnings.some((w) => w.includes('Scope Creep')), i === 25);
  }

  // SessionEnd clears sessionEditedFiles
  dispatchEvent(
    { host: 'claude', eventName: 'SessionEnd', sessionId: 'multi-1', cwd: projectDir },
    { env, memory, guards, resolveDataDir: memory.resolveDataDir }
  );
  const ended = loadState('multi-1', { env, resolveDataDir: memory.resolveDataDir });
  assert.deepEqual(ended.sessionEditedFiles, []);
  assert.equal(ended.lastScopeWarnLength, 0);
});

test('H20 observation learning: PreToolUse blocks/warns and PostToolUse preserve detail.ruleId', (t) => {
  const dataDir = makeTempDir('harness-obs-data-');
  const projectDir = makeTempDir('harness-obs-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const targetFile = path.join(projectDir, 'existing.js');
  fs.writeFileSync(targetFile, 'const a = 1;\n', 'utf8');

  // PreToolUse real H10 block-no-verify -> guard-block with ruleId H10
  const obsMemory = createStubMemory({ dataDir });
  const h10Res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 'obs-1', cwd: projectDir, toolName: 'Bash', toolInput: { command: 'git commit --no-verify -m "wip"' } },
    { env, memory: obsMemory, resolveDataDir: obsMemory.resolveDataDir }
  );
  assert.equal(h10Res.decision, 'block');
  assert.equal(obsMemory.calls.recordObservation.length, 1);
  assert.equal(obsMemory.calls.recordObservation[0].type, 'guard-block');
  assert.equal(obsMemory.calls.recordObservation[0].detail.ruleId, 'H10');

  // PreToolUse real H08 GateGuard block -> guard-block with ruleId H08
  const h08Res = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 'obs-1', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: targetFile } },
    { env, memory: obsMemory, resolveDataDir: obsMemory.resolveDataDir }
  );
  assert.equal(h08Res.decision, 'block');
  assert.equal(obsMemory.calls.recordObservation.length, 2);
  assert.equal(obsMemory.calls.recordObservation[1].detail.ruleId, 'H08');

  // Direct unit checks for recordPreToolObservation & recordPostToolObservation ruleId extraction
  recordPreToolObservation(
    { cwd: projectDir, sessionId: 'obs-1', toolName: 'Write', toolInput: { filePath: 'notes.md' } },
    { decision: 'allow', warnings: ['[H12 Doc Warning] ad-hoc doc'] },
    { env, memory: obsMemory }
  );
  assert.equal(obsMemory.calls.recordObservation[2].type, 'guard-warn');
  assert.equal(obsMemory.calls.recordObservation[2].detail.ruleId, 'H12');

  recordPostToolObservation(
    { cwd: projectDir, sessionId: 'obs-1', toolName: 'Edit', toolInput: { filePath: 'a.js' } },
    { env, memory: obsMemory, guardResult: { decision: 'allow', warnings: ['[H15/SF01] a.js:1 (high) empty catch'] } }
  );
  assert.equal(obsMemory.calls.recordObservation[3].type, 'guard-warn');
  assert.equal(obsMemory.calls.recordObservation[3].detail.ruleId, 'SF01');

  recordPostToolObservation(
    { cwd: projectDir, sessionId: 'obs-1', toolName: 'Bash', toolError: 'ENOSPC: no space left on device' },
    { env, memory: obsMemory }
  );
  assert.equal(obsMemory.calls.recordObservation[4].type, 'tool-failure');
  assert.equal(obsMemory.calls.recordObservation[4].detail.errorCategory, 'disk-full');
  assert.equal(obsMemory.calls.recordObservation[4].detail.ruleId, undefined, 'Generic H20:Bash must not override root-cause clustering');

  // End-to-end with real core/memory + core/evolve:
  // (a) 4 retries in 1 session without repair evidence do NOT create a pending proposal
  for (let i = 0; i < 4; i += 1) {
    const b = dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', sessionId: 'obs-real', cwd: projectDir, toolName: 'Bash', toolInput: { command: `git commit --no-verify -m "msg-${i}"` } },
      { env }
    );
    assert.equal(b.decision, 'block');
  }
  dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 'obs-real', cwd: projectDir },
    { env }
  );
  const beforePromote = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'obs-real-1b', cwd: projectDir },
    { env }
  );
  assert.doesNotMatch(beforePromote.additionalContext, /## Active Instincts/);

  const evolve = require('../core/evolve');
  const unverifiedRes = evolve.generateProposals({ cwd: projectDir, minCount: 2, env });
  assert.equal(unverifiedRes.created.length, 0, 'Same-session retries without repair evidence must not enter proposal queue');

  // (b) Across 2 independent sessions with successful edit + exit-0 verification -> qualifies, promotes, and surfaces at SessionStart
  for (const sid of ['obs-verified-1', 'obs-verified-2']) {
    const b = dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', sessionId: sid, cwd: projectDir, toolName: 'Bash', toolInput: { command: 'git commit --no-verify -m "wip"' } },
      { env }
    );
    assert.equal(b.decision, 'block');
    dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: sid, cwd: projectDir, toolName: 'Edit', toolInput: { filePath: targetFile, oldString: 'const a = 1;', newString: 'const a = 2;' } },
      { env }
    );
    dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: sid, cwd: projectDir, toolName: 'Bash', toolInput: { command: 'npm test' } },
      { env }
    );
  }
  const propRes = evolve.generateProposals({ cwd: projectDir, minCount: 2, env });
  assert.ok(propRes.created.length >= 1);
  const promoRes = evolve.promoteProposal(propRes.created[0].id, { cwd: projectDir, env });
  assert.equal(promoRes.promoted, true);

  const nextStart = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'obs-real-2', cwd: projectDir },
    { env }
  );
  assert.match(nextStart.additionalContext, /## Active Instincts/);
  assert.match(nextStart.additionalContext, /H10/);
});

test('Antigravity Stop non-blocking warnings buffer to pendingContext and flush on next PreInvocation', (t) => {
  const dataDir = makeTempDir('harness-ag-stop-');
  const projectDir = makeTempDir('harness-ag-stop-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const memory = createStubMemory({
    dataDir,
    saveSessionSnapshot: () => ({ savedPath: '/tmp/snap.md', statusStaleWarning: 'docs/STATUS.md appears stale' }),
  });
  const warnStopGuards = createNoopGuards({
    runStopGuards: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: ['[H15 Warning] medium catch'] }),
  });

  const stopRes = dispatchEvent(
    { host: 'antigravity', eventName: 'Stop', sessionId: 'ag-stop', cwd: projectDir },
    { env, memory, guards: warnStopGuards, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(stopRes.decision, 'allow');

  const preInv = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-stop', cwd: projectDir, prompt: 'next' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(preInv.additionalContext, /\[H15 Warning\] medium catch/);
  assert.match(preInv.additionalContext, /docs\/STATUS\.md appears stale/);

  // Flushed once -> second PreInvocation does not repeat
  const preInv2 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'ag-stop', cwd: projectDir, prompt: 'next' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(preInv2.additionalContext, '');
});

test('skill-router: scans ~/.claude/skills (HARNESS_CLAUDE_SKILLS_DIR), deduplicates, and tolerates missing dir', (t) => {
  const tmpDir = makeTempDir('harness-claude-skills-');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const claudeSkillsDir = path.join(tmpDir, 'claude-skills');
  const globalSkillsDir = path.join(tmpDir, 'global-skills');
  const wsDir = path.join(tmpDir, 'workspace');
  const wsSkillsDir = path.join(wsDir, '.agents', 'skills');

  fs.mkdirSync(path.join(claudeSkillsDir, 'claude-only-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeSkillsDir, 'claude-only-skill', 'SKILL.md'),
    '---\nname: claude-only-skill\nkeywords: [playwright, e2e]\ndescription: Run Playwright browser regression checks.\n---\n',
    'utf8'
  );

  // Overlapping skill name in claudeSkillsDir and workspace skills -> deduplicated & tags merged
  fs.mkdirSync(path.join(claudeSkillsDir, 'shared-audit'), { recursive: true });
  fs.writeFileSync(
    path.join(claudeSkillsDir, 'shared-audit', 'SKILL.md'),
    '---\nname: shared-audit\nkeywords: [security]\ntags: [claude-tag]\n---\n',
    'utf8'
  );
  fs.mkdirSync(path.join(wsSkillsDir, 'shared-audit'), { recursive: true });
  fs.writeFileSync(
    path.join(wsSkillsDir, 'shared-audit', 'SKILL.md'),
    '---\nname: shared-audit\nkeywords: [owasp]\ntags: [workspace-tag]\n---\n',
    'utf8'
  );

  const env = {
    HARNESS_SKILL_VAULT_INDEX: 'off',
    HARNESS_GLOBAL_SKILLS_DIR: globalSkillsDir,
    HARNESS_CLAUDE_SKILLS_DIR: claudeSkillsDir,
  };

  const loaded = loadAvailableSkills({ cwd: wsDir, env });
  const sharedEntries = loaded.filter((s) => s.name === 'shared-audit');
  assert.equal(sharedEntries.length, 1);
  assert.ok(sharedEntries[0].keywords.includes('security'));
  assert.ok(sharedEntries[0].keywords.includes('owasp'));

  const routed = routeSkills('run playwright e2e checks', { cwd: wsDir, env });
  assert.match(routed.formatted, /claude-only-skill/);

  // Non-existent HARNESS_CLAUDE_SKILLS_DIR does not throw
  const missingRes = routeSkills('run playwright e2e checks', {
    cwd: wsDir,
    env: {
      HARNESS_SKILL_VAULT_INDEX: 'off',
      HARNESS_GLOBAL_SKILLS_DIR: path.join(tmpDir, 'nonexistent-global'),
      HARNESS_CLAUDE_SKILLS_DIR: path.join(tmpDir, 'nonexistent-claude'),
    },
  });
  assert.equal(missingRes.formatted, '');
});

test('Antigravity dogfooding fixes: SYSTEM_MESSAGE/GENERIC no-op, compactionCount clamp, host/modelHint/sessionId forwarding', (t) => {
  const dataDir = makeTempDir('harness-ag-dogfood-data-');
  const projectDir = makeTempDir('harness-ag-dogfood-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'docs', 'STATUS.md'), '# STATUS\n- Active sprint\n', 'utf8');
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  // 1. Real transcript with SYSTEM_MESSAGE & GENERIC mentioning <CONTEXT_SUMMARY> does NOT trigger PreInvocation recovery
  const transcriptPath = path.join(dataDir, 'ag-prose.jsonl');
  fs.writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ type: 'USER_INPUT', content: 'Check sessions.js' }),
      JSON.stringify({ type: 'SYSTEM_MESSAGE', content: '<CONTEXT_SUMMARY>injected system text</CONTEXT_SUMMARY>' }),
      JSON.stringify({ type: 'GENERIC', content: 'Discussing <CONTEXT_SUMMARY> marker in docs' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Checking `<CONTEXT_SUMMARY>` handling', input_tokens: 12000 }),
    ].join('\n'),
    'utf8'
  );

  const prosePre = dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreInvocation',
      sessionId: 'ag-dogfood-1',
      cwd: projectDir,
      transcriptPath,
      modelName: 'auto',
    },
    { env }
  );
  assert.equal(prosePre.additionalContext, '');
  let st = loadState('ag-dogfood-1', { env });
  assert.equal(st.lastSeenCompactionCount, 0);
  assert.equal(st.lastContextTokens, 12000);

  // 2. usageCount < prevCount clamps state.lastSeenCompactionCount downward WITHOUT triggering recovery
  st.lastSeenCompactionCount = 4;
  saveState('ag-dogfood-1', st, { env });
  const clampedPre = dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreInvocation',
      sessionId: 'ag-dogfood-1',
      cwd: projectDir,
      transcriptPath,
      modelName: 'auto',
    },
    { env }
  );
  assert.equal(clampedPre.additionalContext, '');
  st = loadState('ag-dogfood-1', { env });
  assert.equal(st.lastSeenCompactionCount, 0);

  // 3. Stop saves snapshot with host + modelHint; intra-session CHECKPOINT compaction skips echoing own Stop snapshot
  const stopRes = dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'Stop',
      sessionId: 'ag-dogfood-1',
      cwd: projectDir,
      transcriptPath,
      modelName: 'auto',
    },
    { env }
  );
  assert.equal(stopRes.decision, 'allow');

  fs.appendFileSync(
    transcriptPath,
    `\n${JSON.stringify({ source: 'SYSTEM', type: 'CHECKPOINT', content: '# Resuming from a compaction' })}\n`,
    'utf8'
  );
  const compactPre = dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreInvocation',
      sessionId: 'ag-dogfood-1',
      cwd: projectDir,
      transcriptPath,
      modelName: 'auto',
    },
    { env }
  );
  assert.match(compactPre.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.match(compactPre.additionalContext, /Active sprint/);
  assert.doesNotMatch(compactPre.additionalContext, /BEGIN PRIOR-SESSION SUMMARY/);

  // 4. Verify host & modelHint forwarding explicitly via stub memory
  const recorded = { usageOpts: null, bundleOpts: null, snapOpts: [] };
  const stubMem = createStubMemory({
    dataDir,
    loadSessionStartBundle: (args) => {
      recorded.bundleOpts = args;
      return { text: 'bundle', sections: {}, truncated: false };
    },
    saveSessionSnapshot: (args) => {
      recorded.snapOpts.push(args);
      return { savedPath: '/tmp/s.md', statusStaleWarning: '' };
    },
  });
  stubMem.readTranscriptUsage = (_tp, opts) => {
    recorded.usageOpts = opts;
    return { inputTokens: 10000, contextTokens: 10000, windowTokens: 1000000, compactionCount: 1 };
  };

  dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreInvocation',
      sessionId: 'ag-stub-1',
      cwd: projectDir,
      transcriptPath: '/tmp/t.jsonl',
      modelName: 'auto',
    },
    { env, memory: stubMem, resolveDataDir: stubMem.resolveDataDir }
  );
  assert.equal(recorded.usageOpts.host, 'antigravity');
  assert.equal(recorded.usageOpts.modelHint, 'auto');
  assert.equal(recorded.bundleOpts.sessionId, 'ag-stub-1');

  dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreCompact',
      sessionId: 'ag-stub-1',
      cwd: projectDir,
      transcriptPath: '/tmp/t.jsonl',
      modelName: 'auto',
    },
    { env, memory: stubMem, resolveDataDir: stubMem.resolveDataDir }
  );
  dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'Stop',
      sessionId: 'ag-stub-1',
      cwd: projectDir,
      transcriptPath: '/tmp/t.jsonl',
      modelName: 'auto',
    },
    { env, memory: stubMem, guards: createNoopGuards(), resolveDataDir: stubMem.resolveDataDir }
  );
  assert.equal(recorded.snapOpts.length, 2);
  assert.equal(recorded.snapOpts[0].host, 'antigravity');
  assert.equal(recorded.snapOpts[0].modelHint, 'auto');
  assert.equal(recorded.snapOpts[1].host, 'antigravity');
  assert.equal(recorded.snapOpts[1].modelHint, 'auto');
});

test('H07 PreInvocation SkillHint deduplication across turns and reset on compaction', (t) => {
  const dataDir = makeTempDir('harness-h07-dedup-data-');
  const projectDir = makeTempDir('harness-h07-dedup-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const skillsDir = path.join(projectDir, '.agents', 'skills');
  fs.mkdirSync(path.join(skillsDir, 'playwright-e2e'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, 'playwright-e2e', 'SKILL.md'),
    '---\nname: playwright-e2e\nkeywords: [playwright, browser, e2e]\ntags: [testing, browser]\n---\n',
    'utf8'
  );
  fs.mkdirSync(path.join(skillsDir, 'sql-tuning'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, 'sql-tuning', 'SKILL.md'),
    '---\nname: sql-tuning\nkeywords: [postgres, query, index]\ntags: [database, perf]\n---\n',
    'utf8'
  );

  const env = baseEnv(dataDir, {
    HARNESS_SKILL_VAULT_INDEX: 'off',
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_CLAUDE_SKILLS_DIR: 'off',
  });
  const memory = createStubMemory({ dataDir });

  // Verify default state field & non-string sanitization
  assert.equal(createDefaultState('s-def').lastRoutedPromptSig, '');

  // (a) First PreInvocation emits [SkillHint] and persists lastRoutedPromptSig
  const r1 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'dedup-1', cwd: projectDir, prompt: 'run playwright e2e checks' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(r1.additionalContext, /\[SkillHint\].*playwright-e2e/);
  const sig1 = loadState('dedup-1', { env, resolveDataDir: memory.resolveDataDir }).lastRoutedPromptSig;
  assert.match(sig1, /^[0-9a-f]{12}$/);

  // Consecutive PreInvocation with same prompt (even with surrounding whitespace) suppresses duplicate [SkillHint]
  const r2 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'dedup-1', cwd: projectDir, prompt: '  run playwright e2e checks\n' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(r2.additionalContext, '');

  // (b) Different prompt re-emits [SkillHint] and updates lastRoutedPromptSig
  const r3 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'dedup-1', cwd: projectDir, prompt: 'optimize postgres query index' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(r3.additionalContext, /\[SkillHint\].*sql-tuning/);
  const sig2 = loadState('dedup-1', { env, resolveDataDir: memory.resolveDataDir }).lastRoutedPromptSig;
  assert.notEqual(sig2, sig1);

  // (c) Compaction resets lastRoutedPromptSig so the same prompt re-routes
  const stBeforeCompact = loadState('dedup-1', { env, resolveDataDir: memory.resolveDataDir });
  applyPostCompactionReset(stBeforeCompact, { cwd: projectDir, host: 'antigravity' }, { env, memory });
  assert.equal(stBeforeCompact.lastRoutedPromptSig, '');
  saveState('dedup-1', stBeforeCompact, { env, resolveDataDir: memory.resolveDataDir });

  const r4 = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'dedup-1', cwd: projectDir, prompt: 'optimize postgres query index' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(r4.additionalContext, /\[SkillHint\].*sql-tuning/);

  // Also verify intra-PreInvocation compaction reset re-routes the same prompt in the same turn
  let mockUsage = { inputTokens: 10000, contextTokens: 10000, windowTokens: 1000000, compactionCount: 2 };
  memory.readTranscriptUsage = () => mockUsage;
  const r5 = dispatchEvent(
    {
      host: 'antigravity',
      eventName: 'PreInvocation',
      sessionId: 'dedup-1',
      cwd: projectDir,
      transcriptPath: '/tmp/t.jsonl',
      prompt: 'optimize postgres query index',
    },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(r5.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.match(r5.additionalContext, /\[SkillHint\].*sql-tuning/);
});

test('ReplyStatus surfacing for watermarks/auto-save & H22 CLI-only desktop notification policy', (t) => {
  const dataDir = makeTempDir('harness-reply-status-');
  const fakeHome = makeTempDir('harness-notify-home-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  });

  // 1. Default standard profile suppresses forced [ReplyStatus] footer while keeping watermark signal
  let mockUsage = { inputTokens: 260000, contextTokens: 260000, windowTokens: 1000000, compactionCount: 0 };
  const memory = createStubMemory({
    dataDir,
    readTranscriptUsage: () => mockUsage,
    saveSessionSnapshot: () => ({ savedPath: path.join(dataDir, 'snap.md'), statusStaleWarning: '' }),
  });
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  const defaultPromptRes = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 'rs-default', cwd: dataDir, transcriptPath: '/tmp/c.jsonl', prompt: 'hello' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(defaultPromptRes.additionalContext, /\[SuggestCompact\]/);
  assert.doesNotMatch(defaultPromptRes.additionalContext, /\[ReplyStatus/, 'Default standard profile must not force [ReplyStatus]');

  const defaultCompactRes = dispatchEvent(
    { host: 'codex', eventName: 'PostCompact', sessionId: 'rs-default', cwd: dataDir },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(defaultCompactRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.doesNotMatch(defaultCompactRes.additionalContext, /\[ReplyStatus/);

  // Explicit opt-in HARNESS_REPLY_STATUS=1 restores [ReplyStatus] directive on watermarks/auto-save
  const optInEnv = { ...env, HARNESS_REPLY_STATUS: '1' };
  const promptRes = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 'rs-1', cwd: dataDir, transcriptPath: '/tmp/c.jsonl', prompt: 'hello' },
    { env: optInEnv, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(promptRes.additionalContext, /\[SuggestCompact\]/);
  assert.match(promptRes.additionalContext, /\[ReplyStatus.*?\]: > 📎 上下文水位 26% \(260k\/1000k\)/);

  // Same bucket on consecutive UserPromptSubmit does not repeat
  const promptRepeat = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 'rs-1', cwd: dataDir, transcriptPath: '/tmp/c.jsonl', prompt: 'hello 2' },
    { env: optInEnv, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(promptRepeat.additionalContext, '');

  // Crossing <= 25% remaining triggers AutoPreCompact with a single [ReplyStatus] when opted in (and 0 by default)
  mockUsage = { inputTokens: 800000, contextTokens: 800000, windowTokens: 1000000, compactionCount: 0 };
  const autoDefault = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'rs-2-off', cwd: dataDir, transcriptPath: '/tmp/ag.jsonl', prompt: 'continue' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(autoDefault.additionalContext, /\[AutoPreCompact\]/);
  assert.doesNotMatch(autoDefault.additionalContext, /\[ReplyStatus/);

  const autoRes = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 'rs-2', cwd: dataDir, transcriptPath: '/tmp/ag.jsonl', prompt: 'continue' },
    { env: optInEnv, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(autoRes.additionalContext, /\[AutoPreCompact\]/);
  assert.match(autoRes.additionalContext, /已自动保存压缩前快照/);
  assert.equal((autoRes.additionalContext.match(/\[ReplyStatus/g) || []).length, 1);

  // 2. H22 desktop notifications: Antigravity skipped; Codex with `notify =` skipped; bare Codex & Claude CLI notify; HARNESS_NOTIFY=all overrides
  const codexDir = path.join(fakeHome, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'config.toml'), 'notify = ["echo", "turn-ended"]\n', 'utf8');

  const notifyEnv = { HOME: fakeHome, USERPROFILE: fakeHome, TERM_PROGRAM: 'Apple_Terminal' };
  assert.equal(shouldSendDesktopNotification({ host: 'antigravity', env: notifyEnv, platform: 'darwin' }), false);
  assert.equal(shouldSendDesktopNotification({ host: 'codex', env: notifyEnv, platform: 'darwin' }), false);
  assert.equal(shouldSendDesktopNotification({ host: 'claude', env: notifyEnv, platform: 'darwin' }), true);
  assert.equal(
    shouldSendDesktopNotification({ host: 'antigravity', env: { ...notifyEnv, HARNESS_NOTIFY: 'all' }, platform: 'darwin' }),
    true
  );

  // Codex without native `notify =` still notifies in bare CLI
  const bareHome = makeTempDir('harness-bare-codex-');
  t.after(() => fs.rmSync(bareHome, { recursive: true, force: true }));
  let sentCount = 0;
  const sentBareCodex = sendDesktopNotification({
    host: 'codex',
    env: { HOME: bareHome, USERPROFILE: bareHome, TERM_PROGRAM: 'Apple_Terminal' },
    platform: 'darwin',
    execSyncFn: () => { sentCount += 1; },
  });
  assert.equal(sentBareCodex, true);
  assert.equal(sentCount, 1);
});

test('Ticket #15: SessionStart and PostCompact enforce unified final output budget including banner, markers, and explicit env cap', (t) => {
  const dataDir = makeTempDir('harness-budget-data-');
  const projectDir = makeTempDir('harness-budget-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const memory = require('../core/memory');
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, 'docs', 'STATUS.md'),
    `# STATUS\n${'中文项目状态与背景说明-LongStatusBlock-'.repeat(300)}\n`,
    'utf8'
  );
  memory.upsertInstinct(
    {
      id: 'budget-instinct',
      title: 'Keep migrations reversible',
      scope: 'project',
      confidence: 0.9,
      action: 'Always write down migration alongside up migration',
    },
    { cwd: projectDir, env }
  );
  memory.vaultHandoff(
    {
      fromHost: 'codex',
      toHost: 'claude',
      title: 'Finish budget test',
      body: 'Verify PostCompact obeys HARNESS_SESSION_START_MAX_CHARS',
    },
    { cwd: projectDir, env }
  );
  memory.saveSessionSnapshot({ cwd: projectDir, sessionId: 'old-sess', env });

  // 1. Default 8,000-char cap on PostCompact (with banner) and SessionStart
  const startRes = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 'new-sess', cwd: projectDir },
    { env }
  );
  assert.ok(startRes.additionalContext.length <= 8000, `SessionStart exceeded 8000: ${startRes.additionalContext.length}`);
  assert.ok(startRes.additionalContext.includes('Keep migrations reversible'));
  assert.ok(startRes.additionalContext.includes('Finish budget test'));

  const postCompactRes = dispatchEvent(
    { host: 'codex', eventName: 'PostCompact', sessionId: 'new-sess', cwd: projectDir },
    { env }
  );
  assert.ok(postCompactRes.additionalContext.length <= 8000, `PostCompact exceeded 8000: ${postCompactRes.additionalContext.length}`);
  assert.match(postCompactRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assert.ok(postCompactRes.additionalContext.includes('Keep migrations reversible'));

  // 2. Tight explicit cap via HARNESS_SESSION_START_MAX_CHARS=700 on PostCompact MUST include banner and still be <= 700
  const tightEnv = { ...env, HARNESS_SESSION_START_MAX_CHARS: '700' };
  const tightCompact = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', source: 'compact', sessionId: 'tight-sess', cwd: projectDir },
    { env: tightEnv }
  );
  assert.ok(
    tightCompact.additionalContext.length <= 700,
    `Expected tight PostCompact <= 700 chars including banner, got ${tightCompact.additionalContext.length}`
  );
  assert.match(tightCompact.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  if (tightCompact.additionalContext.includes('--- BEGIN PRIOR-SESSION SUMMARY ---')) {
    assert.ok(tightCompact.additionalContext.includes('--- END PRIOR-SESSION SUMMARY ---'));
  }
});

test('Ticket #16: failed edits stay out of Stop batch list, skill hints cap at 1 & dedup across UserPromptSubmit and PreInvocation', (t) => {
  const dataDir = makeTempDir('harness-t16-data-');
  const projectDir = makeTempDir('harness-t16-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const env = baseEnv(dataDir, {
    HARNESS_SKILL_VAULT_INDEX: 'off',
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_CLAUDE_SKILLS_DIR: 'off',
  });

  // 1. Failed Edit (toolError) and blocked Edit MUST NOT enter editedFiles or sessionEditedFiles
  const brokenFile = path.join(projectDir, 'broken.js');
  fs.writeFileSync(brokenFile, 'try { run(); } catch (e) {}\n', 'utf8');

  // Blocked by H08 GateGuard on PreToolUse -> not tracked
  const blockedPre = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 't16-edit', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: brokenFile } },
    { env }
  );
  assert.equal(blockedPre.decision, 'block');
  assert.deepEqual(loadState('t16-edit', { env }).editedFiles, []);

  // Failed PostToolUse (toolError set) -> MUST NOT enter editedFiles or sessionEditedFiles
  dispatchEvent(
    {
      host: 'claude',
      eventName: 'PostToolUse',
      sessionId: 't16-edit',
      cwd: projectDir,
      toolName: 'Edit',
      toolInput: { filePath: brokenFile, oldString: 'nope', newString: 'fixed' },
      toolError: 'Target string not found in file',
    },
    { env }
  );
  const stAfterFail = loadState('t16-edit', { env });
  assert.deepEqual(stAfterFail.editedFiles, [], 'Failed edit must not enter state.editedFiles');
  assert.deepEqual(stAfterFail.sessionEditedFiles, [], 'Failed edit must not enter state.sessionEditedFiles');

  // Stop runs cleanly without scanning the failed edit file
  const stopRes = dispatchEvent(
    { host: 'claude', eventName: 'Stop', sessionId: 't16-edit', cwd: projectDir, stopIteration: 1 },
    { env }
  );
  assert.equal(stopRes.decision, 'allow', 'Stop must not inspect files whose edit failed');

  // 2. Skill routing caps at 1 high-confidence match by default and deduplicates across UserPromptSubmit <-> PreInvocation
  const skillsDir = path.join(projectDir, '.agents', 'skills');
  for (const [name, keywords] of [
    ['playwright-e2e', 'playwright, browser, e2e, screenshot'],
    ['browser-inspect', 'browser, screenshot, dom, web'],
    ['web-testing', 'browser, testing, e2e, web'],
  ]) {
    fs.mkdirSync(path.join(skillsDir, name), { recursive: true });
    fs.writeFileSync(
      path.join(skillsDir, name, 'SKILL.md'),
      `---\nname: ${name}\nkeywords: [${keywords}]\ntags: [browser, testing]\n---\n`,
      'utf8'
    );
  }

  const routed = routeSkills('run playwright browser e2e screenshot check', { cwd: projectDir, env });
  assert.equal(routed.matches.length, 1, 'Default skill-router must cap at 1 high-confidence match');
  assert.equal(routed.matches[0].name, 'playwright-e2e');

  // UserPromptSubmit emits hint once, then PreInvocation with same prompt is deduplicated
  const memory = createStubMemory({ dataDir });
  const ups = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 't16-route', cwd: projectDir, prompt: 'run playwright browser e2e screenshot check' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.match(ups.additionalContext, /\[SkillHint\].*playwright-e2e/);
  assert.doesNotMatch(ups.additionalContext, /browser-inspect/);

  const preInvSame = dispatchEvent(
    { host: 'antigravity', eventName: 'PreInvocation', sessionId: 't16-route', cwd: projectDir, prompt: '  run playwright   browser e2e screenshot check \n' },
    { env, memory, resolveDataDir: memory.resolveDataDir }
  );
  assert.equal(preInvSame.additionalContext, '', 'PreInvocation must deduplicate same prompt already routed by UserPromptSubmit');
});

test('Ticket #19: SessionStart appends one-line RSI notice for mature pending proposals, deduplicates same evidence, and stays silent after rejection', (t) => {
  const dataDir = makeTempDir('harness-t19-rsi-data-');
  const projA = makeTempDir('harness-t19-rsi-projA-');
  const projB = makeTempDir('harness-t19-rsi-projB-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projA, { recursive: true, force: true });
    fs.rmSync(projB, { recursive: true, force: true });
  });

  const evolve = require('../core/evolve');
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });

  // Create a mature pending proposal in projA (2 independent sessions)
  for (let i = 1; i <= 2; i += 1) {
    evolve.observePattern({
      cwd: projA,
      sessionId: `t19-s${i}`,
      type: 'user-correction',
      summary: 'Always verify Redis TTL on cache writes',
      detail: { pattern: 'redis-ttl-check', fixHint: 'Always pass explicit EX TTL when writing Redis cache keys.' },
      env,
    });
  }
  const prop = evolve.generateProposals({ cwd: projA, minCount: 2, env }).created[0];
  assert.ok(prop);

  // 1. First SessionStart in projA appends a single-line RSI prompt containing proposal ID, project, and session count
  const start1 = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 't19-next-1', cwd: projA },
    { env }
  );
  const rsiLines1 = start1.additionalContext.split('\n').filter((l) => l.includes('[Governed RSI]'));
  assert.equal(rsiLines1.length, 1, `Expected 1-line RSI prompt, got:\n${start1.additionalContext}`);
  assert.ok(rsiLines1[0].includes(prop.id), 'Must include proposal ID');
  assert.ok(rsiLines1[0].includes(path.basename(projA)), 'Must include target project name');
  assert.match(rsiLines1[0], /2/, 'Must include recurring session count');
  assert.ok(start1.additionalContext.length <= 8000);

  // 2. Second SessionStart with same evidence does NOT repeat the notice
  const start2 = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 't19-next-2', cwd: projA },
    { env }
  );
  assert.doesNotMatch(start2.additionalContext, /\[Governed RSI\]/, 'Same evidence must not repeat RSI notice');

  // 3. Project B must NOT see Project A's project-scoped proposal
  const startProjB = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 't19-projb', cwd: projB },
    { env }
  );
  assert.doesNotMatch(startProjB.additionalContext, /\[Governed RSI\]/);

  // 4. Rejecting proposal keeps it silent until new evidence arrives
  evolve.rejectProposal(prop.id, { reason: 'Not needed now', env });
  evolve.generateProposals({ cwd: projA, minCount: 2, env });
  const startAfterReject = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', sessionId: 't19-after-reject', cwd: projA },
    { env }
  );
  assert.doesNotMatch(startAfterReject.additionalContext, /\[Governed RSI\]/, 'Rejected proposal must stay silent without new evidence');
});

test('Ticket #33: Post-compaction recovery banner appends 1-line Output Contract re-anchor before optional ReplyStatus', (t) => {
  const dataDir = makeTempDir('harness-t33-data-');
  const projectDir = makeTempDir('harness-t33-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(projectDir, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(projectDir, 'docs', 'STATUS.md'), '# STATUS\n- Active release: v5.1.0\n', 'utf8');
  fs.writeFileSync(path.join(projectDir, 'docs', 'HANDOFF.md'), '# HANDOFF\n- Verify banner order\n', 'utf8');
  const sourceFile = path.join(projectDir, 'service.js');
  fs.writeFileSync(sourceFile, 'export const ready = true;\n', 'utf8');

  const env = baseEnv(dataDir, {
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_SKILL_VAULT_INDEX: 'off',
    HARNESS_REPLY_STATUS: '',
  });

  // Seed a prior Read so GateGuard allows editing before compaction
  dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 't33-default', cwd: projectDir, toolName: 'Read', toolInput: { filePath: sourceFile } },
    { env }
  );
  const beforeCompactEdit = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 't33-default', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: sourceFile } },
    { env }
  );
  assert.equal(beforeCompactEdit.decision, 'allow');

  // 1. Default env (HARNESS_REPLY_STATUS silent): SessionStart(compact) via unified dispatcher
  const defaultRes = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', source: 'compact', sessionId: 't33-default', cwd: projectDir },
    { env }
  );
  assert.equal(defaultRes.decision, 'allow');
  assert.ok(defaultRes.additionalContext.length <= 8000, 'Default PostCompact output must stay within 8,000-char budget');

  const defaultBannerLines = defaultRes.additionalContext.split('\n\n')[0].split('\n');
  assert.equal(defaultBannerLines.length, 4, `Expected 4 banner lines in default env, got:\n${defaultBannerLines.join('\n')}`);
  assert.equal(defaultBannerLines[0], '[Harness Post-Compaction Recovery]');
  assert.match(defaultBannerLines[1], /GateGuard/i);
  assert.match(defaultBannerLines[2], /docs\/STATUS\.md.*docs\/HANDOFF\.md.*git status/);

  // Line 4 is the single-line Output Contract re-anchor covering all four core pillars
  const reminderLine = defaultBannerLines[3];
  assert.match(reminderLine, /Output Contract/i);
  assert.match(reminderLine, /conclusions/i);
  assert.match(reminderLine, /Decision Budget/i);
  assert.match(reminderLine, /multi-step progress/i);
  assert.match(reminderLine, /blocking questions? last/i);
  assert.match(reminderLine, /load-bearing/i);

  // Default env must remain completely silent on [ReplyStatus] / > 📎
  assert.doesNotMatch(defaultRes.additionalContext, /\[ReplyStatus/);
  assert.doesNotMatch(defaultRes.additionalContext, /> 📎/);

  // Existing GateGuard read invalidation still enforced after compaction
  const afterCompactEdit = dispatchEvent(
    { host: 'claude', eventName: 'PreToolUse', sessionId: 't33-default', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: sourceFile } },
    { env }
  );
  assert.equal(afterCompactEdit.decision, 'block');
  assert.match(afterCompactEdit.reason, /GateGuard/);

  // 2. Opt-in env (HARNESS_REPLY_STATUS=1): PostCompact via unified dispatcher
  const optInEnv = { ...env, HARNESS_REPLY_STATUS: '1' };
  const optInRes = dispatchEvent(
    { host: 'codex', eventName: 'PostCompact', sessionId: 't33-optin', cwd: projectDir },
    { env: optInEnv }
  );
  assert.equal(optInRes.decision, 'allow');
  assert.ok(optInRes.additionalContext.length <= 8000, 'Opt-in PostCompact output must stay within 8,000-char budget');

  const optInBannerLines = optInRes.additionalContext.split('\n\n')[0].split('\n');
  assert.equal(optInBannerLines.length, 5, `Expected 5 banner lines with HARNESS_REPLY_STATUS=1, got:\n${optInBannerLines.join('\n')}`);
  assert.equal(optInBannerLines[0], '[Harness Post-Compaction Recovery]');
  assert.match(optInBannerLines[1], /GateGuard/i);
  assert.match(optInBannerLines[2], /docs\/STATUS\.md.*docs\/HANDOFF\.md.*git status/);
  assert.equal(optInBannerLines[3], reminderLine, 'Output Contract reminder must precede [ReplyStatus]');
  assert.match(optInBannerLines[4], /\[ReplyStatus.*?\]: > 📎 /);

  // 3. Tight context budget (700 chars) preserves the entire recovery banner including Output Contract line and ReplyStatus
  const tightOptInRes = dispatchEvent(
    { host: 'codex', eventName: 'PostCompact', sessionId: 't33-tight', cwd: projectDir },
    { env: { ...optInEnv, HARNESS_SESSION_START_MAX_CHARS: '700' } }
  );
  assert.ok(
    tightOptInRes.additionalContext.length <= 700,
    `Expected tight PostCompact <= 700 chars, got ${tightOptInRes.additionalContext.length}`
  );
  assert.match(tightOptInRes.additionalContext, /Output Contract/);
  assert.match(tightOptInRes.additionalContext, /\[ReplyStatus.*?\]: > 📎 /);

  // 4. ADR-0005 zero per-turn tax: ordinary UserPromptSubmit must NOT inject Output Contract reminder
  const promptRes = dispatchEvent(
    { host: 'claude', eventName: 'UserPromptSubmit', sessionId: 't33-default', cwd: projectDir, prompt: 'continue with tests' },
    { env }
  );
  assert.doesNotMatch(promptRes.additionalContext, /Output Contract/);
});

test('Ticket #38: loopBreaker state defaults, legacy JSON compatibility, sanitization, and <=20 file cap', (t) => {
  const dataDir = makeTempDir('harness-t38-state-');
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const env = baseEnv(dataDir);
  const resolveDataDir = (e) => e.HARNESS_DATA_DIR;

  // 1. Default state includes bounded loopBreaker shape
  const defaults = createDefaultState('t38-def');
  assert.deepEqual(defaults.loopBreaker, {
    lastErrorCategory: '',
    lastTargetKey: '',
    sameCategoryStreak: 0,
    activeEditFile: '',
    fileFailureCounts: {},
    pendingEditFailureForFile: false,
    cooldownRemaining: 0,
  });

  // 2. Legacy runtime state JSON missing loopBreaker loads cleanly with defaults
  const legacyPath = getStateFilePath('t38-legacy', { env, resolveDataDir });
  fs.mkdirSync(path.dirname(legacyPath), { recursive: true });
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({
      sessionId: 't38-legacy',
      toolCallCount: 4,
      readFiles: ['/tmp/legacy.js'],
      recentTools: [],
    }),
    'utf8'
  );
  const loadedLegacy = loadState('t38-legacy', { env, resolveDataDir });
  assert.equal(loadedLegacy.toolCallCount, 4);
  assert.deepEqual(loadedLegacy.loopBreaker, defaults.loopBreaker);

  // 3. Corrupt fields sanitize cleanly and fileFailureCounts caps at <= 20 most recent entries
  const oversizedMap = {};
  for (let i = 1; i <= 25; i += 1) {
    oversizedMap[`/tmp/file-${i}.js`] = i;
  }
  oversizedMap[''] = 9;
  oversizedMap['/tmp/bad-zero.js'] = 0;
  oversizedMap['/tmp/bad-neg.js'] = -3;
  oversizedMap['/tmp/bad-str.js'] = 'nan';

  const corruptLbPath = getStateFilePath('t38-cap', { env, resolveDataDir });
  fs.writeFileSync(
    corruptLbPath,
    JSON.stringify({
      sessionId: 't38-cap',
      loopBreaker: {
        lastErrorCategory: 123,
        lastTargetKey: null,
        sameCategoryStreak: -5,
        activeEditFile: 99,
        fileFailureCounts: oversizedMap,
        pendingEditFailureForFile: 'yes',
        cooldownRemaining: -2,
      },
    }),
    'utf8'
  );

  const sanitized = loadState('t38-cap', { env, resolveDataDir });
  assert.equal(sanitized.loopBreaker.lastErrorCategory, '');
  assert.equal(sanitized.loopBreaker.lastTargetKey, '');
  assert.equal(sanitized.loopBreaker.sameCategoryStreak, 0);
  assert.equal(sanitized.loopBreaker.activeEditFile, '');
  assert.equal(sanitized.loopBreaker.pendingEditFailureForFile, true);
  assert.equal(sanitized.loopBreaker.cooldownRemaining, 0);
  const keys = Object.keys(sanitized.loopBreaker.fileFailureCounts);
  assert.equal(keys.length, 20, `Expected <= 20 bounded fileFailureCounts entries, got ${keys.length}`);
  assert.equal(keys[0], '/tmp/file-6.js');
  assert.equal(keys[19], '/tmp/file-25.js');
  assert.equal(sanitized.loopBreaker.fileFailureCounts['/tmp/file-25.js'], 25);
});

test('Ticket #38: H03 Stuck-Circuit Breaker detects all 3 triggers, deduplicates co-occurrence, and excludes PreToolUse blocks', (t) => {
  const dataDir = makeTempDir('harness-t38-triggers-');
  const projectDir = makeTempDir('harness-t38-trig-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const memory = createStubMemory({ dataDir });
  const guards = createNoopGuards();
  const opts = { env, memory, guards, resolveDataDir: memory.resolveDataDir };

  function assertUnifiedLoopWarning(warnings, reasonRe) {
    const loopWarnings = warnings.filter((w) => w.startsWith('[Loop Warning]'));
    assert.equal(loopWarnings.length, 1, `Expected exactly 1 [Loop Warning], got ${loopWarnings.length}: ${JSON.stringify(warnings)}`);
    const lines = loopWarnings[0].split('\n');
    assert.equal(lines.length, 3, `Expected 3-line [Loop Warning], got ${lines.length} lines:\n${loopWarnings[0]}`);
    assert.match(lines[0], reasonRe);
    assert.match(loopWarnings[0], /verified facts/i);
    assert.match(loopWarnings[0], /root cause/i);
    assert.match(loopWarnings[0], /diagnostic check/i);
  }

  // Trigger 1: 5/5 identical repeat upgraded to unified 3-line [Loop Warning] with decision: 'allow'
  for (let i = 0; i < 4; i += 1) {
    const r = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-exact', cwd: projectDir, toolName: 'Read', toolInput: { filePath: 'src/app.js' } },
      opts
    );
    assert.equal(r.decision, 'allow');
    assert.equal(r.warnings.length, 0);
  }
  const exact5 = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-exact', cwd: projectDir, toolName: 'Read', toolInput: { filePath: 'src/app.js' } },
    opts
  );
  assert.equal(exact5.decision, 'allow');
  assertUnifiedLoopWarning(exact5.warnings, /exact repeat/i);

  // Trigger 2a: 3 consecutive failures matching same errorCategory across different commands
  const catCmds = [
    { command: 'npm test', toolError: 'AssertionError: expected 1 to equal 2' },
    { command: 'node --test tests/a.test.js', toolError: 'ERR_ASSERTION: mismatch' },
    { command: 'npx vitest run', toolError: 'FAIL tests/b.test.js' },
  ];
  catCmds.forEach((item, idx) => {
    const r = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-cat', cwd: projectDir, toolName: 'Bash', toolInput: { command: item.command }, toolError: item.toolError },
      opts
    );
    assert.equal(r.decision, 'allow');
    if (idx < 2) {
      assert.equal(r.warnings.length, 0);
    } else {
      assertUnifiedLoopWarning(r.warnings, /failure streak/i);
    }
  });

  // Trigger 2b: 3 consecutive failures on same command with CHANGING error categories (and finite non-zero exitCode)
  const sameCmdChangingErrors = [
    { toolError: 'SyntaxError: unexpected token' },
    { toolError: 'ReferenceError: foo is not defined' },
    { exitCode: 2 },
  ];
  sameCmdChangingErrors.forEach((item, idx) => {
    const r = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-cmd', cwd: projectDir, toolName: 'Bash', toolInput: { command: 'node scripts/check.js' }, ...item },
      opts
    );
    assert.equal(r.decision, 'allow');
    if (idx < 2) {
      assert.equal(r.warnings.length, 0);
    } else {
      assertUnifiedLoopWarning(r.warnings, /failure streak/i);
    }
  });

  // Trigger 3a: 3 same-file edit-failure cycles with varying diffs AND varying failing commands/errors
  const targetFile = path.join(projectDir, 'src', 'calc.js');
  const cycleCommands = [
    { command: 'node run-a.js', toolError: 'ENOENT: missing fixture' },
    { command: 'node run-b.js', toolError: 'ETIMEDOUT: timed out' },
    { command: 'node run-c.js', toolError: 'AssertionError: wrong sum' },
  ];
  for (let i = 0; i < 3; i += 1) {
    const editRes = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-file',
        cwd: projectDir,
        toolName: 'Edit',
        toolInput: { filePath: targetFile, oldString: `v${i}`, newString: `v${i + 1}` },
      },
      opts
    );
    assert.equal(editRes.decision, 'allow');
    assert.equal(editRes.warnings.length, 0);

    const failRes = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-file',
        cwd: projectDir,
        toolName: 'Bash',
        toolInput: { command: cycleCommands[i].command },
        toolError: cycleCommands[i].toolError,
      },
      opts
    );
    assert.equal(failRes.decision, 'allow');
    if (i < 2) {
      assert.equal(failRes.warnings.length, 0);
    } else {
      assertUnifiedLoopWarning(failRes.warnings, /same-file edit-failure thrash/i);
      assert.match(failRes.warnings[0], /calc\.js/);
    }
  }

  // Trigger 3b: H14 post-tool syntax-check warnings count as qualifying direct edit failures
  const h14Guards = createNoopGuards({
    runPostToolGuards: () => ({
      decision: 'allow',
      reason: '',
      additionalContext: '',
      warnings: ['[H14] JS syntax error in src/broken.js: Unexpected token'],
    }),
  });
  for (let i = 0; i < 3; i += 1) {
    const r = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-h14',
        cwd: projectDir,
        toolName: 'Edit',
        toolInput: { filePath: path.join(projectDir, 'src', 'broken.js'), oldString: `a${i}`, newString: `b${i}` },
      },
      { env, memory, guards: h14Guards, resolveDataDir: memory.resolveDataDir }
    );
    assert.equal(r.decision, 'allow');
    if (i < 2) {
      assert.equal(r.warnings.some((w) => w.startsWith('[Loop Warning]')), false);
    } else {
      assertUnifiedLoopWarning(r.warnings, /same-file edit-failure thrash/i);
    }
  }

  // Co-occurrence deduplication: 5 identical failing calls -> #3 fires, #4 suppressed, #5 matches BOTH exact-repeat & streak -> emits at most ONE [Loop Warning] preferring failure reason + failure cooldown
  for (let i = 1; i <= 5; i += 1) {
    const r = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-cooccur',
        cwd: projectDir,
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        toolError: 'AssertionError: still failing',
      },
      opts
    );
    assert.equal(r.decision, 'allow');
    if (i === 3 || i === 5) {
      assertUnifiedLoopWarning(r.warnings, /failure streak/i);
    } else {
      assert.equal(r.warnings.filter((w) => w.startsWith('[Loop Warning]')).length, 0);
    }
  }
  const cooccurState = loadState('t38-cooccur', { env, resolveDataDir: memory.resolveDataDir });
  assert.equal(cooccurState.loopBreaker.cooldownRemaining, 1);

  // PreToolUse guard blocks MUST NOT count toward semantic thrash
  const blockingGuards = createNoopGuards({
    runPreToolGuards: () => ({
      decision: 'block',
      reason: '[H08] GateGuard: Read existing file before editing',
      additionalContext: '',
      warnings: [],
    }),
  });
  for (let i = 0; i < 4; i += 1) {
    const blocked = dispatchEvent(
      { host: 'claude', eventName: 'PreToolUse', sessionId: 't38-preblock', cwd: projectDir, toolName: 'Edit', toolInput: { filePath: targetFile } },
      { env, memory, guards: blockingGuards, resolveDataDir: memory.resolveDataDir }
    );
    assert.equal(blocked.decision, 'block');
    assert.equal(blocked.warnings.some((w) => w.startsWith('[Loop Warning]')), false);
  }
  const preBlockState = loadState('t38-preblock', { env, resolveDataDir: memory.resolveDataDir });
  assert.equal(preBlockState.loopBreaker.sameCategoryStreak, 0);
  assert.deepEqual(preBlockState.loopBreaker.fileFailureCounts, {});
});

test('Ticket #38: TDD zero-FP, passing verification reset, cooldown #3/#5/#7 cadence, and context-watermark isolation', (t) => {
  const dataDir = makeTempDir('harness-t38-tdd-');
  const projectDir = makeTempDir('harness-t38-tdd-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  let mockUsage = null;
  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const memory = createStubMemory({ dataDir, readTranscriptUsage: () => mockUsage });
  const guards = createNoopGuards();
  const opts = { env, memory, guards, resolveDataDir: memory.resolveDataDir };

  // 1. Normal red-red-green TDD: Edit test -> fail #1 -> Edit impl -> fail #2 -> Edit impl -> passing verification
  const testFile = path.join(projectDir, 'tests', 'math.test.js');
  const implFile = path.join(projectDir, 'src', 'math.js');
  const tddSteps = [
    { toolName: 'Edit', toolInput: { filePath: testFile, oldString: 'a', newString: 'b' } },
    { toolName: 'Bash', toolInput: { command: 'node --test tests/math.test.js' }, toolError: 'AssertionError: expected 4' },
    { toolName: 'Edit', toolInput: { filePath: implFile, oldString: '0', newString: '1' } },
    { toolName: 'Bash', toolInput: { command: 'node --test tests/math.test.js' }, toolError: 'AssertionError: expected 4' },
    { toolName: 'Edit', toolInput: { filePath: implFile, oldString: '1', newString: '4' } },
    { toolName: 'Bash', toolInput: { command: 'node --test tests/math.test.js' }, exitCode: 0 },
  ];
  for (const step of tddSteps) {
    const r = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-tdd', cwd: projectDir, ...step },
      opts
    );
    assert.equal(r.decision, 'allow');
    assert.equal(r.warnings.filter((w) => w.startsWith('[Loop Warning]')).length, 0);
  }

  // Counters MUST be completely reset immediately after passing verification
  const afterPass = loadState('t38-tdd', { env, resolveDataDir: memory.resolveDataDir });
  assert.equal(afterPass.loopBreaker.sameCategoryStreak, 0);
  assert.equal(afterPass.loopBreaker.lastErrorCategory, '');
  assert.equal(afterPass.loopBreaker.lastTargetKey, '');
  assert.equal(afterPass.loopBreaker.activeEditFile, '');
  assert.deepEqual(afterPass.loopBreaker.fileFailureCounts, {});
  assert.equal(afterPass.loopBreaker.pendingEditFailureForFile, false);
  assert.equal(afterPass.loopBreaker.cooldownRemaining, 0);

  // Subsequent single failure starts fresh at streak = 1 (zero warning)
  const postPassFail = dispatchEvent(
    {
      host: 'claude',
      eventName: 'PostToolUse',
      sessionId: 't38-tdd',
      cwd: projectDir,
      toolName: 'Bash',
      toolInput: { command: 'node --test tests/math.test.js' },
      toolError: 'AssertionError: new test',
    },
    opts
  );
  assert.equal(postPassFail.warnings.length, 0);
  assert.equal(loadState('t38-tdd', { env, resolveDataDir: memory.resolveDataDir }).loopBreaker.sameCategoryStreak, 1);

  // 2. 1 edit followed by 3 non-failing read/info commands emits zero warnings
  const readInfoSteps = [
    { toolName: 'Edit', toolInput: { filePath: implFile, oldString: '4', newString: '5' } },
    { toolName: 'Read', toolInput: { filePath: testFile } },
    { toolName: 'Bash', toolInput: { command: 'git status' }, exitCode: 0 },
    { toolName: 'Bash', toolInput: { command: 'ls -la' }, exitCode: 0 },
  ];
  for (const step of readInfoSteps) {
    const r = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-readinfo', cwd: projectDir, ...step },
      opts
    );
    assert.equal(r.warnings.length, 0);
  }
  assert.deepEqual(loadState('t38-readinfo', { env, resolveDataDir: memory.resolveDataDir }).loopBreaker.fileFailureCounts, {});

  // 3. Failure cooldown cadence: fires on #3, suppresses #4 (cooldownRemaining 1 -> 0), re-triggers on #5 and #7
  const firedAt = [];
  for (let i = 1; i <= 7; i += 1) {
    const r = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-cool',
        cwd: projectDir,
        toolName: 'Bash',
        toolInput: { command: `node check-${i}.js` },
        toolError: `AssertionError: failure ${i}`,
      },
      opts
    );
    if (r.warnings.some((w) => w.startsWith('[Loop Warning]'))) {
      firedAt.push(i);
    }
    const lb = loadState('t38-cool', { env, resolveDataDir: memory.resolveDataDir }).loopBreaker;
    if (i === 3 || i === 5 || i === 7) {
      assert.equal(lb.cooldownRemaining, 1, `Expected cooldownRemaining=1 right after firing at #${i}`);
    } else if (i === 4 || i === 6) {
      assert.equal(lb.cooldownRemaining, 0, `Expected cooldownRemaining=0 after suppressing #${i}`);
    }
  }
  assert.deepEqual(firedAt, [3, 5, 7]);

  // Non-failing 5-repeat is unaffected even when cooldownRemaining === 1 from an earlier failure trigger
  for (let i = 1; i <= 5; i += 1) {
    const r = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-cool',
        cwd: projectDir,
        toolName: 'Read',
        toolInput: { filePath: implFile },
      },
      opts
    );
    const hasLoop = r.warnings.some((w) => w.startsWith('[Loop Warning]'));
    assert.equal(hasLoop, i === 5, `Expected non-failing 5-repeat to fire at call #5 despite cooldownRemaining=1`);
  }

  // 4. Context-watermark (<= 35% / <= 25%) throttling remains unaffected when Stuck-Circuit Breaker triggers
  mockUsage = { contextTokens: 136000, windowTokens: 200000 }; // 32% remaining -> Context WARNING
  const wm1 = dispatchEvent(
    {
      host: 'claude',
      eventName: 'PostToolUse',
      sessionId: 't38-wm',
      cwd: projectDir,
      transcriptPath: '/tmp/wm.jsonl',
      toolName: 'Read',
      toolInput: { filePath: 'a.js' },
    },
    opts
  );
  assert.ok(wm1.warnings.some((w) => w.includes('[Context WARNING]')));

  // Next 3 calls are failing Bash commands -> call #4 triggers [Loop Warning], MUST NOT emit [Context WARNING] or reset lastWarnKey/callsSinceWarn
  for (let i = 1; i <= 3; i += 1) {
    const r = dispatchEvent(
      {
        host: 'claude',
        eventName: 'PostToolUse',
        sessionId: 't38-wm',
        cwd: projectDir,
        transcriptPath: '/tmp/wm.jsonl',
        toolName: 'Bash',
        toolInput: { command: `node fail-${i}.js` },
        toolError: `AssertionError: err ${i}`,
      },
      opts
    );
    assert.equal(r.warnings.some((w) => w.includes('[Context WARNING]')), false, `Context WARNING must stay throttled on call +${i}`);
    assert.equal(r.warnings.some((w) => w.startsWith('[Loop Warning]')), i === 3);
  }
  const wmAfterBreaker = loadState('t38-wm', { env, resolveDataDir: memory.resolveDataDir });
  assert.equal(wmAfterBreaker.lastWarnKey, 'context:warning');
  assert.equal(wmAfterBreaker.callsSinceWarn, 3);

  // Call +4 still throttled, call +5 re-emits [Context WARNING] on exact 5-call cadence
  const wm4 = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-wm', cwd: projectDir, transcriptPath: '/tmp/wm.jsonl', toolName: 'Read', toolInput: { filePath: 'b.js' } },
    opts
  );
  assert.equal(wm4.warnings.some((w) => w.includes('[Context WARNING]')), false);

  const wm5 = dispatchEvent(
    { host: 'claude', eventName: 'PostToolUse', sessionId: 't38-wm', cwd: projectDir, transcriptPath: '/tmp/wm.jsonl', toolName: 'Read', toolInput: { filePath: 'c.js' } },
    opts
  );
  assert.ok(wm5.warnings.some((w) => w.includes('[Context WARNING]')));
});

test('Ticket #38: PostCompact, SessionStart(compact), and SessionEnd (H06) clear loopBreaker completely', (t) => {
  const dataDir = makeTempDir('harness-t38-reset-');
  const projectDir = makeTempDir('harness-t38-reset-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const env = baseEnv(dataDir, { HARNESS_GLOBAL_SKILLS_DIR: 'off', HARNESS_SKILL_VAULT_INDEX: 'off' });
  const memory = createStubMemory({ dataDir });
  const guards = createNoopGuards();
  const opts = { env, memory, guards, resolveDataDir: memory.resolveDataDir };

  function seedFailures(sessionId) {
    const filePath = path.join(projectDir, 'src', 'mod.js');
    for (let i = 0; i < 2; i += 1) {
      dispatchEvent(
        { host: 'claude', eventName: 'PostToolUse', sessionId, cwd: projectDir, toolName: 'Edit', toolInput: { filePath, oldString: `a${i}`, newString: `b${i}` } },
        opts
      );
      dispatchEvent(
        { host: 'claude', eventName: 'PostToolUse', sessionId, cwd: projectDir, toolName: 'Bash', toolInput: { command: 'npm test' }, toolError: 'AssertionError: fail' },
        opts
      );
    }
    const st = loadState(sessionId, { env, resolveDataDir: memory.resolveDataDir });
    assert.equal(st.loopBreaker.sameCategoryStreak, 2);
    assert.equal(st.loopBreaker.fileFailureCounts[normalizePathKey(filePath)], 2);
  }

  function assertCleared(sessionId) {
    const st = loadState(sessionId, { env, resolveDataDir: memory.resolveDataDir });
    assert.deepEqual(st.loopBreaker, {
      lastErrorCategory: '',
      lastTargetKey: '',
      sameCategoryStreak: 0,
      activeEditFile: '',
      fileFailureCounts: {},
      pendingEditFailureForFile: false,
      cooldownRemaining: 0,
    });
    assert.deepEqual(st.recentTools, []);
    // A single subsequent failure must NOT trip the breaker
    const nextFail = dispatchEvent(
      { host: 'claude', eventName: 'PostToolUse', sessionId, cwd: projectDir, toolName: 'Bash', toolInput: { command: 'npm test' }, toolError: 'AssertionError: fail' },
      opts
    );
    assert.equal(nextFail.warnings.filter((w) => w.startsWith('[Loop Warning]')).length, 0);
  }

  // (a) PostCompact
  seedFailures('t38-post-compact');
  const pcRes = dispatchEvent(
    { host: 'codex', eventName: 'PostCompact', sessionId: 't38-post-compact', cwd: projectDir },
    opts
  );
  assert.match(pcRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assertCleared('t38-post-compact');

  // (b) SessionStart with source === 'compact'
  seedFailures('t38-start-compact');
  const scRes = dispatchEvent(
    { host: 'claude', eventName: 'SessionStart', source: 'compact', sessionId: 't38-start-compact', cwd: projectDir },
    opts
  );
  assert.match(scRes.additionalContext, /\[Harness Post-Compaction Recovery\]/);
  assertCleared('t38-start-compact');

  // (c) SessionEnd (H06)
  seedFailures('t38-session-end');
  dispatchEvent(
    { host: 'claude', eventName: 'SessionEnd', sessionId: 't38-session-end', cwd: projectDir },
    opts
  );
  assertCleared('t38-session-end');
});

test('Ticket #38: Cross-host Stuck-Circuit Breaker verification across Claude, Antigravity, Codex, and Pi clean-room', async (t) => {
  const dataDir = makeTempDir('harness-t38-hosts-');
  const projectDir = makeTempDir('harness-t38-hosts-proj-');
  t.after(() => {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  const { handleClaudePayload } = require('../adapters/claude/hook-entry');
  const { handleAntigravityPayload } = require('../adapters/antigravity/hook-entry');
  const { handleCodexPayload } = require('../adapters/codex/hook-entry');
  const { handlePiPayload } = require('../adapters/pi/hook-entry');
  const { createCleanPiRuntime } = require('../evals/pi-cleanroom');

  const env = baseEnv(dataDir, {
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_SKILL_VAULT_INDEX: 'off',
    HARNESS_CLAUDE_SKILLS_DIR: 'off',
  });

  // 1. Claude Code: 3 consecutive failing Bash PostToolUse calls emit 3-line [Loop Warning] in hookSpecificOutput.additionalContext
  let claudeOut = null;
  for (let i = 1; i <= 3; i += 1) {
    claudeOut = await handleClaudePayload(
      'PostToolUse',
      {
        session_id: 'host-claude',
        cwd: projectDir,
        tool_name: 'Bash',
        tool_input: { command: 'npm test' },
        tool_response: { is_error: true, stderr: `AssertionError: case ${i}` },
      },
      { env }
    );
    assert.equal(claudeOut.exitCode, 0);
  }
  const claudeJson = JSON.parse(claudeOut.stdout);
  assert.equal(claudeJson.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(claudeJson.hookSpecificOutput.additionalContext, /^\[Loop Warning\]/);
  assert.equal(claudeJson.hookSpecificOutput.additionalContext.split('\n').length, 3);

  // 2. Antigravity: PostToolUse buffers warning (returns '{}'), then PreInvocation flushes into injectSteps
  for (let i = 1; i <= 3; i += 1) {
    const agPost = await handleAntigravityPayload(
      'PostToolUse',
      {
        conversationId: 'host-agy',
        workspacePaths: [projectDir],
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
        error: `AssertionError: agy fail ${i}`,
      },
      { env }
    );
    assert.equal(agPost.exitCode, 0);
    assert.equal(agPost.stdout, '{}');
  }
  const agPre = await handleAntigravityPayload(
    'PreInvocation',
    {
      conversationId: 'host-agy',
      workspacePaths: [projectDir],
      lastUserInput: 'fix the failing test',
    },
    { env }
  );
  assert.equal(agPre.exitCode, 0);
  const agPreJson = JSON.parse(agPre.stdout);
  const agInjected = agPreJson.injectSteps && agPreJson.injectSteps[0]?.systemMessage?.systemMessage;
  assert.ok(agInjected, 'Expected Antigravity PreInvocation to flush buffered [Loop Warning]');
  assert.match(agInjected, /\[Loop Warning\]/);
  assert.match(agInjected, /verified facts/i);

  // 3. Codex: PostToolUse with non-zero tool_response.exit_code surfaces [Loop Warning] cleanly
  let codexOut = null;
  for (let i = 1; i <= 3; i += 1) {
    codexOut = await handleCodexPayload(
      'PostToolUse',
      {
        session_id: 'host-codex',
        cwd: projectDir,
        tool_name: 'exec_command',
        tool_input: { cmd: 'npm test' },
        tool_response: { exit_code: 1, stderr: `FAIL suite ${i}` },
      },
      { env }
    );
    assert.equal(codexOut.exitCode, 0);
  }
  const codexJson = JSON.parse(codexOut.stdout);
  assert.equal(codexJson.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(codexJson.hookSpecificOutput.additionalContext, /^\[Loop Warning\]/);
  assert.equal(codexJson.hookSpecificOutput.additionalContext.split('\n').length, 3);

  // 4. Pi Agent clean-room & adapter: tool_result with isError and error forwards to H03 and emits [Loop Warning]
  const pi = createCleanPiRuntime({ mode: 'static', cwd: projectDir, env, sessionId: 'host-pi-clean' });
  const piFile = path.join(projectDir, 'index.js');
  let piFinal = null;
  for (let i = 1; i <= 3; i += 1) {
    await pi.toolResult('edit', { path: piFile, oldText: `v${i - 1}`, newText: `v${i}` });
    piFinal = await pi.toolResult(
      'bash',
      { command: 'node --test' },
      i === 1
        ? { error: 'AssertionError: mismatch 1' }
        : { isError: true, result: `AssertionError: mismatch ${i}` }
    );
    if (i < 3) {
      assert.equal((piFinal.warnings || []).some((w) => w.startsWith('[Loop Warning]')), false);
    }
  }
  assert.ok(Array.isArray(piFinal.warnings));
  assert.equal(piFinal.warnings.filter((w) => w.startsWith('[Loop Warning]')).length, 1);
  assert.equal(piFinal.warnings[0].split('\n').length, 3);
  assert.match(piFinal.additionalContext, /^\[Loop Warning\]/);

  // Passing verification on Pi resets cleanly
  const piPass = await pi.toolResult('bash', { command: 'node --test' });
  assert.equal((piPass.warnings || []).some((w) => w.startsWith('[Loop Warning]')), false);
  const piAfterResetFail = await handlePiPayload(
    'tool_result',
    { sessionId: 'host-pi-clean', cwd: projectDir, toolName: 'bash', input: { command: 'node --test' }, isError: true, result: 'AssertionError: fresh' },
    { env }
  );
  assert.equal(piAfterResetFail.normalizedResult.decision, 'allow');
  assert.equal(piAfterResetFail.normalizedResult.warnings.filter((w) => w.startsWith('[Loop Warning]')).length, 0);
});

test('loop-breaker: win32 case-insensitive path matching preserves POSIX sensitivity and prototype-key guard', () => {
  const winOpts = { platform: 'win32' };
  const posixOpts = { platform: 'linux' };

  // 1. win32 path normalization collapses case and slash variants into one canonical key
  assert.equal(normalizePathKey('C:\\Repo\\src\\Calc.js', 'win32'), 'c:\\repo\\src\\calc.js');
  assert.equal(normalizePathKey('C:/REPO/src/CALC.js', 'win32'), 'c:\\repo\\src\\calc.js');
  const winA = extractEventFilePath({ cwd: 'C:\\Repo', toolInput: { filePath: 'src\\Calc.js' } }, 'win32');
  const winB = extractEventFilePath({ cwd: 'C:\\Repo', toolInput: { filePath: 'C:\\REPO\\SRC\\calc.js' } }, 'win32');
  const winC = extractEventFilePath({ cwd: 'c:\\repo', toolInput: { filePath: 'src/CALC.js' } }, 'win32');
  assert.equal(winA, 'c:\\repo\\src\\calc.js');
  assert.equal(winB, winA);
  assert.equal(winC, winA);
  assert.equal(
    buildLoopTargetKey({ toolName: 'Edit', cwd: 'C:\\Repo', toolInput: { filePath: 'src\\Calc.js' } }, 'win32'),
    buildLoopTargetKey({ toolName: 'Edit', cwd: 'c:\\repo', toolInput: { filePath: 'SRC/calc.js' } }, 'win32')
  );

  // 2. 3 win32 edit-failure cycles with varying path casing accumulate into one fileFailureCounts entry and trip thrash warning
  const winState = createDefaultState('win32-thrash');
  const winPaths = ['src\\Calc.js', 'C:\\REPO\\SRC\\calc.js', 'src/CALC.js'];
  const errs = ['ENOENT: missing', 'ETIMEDOUT: timeout', 'AssertionError: fail'];
  let thrashWarning = '';
  for (let i = 0; i < winPaths.length; i += 1) {
    const editWarn = evaluateStuckCircuitBreaker(
      { cwd: 'C:\\Repo', toolName: 'Edit', toolInput: { filePath: winPaths[i] } },
      winState,
      null,
      `sig-e-${i}`,
      winOpts
    );
    assert.equal(editWarn, '');
    const failWarn = evaluateStuckCircuitBreaker(
      { cwd: 'C:\\Repo', toolName: 'Bash', toolInput: { command: `node test-${i}.js` }, toolError: errs[i] },
      winState,
      null,
      `sig-f-${i}`,
      winOpts
    );
    if (i < 2) {
      assert.equal(failWarn, '');
    } else {
      thrashWarning = failWarn;
    }
  }
  assert.match(thrashWarning, /\[Loop Warning\] Same-file edit-failure thrash detected on "src\/calc\.js" \(3 edit-failure cycles/);
  assert.equal(winState.loopBreaker.activeEditFile, 'c:\\repo\\src\\calc.js');
  assert.deepEqual(winState.loopBreaker.fileFailureCounts, { 'c:\\repo\\src\\calc.js': 3 });

  // 3. Direct Edit failures across case variants on win32 match lastTargetKey identically (streak = 3)
  const winTargetState = createDefaultState('win32-target');
  let streakWarning = '';
  for (let i = 0; i < winPaths.length; i += 1) {
    const w = evaluateStuckCircuitBreaker(
      { cwd: 'C:\\Repo', toolName: 'Edit', toolInput: { filePath: winPaths[i] }, exitCode: 1 },
      winTargetState,
      null,
      `sig-t-${i}`,
      winOpts
    );
    if (i === 2) streakWarning = w;
  }
  assert.equal(winTargetState.loopBreaker.sameCategoryStreak, 3);
  assert.equal(winTargetState.loopBreaker.lastTargetKey, 'edit:c:\\repo\\src\\calc.js');
  assert.match(streakWarning, /\[Loop Warning\]/);

  // 4. POSIX path matching remains strictly case-sensitive
  assert.equal(normalizePathKey('/repo/src/Calc.js', 'linux'), '/repo/src/Calc.js');
  assert.equal(normalizePathKey('/repo/src/calc.js', 'linux'), '/repo/src/calc.js');
  const posixUpper = extractEventFilePath({ cwd: '/repo', toolInput: { filePath: 'src/Calc.js' } }, 'linux');
  const posixLower = extractEventFilePath({ cwd: '/repo', toolInput: { filePath: 'src/calc.js' } }, 'linux');
  assert.equal(posixUpper, '/repo/src/Calc.js');
  assert.equal(posixLower, '/repo/src/calc.js');
  assert.notEqual(posixUpper, posixLower);

  const posixState = createDefaultState('posix-case');
  for (const fp of ['src/Calc.js', 'src/calc.js', 'src/CALC.js']) {
    evaluateStuckCircuitBreaker({ cwd: '/repo', toolName: 'Edit', toolInput: { filePath: fp } }, posixState, null, 's', posixOpts);
    const w = evaluateStuckCircuitBreaker(
      { cwd: '/repo', toolName: 'Bash', toolInput: { command: `node ${fp}` }, toolError: `err-${fp}` },
      posixState,
      null,
      's2',
      posixOpts
    );
    assert.equal(w, '');
  }
  assert.equal(Object.keys(posixState.loopBreaker.fileFailureCounts).length, 3);

  // 5. Shared prototype-key guard rejects unsafe keys
  assert.equal(isUnsafeObjectKey('__proto__'), true);
  assert.equal(isUnsafeObjectKey('constructor'), true);
  assert.equal(isUnsafeObjectKey('prototype'), true);
  assert.equal(isUnsafeObjectKey(''), true);
  assert.equal(isUnsafeObjectKey('/repo/src/calc.js'), false);
  assert.equal(incrementFileFailureCount(posixState.loopBreaker, '__proto__', 'linux'), 0);
  assert.equal(incrementFileFailureCount(posixState.loopBreaker, 'constructor', 'win32'), 0);
});
