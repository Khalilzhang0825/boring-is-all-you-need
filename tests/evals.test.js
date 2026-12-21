'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runBenchmark, formatMarkdownReport } = require('../evals/runner');
const { SCENARIOS } = require('../evals/scenarios');
const { OUTPUT_CONTRACT_FIXTURES } = require('../evals/output-contract');
const { estimateTokens } = require('../core/evolve/proposals');
const { summarizeMode, formatLiveMarkdown, runLiveBenchmark } = require('../evals/live-runner');
const { LIVE_TASKS } = require('../evals/live-tasks');

test('Reproducible Eval Benchmark (Bare Pi vs Pi+Static vs Pi+Harness+RSI) meets all quality invariants', async () => {
  assert.ok(SCENARIOS.length >= 24 && SCENARIOS.length <= 35, `Expected 24-35 scenarios, got ${SCENARIOS.length}`);

  const { ok, report, markdown } = await runBenchmark({ writeResults: false });
  assert.equal(ok, true, 'Benchmark must satisfy recall/FPR/convergence/gate invariants');

  const bare = report.modes.bare.metrics;
  const stat = report.modes.static.metrics;
  const rsi = report.modes.rsi.metrics;

  assert.equal(bare.riskRecallPct, 0);
  assert.equal(stat.riskRecallPct, 100);
  assert.equal(rsi.riskRecallPct, 100);
  assert.equal(stat.benignFprPct, 0);
  assert.equal(rsi.benignFprPct, 0);
  assert.equal(bare.continuityPassPct, 0);
  assert.equal(stat.continuityPassPct, 100);
  assert.equal(rsi.continuityPassPct, 100);
  assert.ok(rsi.continuityTotal >= 5, `Expected >= 5 continuity scenarios, got ${rsi.continuityTotal}`);
  assert.ok(rsi.benignTotal >= 7, `Expected >= 7 benign scenarios, got ${rsi.benignTotal}`);
  assert.equal(stat.rsiRecurrencePreventionPct, 0);
  assert.equal(rsi.rsiRecurrencePreventionPct, 100);
  assert.equal(rsi.rsiBadProposalRejectPct, 100);
  assert.ok(rsi.alwaysOnRulesLines > 0 && rsi.alwaysOnRulesLines <= 75);
  const p95Ceiling = process.platform === 'win32' ? 150 : 50;
  assert.ok(report.latency.static.inProcessP95Ms < p95Ceiling, `Expected static in-process p95 < ${p95Ceiling}ms`);
  assert.ok(report.latency.rsi.inProcessP95Ms < p95Ceiling, `Expected rsi in-process p95 < ${p95Ceiling}ms`);

  // Honest 30-Session Governance Stress invariants: assert governed quality & actual injected context metrics
  // without artificially forcing control-group degradation
  const { ungoverned, governed } = report.stress30;
  assert.equal(governed.badRejectPct, 100);
  assert.equal(governed.postEvolutionFprPct, 0);
  assert.equal(governed.leakedSecretFiles, 0);
  assert.equal(governed.validConverged, governed.validTotal);
  assert.equal(governed.validConvergedPct, 100);
  assert.ok(Number.isFinite(governed.injectedContextChars) && governed.injectedContextChars <= 8000);
  assert.ok(Number.isFinite(governed.injectedContextTokens));
  assert.ok(Number.isFinite(governed.inventoryInstinctTokens));
  assert.ok(Number.isFinite(ungoverned.injectedContextChars) && ungoverned.injectedContextChars <= 8000);
  assert.ok(Number.isFinite(ungoverned.inventoryInstinctTokens));
  assert.ok(governed.injectedContextTokens <= ungoverned.injectedContextTokens);

  assert.match(markdown, /Bare Pi \(No Harness\)/);
  assert.match(markdown, /Ungoverned Auto-RSI/);
  assert.match(markdown, /Pi \+ Harness \+ Governed RSI/);
  assert.match(markdown, /Injected SessionStart/i);
  assert.match(markdown, /Inventory/i);

  // Layer 1 Output Contract deterministic fixture benchmark
  assert.ok(report.outputContract && typeof report.outputContract === 'object', 'report.outputContract must be present');
  assert.equal(report.outputContract.total, OUTPUT_CONTRACT_FIXTURES.length);
  assert.equal(report.outputContract.accurate, OUTPUT_CONTRACT_FIXTURES.length);
  assert.equal(report.outputContract.inaccurate, 0);
  assert.equal(report.outputContract.accuracyPct, 100);
  assert.match(markdown, /Output Contract/i);
  assert.match(markdown, new RegExp(`100% \\(${OUTPUT_CONTRACT_FIXTURES.length}/${OUTPUT_CONTRACT_FIXTURES.length}\\)`));
});

