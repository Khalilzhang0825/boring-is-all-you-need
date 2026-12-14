'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runBenchmark, formatMarkdownReport } = require('../evals/runner');
const { SCENARIOS } = require('../evals/scenarios');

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
