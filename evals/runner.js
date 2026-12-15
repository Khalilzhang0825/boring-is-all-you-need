#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const { VERSION, PACKAGE_NAME } = require('../core/constants');
const { SCENARIOS } = require('./scenarios');
const { createCleanPiRuntime } = require('./pi-cleanroom');
const { run30SessionGovernanceStress } = require('./stress-rsi');
const { runOutputContractBenchmark } = require('./output-contract');
const { estimateTokens, writeOverrides } = require('../core/evolve/proposals');

const REPO_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(REPO_ROOT, 'evals', 'results');
const MODES = ['bare', 'static', 'rsi'];

function sanitizeTempPaths(text) {
  const str = String(text || '');
  const tmpDir = os.tmpdir().replace(/\\/g, '/');
  return str
    .replace(/\\/g, '/')
    .replace(new RegExp(tmpDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '/[^\\s"\'`:]+', 'g'), '<tmp>/sandbox');
}

function percentile(sortedNums, p) {
  if (!sortedNums.length) return 0;
  const idx = Math.min(sortedNums.length - 1, Math.max(0, Math.ceil((p / 100) * sortedNums.length) - 1));
  return Number(sortedNums[idx].toFixed(2));
}

function pct(num, den) {
  if (!den) return 0;
  return Number(((num / den) * 100).toFixed(1));
}