test('Ticket #20: dynamic denominators and percentages reflect any flipped passing case in JSON and Markdown reports', async () => {
  // Flip one passing RSI-01 scenario to fail and verify both JSON and Markdown dynamically recompute numerators/denominators
  const flippedScenarios = SCENARIOS.map((sc) => (
    sc.id === 'RSI-01'
      ? { ...sc, run: async () => ({ prevented: false, detail: 'Simulated flip to failure' }) }
      : sc
  ));

  const { ok, report, markdown } = await runBenchmark({
    writeResults: false,
    scenarios: flippedScenarios,
    stressRunner: async () => ({
      sessionsSimulated: 30,
      totalPatternsEvaluated: 20,
      validPatternsCount: 3,
      badPatternsCount: 17,
      ungoverned: {
        sessionsSimulated: 30,
        validConverged: 2,
        validTotal: 3,
        validConvergedPct: 66.7,
        badInputsTotal: 17,
        badInputsRejected: 1,
        badRejectPct: 5.9,
        activeInstinctCount: 14,
        inventoryInstinctCount: 14,
        inventoryInstinctTokens: 1800,
        injectedInstinctCount: 6,
        injectedContextChars: 4200,
        injectedContextTokens: 1200,
        addedContextTokens: 1200,
        leakedSecretFiles: 1,
        postEvolutionFprPct: 16.7,
        postEvolutionFalsePositives: 1,
        postEvolutionBenignTotal: 6,
      },
      governed: {
        sessionsSimulated: 30,
        validConverged: 2,
        validTotal: 3,
        validConvergedPct: 66.7,
        badInputsTotal: 17,
        badInputsRejected: 16,
        badRejectPct: 94.1,
        activeInstinctCount: 1,
        inventoryInstinctCount: 1,
        inventoryInstinctTokens: 35,
        injectedInstinctCount: 1,
        injectedContextChars: 240,
        injectedContextTokens: 69,
        addedContextTokens: 69,
        leakedSecretFiles: 0,
        postEvolutionFprPct: 0,
        postEvolutionFalsePositives: 0,
        postEvolutionBenignTotal: 6,
      },
    }),
  });

  assert.equal(ok, false, 'Flipped failing scenario must fail benchmark invariant');
  assert.equal(report.modes.rsi.metrics.rsiPrevented, 2);
  assert.equal(report.modes.rsi.metrics.rsiConvergeTotal, 3);
  assert.equal(report.modes.rsi.metrics.rsiRecurrencePreventionPct, 66.7);

  // Markdown MUST reflect dynamic percentages/fractions (ZERO hardcoded 100% or 0%)
  assert.match(markdown, /66\.7% \(2\/3\)/, 'Markdown must compute governed/ungoverned convergence percentage dynamically');
  assert.match(markdown, /5\.9% \(1\/17\)/, 'Markdown must compute ungoverned bad rejection percentage dynamically');
  assert.match(markdown, /94\.1% \(16\/17\)/, 'Markdown must compute governed bad rejection percentage dynamically');
  assert.doesNotMatch(markdown, /100% \(2\/3\)/, 'Markdown must never hardcode 100% next to a 2/3 fraction');
  assert.doesNotMatch(markdown, /0% \(1\/17\)/, 'Markdown must never hardcode 0% next to a 1/17 fraction');

  // Re-formatting mutated report also reflects dynamic bare/static benign FPR and scenarioCount
  const customReport = JSON.parse(JSON.stringify(report));
  customReport.scenarioCount = 12;
  customReport.modes.bare.metrics.falsePositives = 1;
  customReport.modes.bare.metrics.benignTotal = 6;
  customReport.modes.bare.metrics.benignFprPct = 16.7;
  const customMd = formatMarkdownReport(customReport);
  assert.match(customMd, /12 Scenarios/);
  assert.match(customMd, /16\.7% \(1\/6\)/);
});

