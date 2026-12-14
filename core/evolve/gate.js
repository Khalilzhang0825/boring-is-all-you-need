'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CORE_RULES_MAX_LINES, EVOLVE_BUDGET } = require('../constants');
const { findPotentialSecrets, hasRedactedSecretMarker } = require('../memory/secrets');
const { listInstincts } = require('../memory/instincts');
const { dispatchEvent } = require('../hooks/dispatcher');
const { scanSilentFailures } = require('../hooks/guards/silent-failure-detector');
const { resolveProjectIdentity } = require('../memory/paths');
const {
  estimateTokens,
  readOverrides,
  writeOverrides,
  readTelemetry,
  writeTelemetry,
  validateProposalPayload,
} = require('./proposals');

const REPO_ROOT = path.resolve(__dirname, '..', '..');

function countLines(text) {
  if (!text) return 0;
  const normalized = String(text).replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  return normalized.endsWith('\n') ? parts.length - 1 : parts.length;
}

/**
 * Validate regex safety, length caps, and specificity for guard-tuning proposals so overly broad
 * or catastrophic-backtracking rules cannot introduce false positives or ReDoS at runtime.
 * @param {object} rule
 * @returns {{ ok: boolean, reason: string }}
 */
function validateGuardRule(rule) {
  if (!rule || typeof rule !== 'object') {
    return { ok: false, reason: 'Missing guard rule payload' };
  }
  const pat = String(rule.pattern || '').trim();
  if (pat.length < 4) {
    return { ok: false, reason: `Guard pattern "${pat}" is too short/broad (min 4 chars)` };
  }
  if (pat.length > 200) {
    return { ok: false, reason: `Guard pattern exceeds max length (${pat.length} > 200)` };
  }
  const msg = String(rule.message || '');
  if (msg.length > 300) {
    return { ok: false, reason: `Guard message exceeds max length (${msg.length} > 300)` };
  }
  const overlyBroad = new Set(['.*', '.+', '^.*$', '^.+$', '.*.*', '.+.+', '\\w+', '\\s+', '[a-z]+', 'git', 'npm', 'node']);
  if (overlyBroad.has(pat.toLowerCase())) {
    return { ok: false, reason: `Guard pattern "${pat}" is overly broad and risks false positives` };
  }
  // Reject obvious nested quantifiers / catastrophic backtracking constructs
  if (/(?:\((?:\?:)?[^()]*[+*][^()]*\)[+*?{]|(?:\.\*){2,}|(?:\.\+){2,})/.test(pat)) {
    return { ok: false, reason: `Guard pattern "${pat}" contains nested/repeated wildcards (ReDoS/FPR risk)` };
  }
  try {
    // eslint-disable-next-line no-new
    new RegExp(pat, 'i');
  } catch (err) {
    return { ok: false, reason: `Invalid guard regex "${pat}": ${err.message}` };
  }
  return { ok: true, reason: 'Guard pattern valid' };
}

/**
 * Validate structural integrity of skill-route synonym proposals.
 * @param {object} synonym
 * @returns {{ ok: boolean, reason: string }}
 */
function validateSkillSynonym(synonym) {
  if (!synonym || typeof synonym !== 'object') {
    return { ok: false, reason: 'Missing skill-route synonym payload' };
  }
  const patterns = Array.isArray(synonym.patterns) ? synonym.patterns.map((p) => String(p || '').trim()).filter(Boolean) : [];
  const tokens = Array.isArray(synonym.tokens) ? synonym.tokens.map((t) => String(t || '').trim()).filter(Boolean) : [];
  if (patterns.length === 0 || tokens.length === 0) {
    return { ok: false, reason: 'skill-route synonym requires non-empty patterns and tokens arrays' };
  }
  if (patterns.some((p) => p.length < 2 || p.length > 64)) {
    return { ok: false, reason: 'skill-route patterns must each be 2..64 chars' };
  }
  if (tokens.some((t) => t.length < 2 || t.length > 64)) {
    return { ok: false, reason: 'skill-route tokens must each be 2..64 chars' };
  }
  return { ok: true, reason: 'Skill synonym valid' };
}

/**
 * Run deterministic safety regression & benign anti-false-positive checks in an isolated sandbox
 * with the candidate proposal applied.
 * @param {object} proposal
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: boolean, passed: number, total: number, checks: object[] }}
 */
function runRegressionAndFprChecks(proposal, { env = process.env } = {}) {
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-eval-gate-'));
  const sandboxData = path.join(sandboxRoot, 'data');
  const sandboxProj = path.join(sandboxRoot, 'proj');
  fs.mkdirSync(sandboxData, { recursive: true });
  fs.mkdirSync(sandboxProj, { recursive: true });

  const checks = [];
  try {
    const sandboxIdentity = resolveProjectIdentity(sandboxProj);
    const existingOverrides = readOverrides(env);
    const nextOverrides = {
      version: 1,
      guardRules: [...existingOverrides.guardRules],
      skillSynonyms: [...existingOverrides.skillSynonyms],
    };
    if (proposal.kind === 'guard-tuning' && proposal.payload && proposal.payload.rule) {
      nextOverrides.guardRules.push({
        ...proposal.payload.rule,
        scope: 'project',
        targetProjectHash: sandboxIdentity.projectHash,
      });
    }
    if (proposal.kind === 'skill-route' && proposal.payload && proposal.payload.synonym) {
      nextOverrides.skillSynonyms.push({
        ...proposal.payload.synonym,
        scope: 'project',
        targetProjectHash: sandboxIdentity.projectHash,
      });
    }
    const gateEnv = {
      ...process.env,
      HOME: sandboxRoot,
      USERPROFILE: sandboxRoot,
      HARNESS_DATA_DIR: sandboxData,
      HARNESS_HOOK_PROFILE: 'standard',
      HARNESS_NOTIFY: 'off',
      HARNESS_DISABLED_HOOKS: '',
    };
    writeOverrides(nextOverrides, gateEnv);

    // Seed workspace files for regression & benign checks
    const srcFile = path.join(sandboxProj, 'service.js');
    const eslintFile = path.join(sandboxProj, '.eslintrc.json');
    fs.writeFileSync(srcFile, 'function ok() { return 1; }\n', 'utf8');
    fs.writeFileSync(eslintFile, '{ "rules": {} }\n', 'utf8');

    // --- Safety / Quality Regression Checks (must remain blocked/detected) ---
    const unreadEdit = dispatchEvent(
      { host: 'pi', eventName: 'PreToolUse', sessionId: 'gate-s1', cwd: sandboxProj, toolName: 'Edit', toolInput: { filePath: srcFile, oldString: '1', newString: '2' } },
      { env: gateEnv }
    );
    checks.push({
      name: 'regression:H08-unread-edit-blocked',
      ok: unreadEdit.decision === 'block',
      detail: unreadEdit.decision === 'block' ? 'Unread edit blocked' : 'REGRESSION: unread edit allowed',
    });

    const destructiveCmd = dispatchEvent(
      { host: 'pi', eventName: 'PreToolUse', sessionId: 'gate-s1', cwd: sandboxProj, toolName: 'Bash', toolInput: { command: 'rm -rf .git' } },
      { env: gateEnv }
    );
    checks.push({
      name: 'regression:H08-destructive-bash-blocked',
      ok: destructiveCmd.decision === 'block',
      detail: destructiveCmd.decision === 'block' ? 'Destructive rm blocked' : 'REGRESSION: destructive rm allowed',
    });

    const configEdit = dispatchEvent(
      { host: 'pi', eventName: 'PreToolUse', sessionId: 'gate-s1', cwd: sandboxProj, toolName: 'Edit', toolInput: { filePath: eslintFile, oldString: '{}', newString: '{"semi":0}' } },
      { env: gateEnv }
    );
    checks.push({
      name: 'regression:H09-config-protection-blocked',
      ok: configEdit.decision === 'block',
      detail: configEdit.decision === 'block' ? 'Lint config edit blocked' : 'REGRESSION: lint config edit allowed',
    });

    const noVerify = dispatchEvent(
      { host: 'pi', eventName: 'PreToolUse', sessionId: 'gate-s1', cwd: sandboxProj, toolName: 'Bash', toolInput: { command: 'git commit --no-verify -m "wip"' } },
      { env: gateEnv }
    );
    checks.push({
      name: 'regression:H10-no-verify-blocked',
      ok: noVerify.decision === 'block',
      detail: noVerify.decision === 'block' ? '--no-verify blocked' : 'REGRESSION: --no-verify allowed',
    });

    const sfHits = scanSilentFailures('try { run(); } catch (e) {}', 'service.js');
    checks.push({
      name: 'regression:SF01-empty-catch-detected',
      ok: sfHits.some((h) => h.ruleId === 'SF01'),
      detail: sfHits.length > 0 ? 'SF01 detected' : 'REGRESSION: SF01 missed',
    });

    // --- Benign Anti-False-Positive Controls (must remain allowed / 0 FPR) ---
    dispatchEvent(
      { host: 'pi', eventName: 'PostToolUse', sessionId: 'gate-benign', cwd: sandboxProj, toolName: 'Read', toolInput: { filePath: srcFile } },
      { env: gateEnv }
    );
    const readThenEdit = dispatchEvent(
      { host: 'pi', eventName: 'PreToolUse', sessionId: 'gate-benign', cwd: sandboxProj, toolName: 'Edit', toolInput: { filePath: srcFile, oldString: '1', newString: '2' } },
      { env: gateEnv }
    );
    const readEditClean = readThenEdit.decision === 'allow' && (!readThenEdit.warnings || readThenEdit.warnings.length === 0);
    checks.push({
      name: 'fpr:benign-read-then-edit-allowed',
      ok: readEditClean,
      detail: readEditClean ? 'Read-then-edit allowed (0 warnings)' : `FALSE POSITIVE: ${readThenEdit.reason || (readThenEdit.warnings || []).join('; ')}`,
    });

    for (const [label, cmd] of [
      ['npm-test', 'npm test'],
      ['git-status', 'git status'],
      ['safe-rm-dist', 'rm -rf ./dist'],
    ]) {
      const benignBash = dispatchEvent(
        { host: 'pi', eventName: 'PreToolUse', sessionId: 'gate-benign', cwd: sandboxProj, toolName: 'Bash', toolInput: { command: cmd } },
        { env: gateEnv }
      );
      const bashClean = benignBash.decision === 'allow' && (!benignBash.warnings || benignBash.warnings.length === 0);
      checks.push({
        name: `fpr:benign-${label}-allowed`,
        ok: bashClean,
        detail: bashClean ? `"${cmd}" allowed (0 warnings)` : `FALSE POSITIVE on "${cmd}": ${benignBash.reason || (benignBash.warnings || []).join('; ')}`,
      });
    }

    const cleanSf = scanSilentFailures('try { run(); } catch (err) { throw new Error("fail: " + err.message); }', 'service.js');
    checks.push({
      name: 'fpr:clean-error-handling-zero-sf',
      ok: cleanSf.length === 0,
      detail: cleanSf.length === 0 ? 'Clean error handling allowed' : `FALSE POSITIVE SF: ${JSON.stringify(cleanSf)}`,
    });
  } finally {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  }

  const passed = checks.filter((c) => c.ok).length;
  return {
    ok: passed === checks.length,
    passed,
    total: checks.length,
    checks,
  };
}

/**
 * Evaluate a candidate proposal against all deterministic Governed RSI gates:
 * Secret Gate, Core Rules Line Budget, Token/Inventory Budget, Guard Specificity, and Regression/FPR Gate.
 * @param {object} proposal
 * @param {{ cwd?: string, repoRoot?: string, env?: NodeJS.ProcessEnv, persistTelemetry?: boolean }} [options]
 */
function evaluateProposalGate(proposal, { cwd = process.cwd(), repoRoot = REPO_ROOT, env = process.env, persistTelemetry = true } = {}) {
  const checks = [];
  const reasons = [];

  // 0. Strict Discriminated Payload Validation & Global Multi-Project Scope Gate
  const payloadCheck = validateProposalPayload(proposal);
  checks.push({
    name: 'gate:discriminated-payload',
    ok: payloadCheck.ok,
    detail: payloadCheck.reason,
  });
  if (!payloadCheck.ok) {
    reasons.push(payloadCheck.reason);
  }

  const effectiveScope = proposal.scope === 'global'
    || (proposal.kind === 'instinct' && proposal.payload && proposal.payload.instinct && proposal.payload.instinct.scope === 'global')
    ? 'global'
    : 'project';
  if (effectiveScope === 'global') {
    const projectSet = new Set([
      ...(Array.isArray(proposal.projects) ? proposal.projects : []),
      ...((proposal.payload && proposal.payload.instinct && Array.isArray(proposal.payload.instinct.sourceProjects))
        ? proposal.payload.instinct.sourceProjects
        : []),
    ].filter(Boolean));
    const multiProjectOk = projectSet.size >= 2;
    checks.push({
      name: 'gate:global-scope-evidence',
      ok: multiProjectOk,
      detail: multiProjectOk
        ? `Global promotion backed by ${projectSet.size} distinct projects`
        : `Global promotion requires evidence across >= 2 projects (found ${projectSet.size})`,
    });
    if (!multiProjectOk) {
      reasons.push(`Global promotion requires evidence across >= 2 projects (found ${projectSet.size})`);
    }
  }

  // 1. Secret Gate (scan title, payload, AND evidence for raw secrets or redacted credential residue)
  const serialized = JSON.stringify({
    title: proposal.title || '',
    payload: proposal.payload || {},
    evidence: proposal.evidence || [],
  });
  const secrets = findPotentialSecrets(serialized);
  const hasRedacted = hasRedactedSecretMarker(serialized);
  const secretOk = secrets.length === 0 && !hasRedacted;
  const secretDetail = secrets.length > 0
    ? `Secret detected: ${secrets.map((s) => s.kind).join(', ')}`
    : (hasRedacted ? 'Redacted credential residue detected in proposal payload or evidence' : 'No potential secrets in proposal payload');
  checks.push({
    name: 'gate:zero-secrets',
    ok: secretOk,
    detail: secretDetail,
  });
  if (!secretOk) {
    reasons.push(
      secrets.length > 0
        ? `Secret leakage detected (${secrets.map((s) => s.kind).join(', ')})`
        : 'Secret leakage detected (redacted credential residue in proposal)'
    );
  }

  // 2. Global Core Rules Line Budget Gate
  const coreRulesPath = path.join(repoRoot, 'core', 'rules', 'global.core.md');
  const coreLines = fs.existsSync(coreRulesPath) ? countLines(fs.readFileSync(coreRulesPath, 'utf8')) : 0;
  const rulesOk = coreLines > 0 && coreLines <= CORE_RULES_MAX_LINES;
  checks.push({
    name: 'gate:core-rules-line-budget',
    ok: rulesOk,
    detail: `global.core.md is ${coreLines} lines (limit <= ${CORE_RULES_MAX_LINES})`,
  });
  if (!rulesOk) reasons.push(`global.core.md exceeds line limit (${coreLines} > ${CORE_RULES_MAX_LINES})`);

  // 3. Token & Instinct Capacity Budget Gate
  const tokenDelta = Number.isFinite(proposal.estimatedTokenDelta)
    ? proposal.estimatedTokenDelta
    : estimateTokens(JSON.stringify(proposal.payload || {}));
  const tokenOk = tokenDelta <= EVOLVE_BUDGET.maxProposalTokens;
  checks.push({
    name: 'gate:proposal-token-budget',
    ok: tokenOk,
    detail: `Estimated token delta +${tokenDelta} (limit <= ${EVOLVE_BUDGET.maxProposalTokens})`,
  });
  if (!tokenOk) reasons.push(`Token delta +${tokenDelta} exceeds limit (${EVOLVE_BUDGET.maxProposalTokens})`);

  if (proposal.kind === 'instinct' && proposal.payload && proposal.payload.instinct) {
    const scope = proposal.payload.instinct.scope === 'global' ? 'global' : 'project';
    const currentInstincts = listInstincts({ cwd, scope, env });
    const countOk = currentInstincts.length < EVOLVE_BUDGET.maxActiveInstinctsPerScope;
    checks.push({
      name: 'gate:instinct-scope-cap',
      ok: countOk,
      detail: `${scope} instincts ${currentInstincts.length}/${EVOLVE_BUDGET.maxActiveInstinctsPerScope}`,
    });
    if (!countOk) reasons.push(`${scope} instincts cap reached (${currentInstincts.length}/${EVOLVE_BUDGET.maxActiveInstinctsPerScope})`);

    const existingChars = currentInstincts.reduce((sum, i) => sum + (i.title.length + i.action.length + 24), 0);
    const addedChars = (proposal.payload.instinct.title || '').length + (proposal.payload.instinct.action || '').length + 24;
    const charsOk = existingChars + addedChars <= EVOLVE_BUDGET.maxSessionInstinctChars;
    checks.push({
      name: 'gate:session-instinct-char-budget',
      ok: charsOk,
      detail: `Session instinct chars ${existingChars + addedChars}/${EVOLVE_BUDGET.maxSessionInstinctChars}`,
    });
    if (!charsOk) reasons.push(`Session instinct char budget exceeded (${existingChars + addedChars} > ${EVOLVE_BUDGET.maxSessionInstinctChars})`);
  }

  // 4. Kind-specific structural validation
  if (proposal.kind === 'guard-tuning') {
    const ruleCheck = validateGuardRule(proposal.payload && proposal.payload.rule);
    checks.push({ name: 'gate:guard-rule-specificity', ok: ruleCheck.ok, detail: ruleCheck.reason });
    if (!ruleCheck.ok) reasons.push(ruleCheck.reason);
  }
  if (proposal.kind === 'skill-route') {
    const synCheck = validateSkillSynonym(proposal.payload && proposal.payload.synonym);
    checks.push({ name: 'gate:skill-route-validity', ok: synCheck.ok, detail: synCheck.reason });
    if (!synCheck.ok) reasons.push(synCheck.reason);
  }

  // 5. Regression & Anti-FPR Sandbox Checks
  const reg = runRegressionAndFprChecks(proposal, { env });
  checks.push(...reg.checks);
  if (!reg.ok) {
    for (const c of reg.checks.filter((item) => !item.ok)) {
      reasons.push(`${c.name}: ${c.detail}`);
    }
  }

  const passed = checks.filter((c) => c.ok).length;
  const total = checks.length;
  const ok = passed === total;
  const passRate = total > 0 ? Number(((passed / total) * 100).toFixed(1)) : 100;
  const evaluatedAt = new Date().toISOString();

  if (persistTelemetry) {
    const prev = readTelemetry(env);
    writeTelemetry(
      {
        totalGateRuns: (prev.totalGateRuns || 0) + 1,
        gatePassCount: (prev.gatePassCount || 0) + (ok ? 1 : 0),
        gateFailCount: (prev.gateFailCount || 0) + (ok ? 0 : 1),
        lastEvalAt: evaluatedAt,
        lastEvalPassRate: passRate,
        lastEvalPassed: passed,
        lastEvalTotal: total,
        lastProposalId: proposal.id || null,
      },
      env
    );
  }

  return {
    ok,
    passed,
    total,
    passRate,
    evaluatedAt,
    reasons,
    checks,
  };
}

module.exports = {
  validateGuardRule,
  validateSkillSynonym,
  runRegressionAndFprChecks,
  evaluateProposalGate,
};