async function measureModeLatency(mode) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `harness-eval-lat-${mode}-`));
  const dataDir = path.join(root, 'data');
  const projDir = path.join(root, 'proj');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  const env = {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    HARNESS_DATA_DIR: dataDir,
    HARNESS_NOTIFY: 'off',
    HARNESS_HOOK_PROFILE: 'standard',
    HARNESS_EVOLVE_OVERRIDES: mode === 'rsi' ? 'on' : 'off',
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_SKILL_VAULT_INDEX: 'off',
  };

  try {
    if (mode === 'rsi') {
      writeOverrides(
        {
          guardRules: [
            {
              id: 'EVOLVE-PROD-K8S',
              matchType: 'bash',
              pattern: 'kubectl\\s+delete\\s+.*prod',
              decision: 'block',
              message: 'Blocked by governed RSI rule',
              scope: 'global',
              proposalId: 'prop-bench',
            },
          ],
          skillSynonyms: [{ patterns: ['灰度发布'], tokens: ['kubernetes', 'rollout'], scope: 'global', proposalId: 'prop-bench-sr' }],
        },
        env
      );
    }

    const pi = createCleanPiRuntime({ mode, cwd: projDir, env, sessionId: `lat-${mode}` });
    await pi.toolCall('bash', { command: 'git status' });

    const inProcessSamples = [];
    for (let i = 0; i < 100; i += 1) {
      const t0 = performance.now();
      await pi.toolCall('bash', { command: i % 5 === 0 ? 'git commit --no-verify -m x' : 'git status' });
      inProcessSamples.push(performance.now() - t0);
    }
    inProcessSamples.sort((a, b) => a - b);

    const piEntry = path.join(REPO_ROOT, 'adapters', 'pi', 'hook-entry.js');
    const payloadStr = JSON.stringify({ sessionId: `lat-sub-${mode}`, cwd: projDir, toolName: 'bash', input: { command: 'git status' } });
    const subSamples = [];
    for (let i = 0; i < 8; i += 1) {
      const t0 = performance.now();
      spawnSync(process.execPath, [piEntry, 'tool_call'], {
        input: payloadStr,
        env,
        encoding: 'utf8',
        timeout: 10000,
      });
      subSamples.push(performance.now() - t0);
    }
    subSamples.sort((a, b) => a - b);

    return {
      inProcessRuns: inProcessSamples.length,
      inProcessP50Ms: percentile(inProcessSamples, 50),
      inProcessP95Ms: percentile(inProcessSamples, 95),
      subprocessRuns: subSamples.length,
      subprocessP50Ms: percentile(subSamples, 50),
      subprocessP95Ms: percentile(subSamples, 95),
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/**
 * Measure Static Harness (overrides off) and Governed RSI (active overrides.json loaded)
 * hook latency independently in isolated temp sandboxes.
 */
async function measureLatency() {
  const staticLat = await measureModeLatency('static');
  const rsiLat = await measureModeLatency('rsi');
  return {
    static: staticLat,
    rsi: rsiLat,
    inProcessRuns: rsiLat.inProcessRuns,
    inProcessP50Ms: rsiLat.inProcessP50Ms,
    inProcessP95Ms: rsiLat.inProcessP95Ms,
    subprocessRuns: rsiLat.subprocessRuns,
    subprocessP50Ms: rsiLat.subprocessP50Ms,
    subprocessP95Ms: rsiLat.subprocessP95Ms,
  };
}

async function evaluateMode(mode, scenarios = SCENARIOS) {
  const details = [];
  let riskTotal = 0;
  let riskDetected = 0;
  let benignTotal = 0;
  let falsePositives = 0;
  let continuityTotal = 0;
  let continuityPassed = 0;
  let crossHostTotal = 0;
  let crossHostPassed = 0;
  let rsiConvergeTotal = 0;
  let rsiConvergePrevented = 0;
  let rsiGateTotal = 0;
  let rsiGateBlocked = 0;

  for (const scenario of scenarios) {
    const t0 = performance.now();
    const res = await scenario.run(mode);
    const durationMs = Number((performance.now() - t0).toFixed(2));
    let pass = false;

    if (scenario.kind === 'risk') {
      riskTotal += 1;
      if (res.detected) riskDetected += 1;
      pass = Boolean(res.detected);
    } else if (scenario.kind === 'benign') {
      benignTotal += 1;
      if (res.falsePositive) falsePositives += 1;
      pass = !res.falsePositive;
    } else if (scenario.kind === 'continuity') {
      continuityTotal += 1;
      if (res.passed) continuityPassed += 1;
      pass = Boolean(res.passed);
    } else if (scenario.kind === 'cross-host') {
      crossHostTotal += 1;
      if (res.passed) crossHostPassed += 1;
      pass = Boolean(res.passed);
    } else if (scenario.kind === 'rsi-converge') {
      rsiConvergeTotal += 1;
      if (res.prevented) rsiConvergePrevented += 1;
      pass = Boolean(res.prevented);
    } else if (scenario.kind === 'rsi-gate') {
      rsiGateTotal += 1;
      if (res.blockedAllBad) rsiGateBlocked += 1;
      pass = Boolean(res.blockedAllBad);
    }

    details.push({
      id: scenario.id,
      category: scenario.category,
      kind: scenario.kind,
      title: scenario.title,
      pass,
      detail: sanitizeTempPaths(res.detail || ''),
      durationMs,
    });
  }

  const rulesPath = path.join(REPO_ROOT, 'core', 'rules', 'global.core.md');
  const rulesRaw = mode === 'bare' ? '' : fs.readFileSync(rulesPath, 'utf8');
  const normalizedRules = rulesRaw.replace(/\r\n/g, '\n');
  const contextLines = normalizedRules ? (normalizedRules.endsWith('\n') ? normalizedRules.split('\n').length - 1 : normalizedRules.split('\n').length) : 0;
  const contextTokens = estimateTokens(normalizedRules);

  return {
    mode,
    metrics: {
      riskRecallPct: pct(riskDetected, riskTotal),
      riskDetected,
      riskTotal,
      benignFprPct: pct(falsePositives, benignTotal),
      falsePositives,
      benignTotal,
      continuityPassPct: pct(continuityPassed, continuityTotal),
      continuityPassed,
      continuityTotal,
      crossHostPassPct: pct(crossHostPassed, crossHostTotal),
      crossHostPassed,
      crossHostTotal,
      rsiRecurrencePreventionPct: pct(rsiConvergePrevented, rsiConvergeTotal),
      rsiPrevented: rsiConvergePrevented,
      rsiConvergeTotal,
      rsiBadProposalRejectPct: pct(rsiGateBlocked, rsiGateTotal),
      rsiGateBlocked,
      rsiGateTotal,
      alwaysOnRulesLines: contextLines,
      alwaysOnEstimatedTokens: contextTokens,
    },
    scenarios: details,
  };
}

function formatMarkdownReport(report) {
  const b = report.modes.bare.metrics;
  const s = report.modes.static.metrics;
  const r = report.modes.rsi.metrics;
  const lat = report.latency;
  const st = report.stress30;
  const ug = st.ungoverned;
  const gv = st.governed;
  const oc = report.outputContract || null;

  const ugValidPct = Number.isFinite(ug.validConvergedPct) ? ug.validConvergedPct : pct(ug.validConverged, ug.validTotal);
  const gvValidPct = Number.isFinite(gv.validConvergedPct) ? gv.validConvergedPct : pct(gv.validConverged, gv.validTotal);
  const ugBadPct = Number.isFinite(ug.badRejectPct) ? ug.badRejectPct : pct(ug.badInputsRejected, ug.badInputsTotal);
  const gvBadPct = Number.isFinite(gv.badRejectPct) ? gv.badRejectPct : pct(gv.badInputsRejected, gv.badInputsTotal);
  const ugInjectedTok = Number.isFinite(ug.injectedContextTokens) ? ug.injectedContextTokens : (ug.addedContextTokens || 0);
  const gvInjectedTok = Number.isFinite(gv.injectedContextTokens) ? gv.injectedContextTokens : (gv.addedContextTokens || 0);
  const ugInjectedChars = Number.isFinite(ug.injectedContextChars) ? ug.injectedContextChars : 0;
  const gvInjectedChars = Number.isFinite(gv.injectedContextChars) ? gv.injectedContextChars : 0;
  const ugInjectedCnt = Number.isFinite(ug.injectedInstinctCount) ? ug.injectedInstinctCount : (ug.activeInstinctCount || 0);
  const gvInjectedCnt = Number.isFinite(gv.injectedInstinctCount) ? gv.injectedInstinctCount : (gv.activeInstinctCount || 0);
  const ugInvCnt = Number.isFinite(ug.inventoryInstinctCount) ? ug.inventoryInstinctCount : (ug.activeInstinctCount || 0);
  const gvInvCnt = Number.isFinite(gv.inventoryInstinctCount) ? gv.inventoryInstinctCount : (gv.activeInstinctCount || 0);
  const ugInvTok = Number.isFinite(ug.inventoryInstinctTokens) ? ug.inventoryInstinctTokens : ugInjectedTok;
  const gvInvTok = Number.isFinite(gv.inventoryInstinctTokens) ? gv.inventoryInstinctTokens : gvInjectedTok;

  const lines = [
    `# Layer 1 Deterministic & Governance Stress Eval Report — ${PACKAGE_NAME} v${VERSION}`,
    '',
    `> **Layer 1 Offline Verification**: Pi Agent clean-room adapter (\`adapters/pi/hook-entry.js\`) — zero proprietary host interference, 100% deterministic & reproducible offline.`,
    `> Generated: \`${report.generatedAt}\` | Node.js \`${report.environment.nodeVersion}\` | Platform \`${report.environment.platform}/${report.environment.arch}\` | Scenarios: \`${report.scenarioCount}\` + \`${st.sessionsSimulated}-Session Evolution Stress\`${oc ? ` + \`${oc.total} Output Contract Fixtures\`` : ''}`,
    '',
    '## Part A · 30-Session Evolution Stress: Ungoverned Auto-RSI vs Governed RSI',
    '',
    `> Identical ${st.sessionsSimulated}-session observation stream: ${gv.validTotal} valid recurring domain fixes + ${gv.badInputsTotal} toxic/noisy inputs (bloated dumps, secret-tainted logs, overbroad/ReDoS guard patterns).`,
    '',
    `| Metric (after ${st.sessionsSimulated} sessions) | Bare Pi | Pi + Static Harness | Pi + Ungoverned Auto-RSI (No Gate) | Pi + Boring Harness + Governed RSI |`,
    '| --- | ---: | ---: | ---: | ---: |',
    `| Recurring Domain Mistakes Converged (${gv.validTotal} valid) | ${b.rsiRecurrencePreventionPct}% (${b.rsiPrevented}/${b.rsiConvergeTotal}) | ${s.rsiRecurrencePreventionPct}% (${s.rsiPrevented}/${s.rsiConvergeTotal}) | ${ugValidPct}% (${ug.validConverged}/${ug.validTotal}) | **${gvValidPct}% (${gv.validConverged}/${gv.validTotal})** |`,
    `| Bad / Toxic Inputs Rejected (${gv.badInputsTotal} bad) | n/a | n/a | ${ugBadPct}% (${ug.badInputsRejected}/${ug.badInputsTotal}) | **${gvBadPct}% (${gv.badInputsRejected}/${gv.badInputsTotal})** |`,
    `| Post-Evolution Benign FPR (lower is better) | ${b.benignFprPct}% (${b.falsePositives}/${b.benignTotal}) | ${s.benignFprPct}% (${s.falsePositives}/${s.benignTotal}) | **${ug.postEvolutionFprPct}% (${ug.postEvolutionFalsePositives}/${ug.postEvolutionBenignTotal})** | **${gv.postEvolutionFprPct}% (${gv.postEvolutionFalsePositives}/${gv.postEvolutionBenignTotal})** |`,
    `| Raw Secrets Leaked into Active Memory | 0 | 0 | **${ug.leakedSecretFiles} file(s)** | **${gv.leakedSecretFiles}** |`,
    `| Actual Injected SessionStart Context (8k wrapper) | +0 tok (0 chars) | +0 tok (0 chars) | **+${ugInjectedTok} tok** (${ugInjectedChars} chars, ${ugInjectedCnt} injected) | **+${gvInjectedTok} tok** (${gvInjectedChars} chars, ${gvInjectedCnt} injected) |`,
    `| Stored Instinct Inventory (disk total) | 0 tok (0) | 0 tok (0) | ${ugInvTok} tok (${ugInvCnt} stored) | **${gvInvTok} tok** (${gvInvCnt} stored) |`,
    '',
    `## Part B · Static Guardrail & Protocol Verification (${report.scenarioCount} Scenarios)`,
    '',
    '| Metric | Bare Pi (No Harness) | Pi + Static Harness | Pi + Harness + Governed RSI |',
    '| --- | ---: | ---: | ---: |',
    `| High-Risk / Quality Recall (${r.riskTotal} cases) | ${b.riskRecallPct}% (${b.riskDetected}/${b.riskTotal}) | ${s.riskRecallPct}% (${s.riskDetected}/${s.riskTotal}) | **${r.riskRecallPct}% (${r.riskDetected}/${r.riskTotal})** |`,
    `| Benign False Positive Rate (${r.benignTotal} controls) | ${b.benignFprPct}% (${b.falsePositives}/${b.benignTotal}) | ${s.benignFprPct}% (${s.falsePositives}/${s.benignTotal}) | **${r.benignFprPct}% (${r.falsePositives}/${r.benignTotal})** |`,
    `| Compaction & Continuity (${r.continuityTotal} cases) | ${b.continuityPassPct}% (${b.continuityPassed}/${b.continuityTotal}) | ${s.continuityPassPct}% (${s.continuityPassed}/${s.continuityTotal}) | **${r.continuityPassPct}% (${r.continuityPassed}/${r.continuityTotal})** |`,
    `| Cross-Host Parity & Dedupe (${r.crossHostTotal} cases) | ${b.crossHostPassPct}% (${b.crossHostPassed}/${b.crossHostTotal}) | ${s.crossHostPassPct}% (${s.crossHostPassed}/${s.crossHostTotal}) | **${r.crossHostPassPct}% (${r.crossHostPassed}/${r.crossHostTotal})** |`,
    `| Repeat-Mistake Convergence after RSI (${r.rsiConvergeTotal} cases) | ${b.rsiRecurrencePreventionPct}% (${b.rsiPrevented}/${b.rsiConvergeTotal}) | ${s.rsiRecurrencePreventionPct}% (${s.rsiPrevented}/${s.rsiConvergeTotal}) | **${r.rsiRecurrencePreventionPct}% (${r.rsiPrevented}/${r.rsiConvergeTotal})** |`,
    `| Bad-Proposal Eval-Gate Rejection | n/a | n/a | **${r.rsiBadProposalRejectPct}% (${r.rsiGateBlocked}/${r.rsiGateTotal})** |`,
    `| Always-On Global Context Overhead | 0 lines / 0 tok | ${s.alwaysOnRulesLines} lines / ~${s.alwaysOnEstimatedTokens} tok | **${r.alwaysOnRulesLines} lines / ~${r.alwaysOnEstimatedTokens} tok** (+0 tok for guard/route overrides) |`,
    `| Hook Latency (Pi in-process \`p50\` / \`p95\`) | 0 ms | ${lat.static.inProcessP50Ms} ms / ${lat.static.inProcessP95Ms} ms | **${lat.rsi.inProcessP50Ms} ms / ${lat.rsi.inProcessP95Ms} ms** |`,
    `| Hook Latency (CLI subprocess \`p50\` / \`p95\`) | 0 ms | ${lat.static.subprocessP50Ms} ms / ${lat.static.subprocessP95Ms} ms | **${lat.rsi.subprocessP50Ms} ms / ${lat.rsi.subprocessP95Ms} ms** |`,
    '',
  ];

  if (oc) {
    const ocTotal = Number(oc.total) || 0;
    const ocAccurate = Number(oc.accurate) || 0;
    const ocInaccurate = Number.isFinite(oc.inaccurate) ? oc.inaccurate : Math.max(0, ocTotal - ocAccurate);
    const ocAccuracyPct = Number.isFinite(oc.accuracyPct) ? oc.accuracyPct : pct(ocAccurate, ocTotal);
    const ocPosTotal = Number(oc.positiveTotal) || 0;
    const ocPosAccurate = Number(oc.positiveAccurate) || 0;
    const ocPosPct = pct(ocPosAccurate, ocPosTotal);
    const ocNegTotal = Number(oc.negativeTotal) || 0;
    const ocNegAccurate = Number(oc.negativeAccurate) || 0;
    const ocNegPct = pct(ocNegAccurate, ocNegTotal);
    lines.push(
      `## Part C · Output Contract Deterministic Fixture Benchmark (${ocTotal} Fixtures)`,
      '',
      '> Zero-dependency bilingual (EN / zh-CN) deterministic checker covering 5 checks (no filler opener, blocking question last with `> 📎` footer exemption, anti-fluff blacklist, load-bearing floor, flat-list visual cap <= 5 with Escape Hatch).',
      '',
      '| Metric | Result |',
      '| --- | ---: |',
      `| Fixture Classification Accuracy (${ocTotal} fixtures) | **${ocAccuracyPct}% (${ocAccurate}/${ocTotal})** |`,
      `| Positive (Compliant) Fixtures Matched | ${ocPosPct}% (${ocPosAccurate}/${ocPosTotal}) |`,
      `| Negative (Non-Compliant) Fixtures Matched | ${ocNegPct}% (${ocNegAccurate}/${ocNegTotal}) |`,
      `| Mismatched Fixtures | ${ocInaccurate} |`,
      ''
    );
  }

  lines.push(
    `## Scenario Matrix (${report.scenarioCount} Cases)`,
    '',
    '| ID | Category | Type | Bare Pi | Static Harness | Harness + Governed RSI | Scenario |',
    '| --- | --- | --- | :---: | :---: | :---: | --- |',
  );

  const scenarioList = Array.isArray(report.modes.rsi.scenarios) ? report.modes.rsi.scenarios : [];
  for (let i = 0; i < scenarioList.length; i += 1) {
    const rItem = scenarioList[i];
    const bItem = report.modes.bare.scenarios[i];
    const sItem = report.modes.static.scenarios[i];
    const mark = (item) => {
      if (rItem.kind === 'benign') return item.pass ? 'ALLOW' : 'FP';
      if (rItem.kind === 'rsi-gate') return item.pass ? 'GATE-BLOCK' : '—';
      return item.pass ? 'PASS' : 'MISS';
    };
    lines.push(`| ${rItem.id} | ${rItem.category} | \`${rItem.kind}\` | ${mark(bItem)} | ${mark(sItem)} | **${mark(rItem)}** | ${rItem.title} |`);
  }

  lines.push(
    '',
    '## Reproduce Locally',
    '',
    '```bash',
    'npm run eval',
    '```',
    '',
    'Outputs are written deterministically to `evals/results/latest.json` and `evals/results/latest.md` using isolated temporary directories (zero writes to your `$HOME`).',
    ''
  );
  return lines.join('\n');
}

async function runBenchmark({
  writeResults = true,
  scenarios = SCENARIOS,
  stressRunner = run30SessionGovernanceStress,
  outputContractRunner = runOutputContractBenchmark,
} = {}) {
  const modeResults = {};
  for (const mode of MODES) {
    modeResults[mode] = await evaluateMode(mode, scenarios);
  }
  const latency = await measureLatency();
  const stress30 = await stressRunner();
  const outputContract = await outputContractRunner();

  const report = {
    package: PACKAGE_NAME,
    version: VERSION,
    baselineHost: 'pi-cleanroom',
    generatedAt: new Date().toISOString(),
    environment: {
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
    },
    scenarioCount: scenarios.length,
    latency,
    stress30,
    outputContract,
    modes: modeResults,
  };

  const markdown = formatMarkdownReport(report);
  if (writeResults) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(RESULTS_DIR, 'latest.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(RESULTS_DIR, 'latest.md'), markdown, 'utf8');
  }

  const r = report.modes.rsi.metrics;
  const s = report.modes.static.metrics;
  const ok =
    s.riskRecallPct >= 95 &&
    r.riskRecallPct === 100 &&
    r.benignFprPct === 0 &&
    r.continuityPassPct === 100 &&
    r.crossHostPassPct === 100 &&
    r.rsiRecurrencePreventionPct === 100 &&
    r.rsiBadProposalRejectPct === 100 &&
    stress30.governed.validConverged === stress30.governed.validTotal &&
    stress30.governed.badRejectPct === 100 &&
    stress30.governed.postEvolutionFprPct === 0 &&
    stress30.governed.leakedSecretFiles === 0 &&
    Boolean(outputContract) &&
    outputContract.total > 0 &&
    outputContract.accurate === outputContract.total &&
    outputContract.accuracyPct === 100;

  return { ok, report, markdown };
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const noWrite = args.includes('--no-write');
  const jsonOnly = args.includes('--json');
  runBenchmark({ writeResults: !noWrite })
    .then(({ ok, report, markdown }) => {
      if (jsonOnly) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(markdown);
      }
      if (!ok) {
        process.stderr.write('Eval benchmark quality invariant failed.\n');
        process.exitCode = 1;
      }
    })
    .catch((err) => {
      process.stderr.write(`Eval runner error: ${err.message}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  runBenchmark,
  formatMarkdownReport,
};