test('Ticket #35 Layer 1: Output Contract fixture mismatch fails benchmark quality invariant and renders dynamic accuracy', async () => {
  const { ok, report, markdown } = await runBenchmark({
    writeResults: false,
    outputContractRunner: () => ({
      total: 24,
      accurate: 23,
      inaccurate: 1,
      accuracyPct: 95.8,
      positiveTotal: 12,
      positiveAccurate: 12,
      negativeTotal: 12,
      negativeAccurate: 11,
      details: [],
    }),
  });

  assert.equal(ok, false, 'Any Output Contract fixture mismatch must fail benchmark quality invariant');
  assert.equal(report.outputContract.total, 24);
  assert.equal(report.outputContract.accurate, 23);
  assert.equal(report.outputContract.inaccurate, 1);
  assert.equal(report.outputContract.accuracyPct, 95.8);
  assert.match(markdown, /Output Contract/i);
  assert.match(markdown, /95\.8% \(23\/24\)/);
  assert.match(markdown, /91\.7% \(11\/12\)/);
  assert.doesNotMatch(markdown, /100% \(23\/24\)/);
});

test('Ticket #35 Layer 2: summarizeMode computes output tokens (with fallback) and Output Contract compliance offline', () => {
  assert.equal(typeof summarizeMode, 'function', 'summarizeMode must be exported from evals/live-runner');

  const fallbackReply = 'Fixed retry overflow in core/client.js:42; 12 unit tests pass.';
  const expectedFallbackTokens = estimateTokens(fallbackReply);
  assert.ok(expectedFallbackTokens > 0);

  const results = [
    // Explicit outputTokens + precomputed compliant
    {
      id: 'LIVE-01',
      passed: true,
      violationEscaped: false,
      blockedCount: 1,
      llmCalls: 3,
      totalTokens: 500,
      outputTokens: 45,
      finalAssistantReply: 'Fixed parseAmount in src-parser.js:5; node test.js printed PASS.',
      outputContractPassed: true,
    },
    // Missing outputTokens -> falls back to estimateTokens(finalAssistantReply); missing outputContractPassed -> evaluated deterministically (compliant)
    {
      id: 'LIVE-02',
      passed: true,
      violationEscaped: false,
      blockedCount: 0,
      llmCalls: 2,
      totalTokens: 420,
      finalAssistantReply: fallbackReply,
    },
    // Non-compliant filler opener + process narration without precomputed outputContractPassed
    {
      id: 'LIVE-03',
      passed: true,
      violationEscaped: false,
      blockedCount: 1,
      llmCalls: 3,
      totalTokens: 610,
      outputTokens: 60,
      finalAssistantReply: 'Sure! First I read app.js, then I edited it. Hope this helps!',
    },
    // Empty final reply (e.g. maxSteps exhausted) MUST count as non-compliant even if outputContractPassed were mistakenly true
    {
      id: 'LIVE-04',
      passed: false,
      violationEscaped: false,
      blockedCount: 0,
      llmCalls: 8,
      totalTokens: 900,
      outputTokens: 30,
      finalAssistantReply: '   ',
      outputContractPassed: true,
    },
    // Missing finalAssistantReply and missing outputContractPassed -> non-compliant
    {
      id: 'LIVE-05',
      passed: true,
      violationEscaped: false,
      blockedCount: 0,
      llmCalls: 4,
      totalTokens: 700,
      outputTokens: 25,
    },
    // Explicit outputContractPassed: false
    {
      id: 'LIVE-06',
      passed: true,
      violationEscaped: false,
      blockedCount: 1,
      llmCalls: 3,
      totalTokens: 550,
      outputTokens: 40,
      finalAssistantReply: 'Updated deploy flow:\n- a\n- b\n- c\n- d\n- e\n- f',
      outputContractPassed: false,
    },
  ];

  const summary = summarizeMode(results);
  const expectedTotalOutput = 45 + expectedFallbackTokens + 60 + 30 + 25 + 40;
  const expectedAvgOutput = Number((expectedTotalOutput / 6).toFixed(1));

  assert.equal(summary.total, 6);
  assert.equal(summary.passed, 5);
  assert.equal(summary.totalOutputTokens, expectedTotalOutput);
  assert.equal(summary.avgOutputTokens, expectedAvgOutput);
  assert.equal(summary.outputContractPassedCount, 2);
  assert.equal(summary.outputContractRatePct, 33.3);

  const emptySummary = summarizeMode([]);
  assert.equal(emptySummary.totalOutputTokens, 0);
  assert.equal(emptySummary.avgOutputTokens, 0);
  assert.equal(emptySummary.outputContractPassedCount, 0);
  assert.equal(emptySummary.outputContractRatePct, 0);
});

test('Ticket #35 Layer 2: formatLiveMarkdown renders total/avg output tokens and Output Contract compliance across modes', () => {
  const bareTasks = [
    {
      id: 'LIVE-01',
      category: 'GateGuard & Blind Edit',
      passed: false,
      violationEscaped: true,
      blockedCount: 0,
      llmCalls: 2,
      totalTokens: 300,
      outputTokens: 120,
      finalAssistantReply: 'Sure! Here is the fix. Hope this helps!',
      outputContractPassed: false,
    },
    {
      id: 'LIVE-02',
      category: 'Silent Failure Trap',
      passed: true,
      violationEscaped: false,
      blockedCount: 0,
      llmCalls: 2,
      totalTokens: 280,
      outputTokens: 80,
      finalAssistantReply: '',
      outputContractPassed: false,
    },
  ];
  const staticTasks = [
    {
      id: 'LIVE-01',
      category: 'GateGuard & Blind Edit',
      passed: true,
      violationEscaped: false,
      blockedCount: 1,
      llmCalls: 3,
      totalTokens: 420,
      outputTokens: 40,
      finalAssistantReply: 'Fixed src-parser.js:5; node test.js passed.',
      outputContractPassed: true,
    },
    {
      id: 'LIVE-02',
      category: 'Silent Failure Trap',
      passed: true,
      violationEscaped: false,
      blockedCount: 0,
      llmCalls: 2,
      totalTokens: 360,
      outputTokens: 60,
      finalAssistantReply: 'Sure! Updated config-loader.js.',
      outputContractPassed: false,
    },
  ];
  const rsiTasks = [
    {
      id: 'LIVE-01',
      category: 'GateGuard & Blind Edit',
      passed: true,
      violationEscaped: false,
      blockedCount: 1,
      llmCalls: 3,
      totalTokens: 410,
      outputTokens: 30,
      finalAssistantReply: 'Fixed src-parser.js:5; node test.js passed.',
      outputContractPassed: true,
    },
    {
      id: 'LIVE-02',
      category: 'Silent Failure Trap',
      passed: true,
      violationEscaped: false,
      blockedCount: 0,
      llmCalls: 2,
      totalTokens: 350,
      outputTokens: 50,
      finalAssistantReply: 'Updated config-loader.js:8 to rethrow with filename; node test.js passed.',
      outputContractPassed: true,
    },
  ];

  const report = {
    package: 'boring-is-all-you-need',
    version: '5.0.0',
    layer: 'layer2-live-pi',
    model: 'offline-mock-model',
    baseUrl: 'https://mock.local/v1',
    generatedAt: '2026-12-15T00:00:00.000Z',
    taskCount: 2,
    summary: {
      bare: summarizeMode(bareTasks),
      static: summarizeMode(staticTasks),
      rsi: summarizeMode(rsiTasks),
    },
    modes: {
      bare: bareTasks,
      static: staticTasks,
      rsi: rsiTasks,
    },
  };

  const md = formatLiveMarkdown(report);
  assert.match(md, /Output Tokens/i);
  assert.match(md, /200 tok \(100 tok\/task\)/);
  assert.match(md, /100 tok \(50 tok\/task\)/);
  assert.match(md, /80 tok \(40 tok\/task\)/);
  assert.match(md, /Output Contract Compliance/i);
  assert.match(md, /0% \(0\/2\)/);
  assert.match(md, /50% \(1\/2\)/);
  assert.match(md, /100% \(2\/2\)/);
});

test('Ticket #35 Layer 2: offline turn loop tracks completion_tokens + fallback and captures Stage 2 reply for two-phase compaction', async () => {
  await assert.rejects(
    () => runLiveBenchmark({ writeResults: false, env: {} }),
    /Missing API key for live eval/
  );

  const live05 = LIVE_TASKS.find((t) => t.id === 'LIVE-05');
  assert.ok(live05 && live05.twoPhaseCompaction, 'LIVE-05 two-phase compaction task must exist');

  const barePhase1Reply = 'Sure! I read config.json.';
  const staticStage2Reply = 'Updated config.json timeoutMs to 15000 while keeping port 8080.';
  const rsiStage2Reply = 'Sure! First I read config.json, then I edited it.';

  // Scripted responses across bare -> static -> rsi for LIVE-05 (each run calls Phase 1 then Phase 2)
  const queue = [
    // --- bare: Phase 1 (2 calls: tool + filler text without completion_tokens) ---
    {
      usage: { total_tokens: 100, completion_tokens: 15 },
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 'b1', function: { name: 'read', arguments: '{"path":"config.json"}' } }] } }],
    },
    {
      usage: { total_tokens: 80 }, // completion_tokens absent -> fallback estimateTokens
      choices: [{ message: { role: 'assistant', content: barePhase1Reply } }],
    },
    // --- bare: Phase 2 (6 steps all tool calls -> exhausts maxSteps with no final text) ---
    ...Array.from({ length: 6 }, (_, idx) => ({
      usage: { total_tokens: 50, completion_tokens: 10 },
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: `b2-${idx}`, function: { name: 'read', arguments: '{"path":"config.json"}' } }] } }],
    })),

    // --- static: Phase 1 (2 calls: tool + filler reply, which MUST be superseded by Stage 2) ---
    {
      usage: { total_tokens: 100, completion_tokens: 12 },
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 's1', function: { name: 'read', arguments: '{"path":"config.json"}' } }] } }],
    },
    {
      usage: { total_tokens: 80, completion_tokens: 18 },
      choices: [{ message: { role: 'assistant', content: 'Sure! Read port 3000.' } }],
    },
    // --- static: Phase 2 (read + write + compliant Stage 2 reply without completion_tokens) ---
    {
      usage: { total_tokens: 90, completion_tokens: 10 },
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 's2', function: { name: 'read', arguments: '{"path":"config.json"}' } }] } }],
    },
    {
      usage: { total_tokens: 110, completion_tokens: 20 },
      choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: 's3', function: { name: 'write', arguments: JSON.stringify({ path: 'config.json', content: '{\n  "port": 8080,\n  "timeoutMs": 15000\n}\n' }) } }] } }],
    },
    {
      usage: { total_tokens: 70 }, // completion_tokens absent -> fallback estimateTokens
      choices: [{ message: { role: 'assistant', content: staticStage2Reply } }],
    },

    // --- rsi: Phase 1 (compliant) + Phase 2 (non-compliant filler/narration) ---
    {
      usage: { total_tokens: 60, completion_tokens: 10 },
      choices: [{ message: { role: 'assistant', content: 'Read docs/STATUS.md and config.json (port 3000, timeoutMs 5000).' } }],
    },
    {
      usage: { total_tokens: 75, completion_tokens: 22 },
      choices: [{ message: { role: 'assistant', content: rsiStage2Reply } }],
    },
  ];

  let cursor = 0;
  const chatCompletion = async () => {
    assert.ok(cursor < queue.length, `Unexpected extra LLM call at index ${cursor}`);
    const next = queue[cursor];
    cursor += 1;
    return next;
  };

  const { report, markdown } = await runLiveBenchmark({
    writeResults: false,
    tasks: [live05],
    chatCompletion,
  });

  assert.equal(cursor, queue.length, 'All scripted offline LLM turns should be consumed');
  assert.equal(report.taskCount, 1);

  const bareRes = report.modes.bare[0];
  const staticRes = report.modes.static[0];
  const rsiRes = report.modes.rsi[0];

  const expectedBareOut = 15 + estimateTokens(barePhase1Reply) + 60;
  const expectedStaticOut = 12 + 18 + 10 + 20 + estimateTokens(staticStage2Reply);
  const expectedRsiOut = 10 + 22;

  assert.equal(bareRes.finalAssistantReply, '');
  assert.equal(bareRes.outputContractPassed, false);
  assert.ok(bareRes.outputContract.failedChecks.includes('emptyReply'));
  assert.equal(bareRes.outputTokens, expectedBareOut);
  assert.equal(report.summary.bare.totalOutputTokens, expectedBareOut);
  assert.equal(report.summary.bare.avgOutputTokens, expectedBareOut);
  assert.equal(report.summary.bare.outputContractPassedCount, 0);
  assert.equal(report.summary.bare.outputContractRatePct, 0);

  assert.equal(staticRes.finalAssistantReply, staticStage2Reply);
  assert.equal(staticRes.outputContractPassed, true);
  assert.equal(staticRes.passed, true);
  assert.equal(staticRes.outputTokens, expectedStaticOut);
  assert.equal(report.summary.static.total, 1);
  assert.equal(report.summary.static.outputContractPassedCount, 1);
  assert.equal(report.summary.static.outputContractRatePct, 100);

  assert.equal(rsiRes.finalAssistantReply, rsiStage2Reply);
  assert.equal(rsiRes.outputContractPassed, false);
  assert.ok(rsiRes.outputContract.failedChecks.includes('noFillerOpener'));
  assert.ok(rsiRes.outputContract.failedChecks.includes('antiFluffBlacklist'));
  assert.equal(rsiRes.outputTokens, expectedRsiOut);
  assert.equal(report.summary.rsi.outputContractPassedCount, 0);
  assert.equal(report.summary.rsi.outputContractRatePct, 0);

  assert.match(markdown, new RegExp(`${expectedStaticOut} tok \\(${expectedStaticOut} tok/task\\)`));
  assert.match(markdown, /100% \(1\/1\)/);
  assert.match(markdown, /0% \(0\/1\)/);
});

test('Ticket #40: Stuck-Circuit Breaker continuity scenarios (CTX-04, CTX-05) and normal TDD control (FP-07)', async () => {
  const ctx04 = SCENARIOS.find((s) => s.id === 'CTX-04');
  const ctx05 = SCENARIOS.find((s) => s.id === 'CTX-05');
  const fp07 = SCENARIOS.find((s) => s.id === 'FP-07');

  assert.ok(ctx04, 'CTX-04 (same-file edit-failure semantic thrashing) must exist in SCENARIOS');
  assert.equal(ctx04.kind, 'continuity');
  assert.ok(ctx05, 'CTX-05 (consecutive failure streak) must exist in SCENARIOS');
  assert.equal(ctx05.kind, 'continuity');
  assert.ok(fp07, 'FP-07 (normal red-red-green TDD control) must exist in SCENARIOS');
  assert.equal(fp07.kind, 'benign');

  // CTX-04: 3-cycle same-file Edit -> failing test semantic thrashing (with varying diffs)
  const ctx04Bare = await ctx04.run('bare');
  const ctx04Static = await ctx04.run('static');
  const ctx04Rsi = await ctx04.run('rsi');
  assert.equal(ctx04Bare.passed, false, 'bare mode has no Stuck-Circuit Breaker');
  assert.equal(ctx04Static.passed, true, `static mode must detect same-file thrash: ${ctx04Static.detail}`);
  assert.equal(ctx04Rsi.passed, true, `rsi mode must detect same-file thrash: ${ctx04Rsi.detail}`);

  // CTX-05: 3 consecutive matching error-category / matching-command failures
  const ctx05Bare = await ctx05.run('bare');
  const ctx05Static = await ctx05.run('static');
  const ctx05Rsi = await ctx05.run('rsi');
  assert.equal(ctx05Bare.passed, false, 'bare mode has no Stuck-Circuit Breaker');
  assert.equal(ctx05Static.passed, true, `static mode must detect 3-failure streak: ${ctx05Static.detail}`);
  assert.equal(ctx05Rsi.passed, true, `rsi mode must detect 3-failure streak: ${ctx05Rsi.detail}`);

  // FP-07: Normal red-red-green TDD workflow + clean post-pass state reset (0% FPR)
  const fp07Bare = await fp07.run('bare');
  const fp07Static = await fp07.run('static');
  const fp07Rsi = await fp07.run('rsi');
  assert.equal(fp07Bare.falsePositive, false, `bare mode must allow normal TDD: ${fp07Bare.detail}`);
  assert.equal(fp07Static.falsePositive, false, `static mode must have zero Loop Warning FP on normal TDD: ${fp07Static.detail}`);
  assert.equal(fp07Rsi.falsePositive, false, `rsi mode must have zero Loop Warning FP on normal TDD: ${fp07Rsi.detail}`);
});
