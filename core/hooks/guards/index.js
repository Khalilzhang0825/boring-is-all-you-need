'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { allowResult, blockResult, extractToolInput } = require('./utils');
const { resolveDataDir, tryParseJson } = require('../../memory/paths');
const { scanSilentFailures } = require('./silent-failure-detector');
const { checkConfigProtection } = require('./config-protection');
const { checkBlockNoVerify } = require('./block-no-verify');
const { checkGateGuard } = require('./gateguard');
const { checkCommitQuality, runGitPreCommitCheck } = require('./commit-quality');
const { checkDocWarning } = require('./doc-warning');
const { runPostToolGuards, runStopGuards } = require('./quality-and-batch');

/**
 * Evaluate promoted Governed RSI guard-tuning rules from <dataDir>/evolve/overrides.json.
 * Never throws on malformed override entries; returns allow/warn/block deterministically.
 */
function checkEvolveGuardOverrides(event = {}, opts = {}) {
  const env = (opts && opts.env) || process.env;
  if (env && env.HARNESS_EVOLVE_OVERRIDES === 'off') {
    return allowResult();
  }
  const overridesPath = path.join(resolveDataDir(env), 'evolve', 'overrides.json');
  if (!fs.existsSync(overridesPath)) {
    return allowResult();
  }
  const parsed = tryParseJson(fs.readFileSync(overridesPath, 'utf8'));
  if (!parsed.ok || !parsed.value || !Array.isArray(parsed.value.guardRules) || parsed.value.guardRules.length === 0) {
    return allowResult();
  }

  const { toolName, command, filePath } = extractToolInput(event);
  const warnings = [];
  for (const rule of parsed.value.guardRules) {
    if (!rule || !rule.pattern) continue;
    const matchType = rule.matchType === 'file' ? 'file' : 'bash';
    const target = matchType === 'file' ? String(filePath || '') : (toolName === 'Bash' ? String(command || '') : '');
    if (!target) continue;
    let re;
    try {
      re = new RegExp(String(rule.pattern), 'i');
    } catch {
      /* intentional: skip corrupted regex rule without crashing hooks */
      continue;
    }
    if (!re.test(target)) continue;
    const ruleId = String(rule.id || 'EVOLVE').toUpperCase();
    const msg = `[${ruleId}] ${rule.message || `Matched governed guard rule "${rule.pattern}"`}`;
    if (rule.decision === 'warn') {
      warnings.push(msg);
    } else {
      return blockResult(msg, warnings, '', ruleId, [ruleId]);
    }
  }
  return allowResult('', warnings);
}

/**
 * Run all PreToolUse guards in safety-first order (H09 -> H10 -> H08 -> H11 -> H12 -> Governed RSI overrides).
 */
function runPreToolGuards(event = {}, options = {}) {
  const opts = {
    state: (options && options.state) || {},
    env: (options && options.env) || process.env,
    isHookEnabled: options && options.isHookEnabled,
  };

  const warnings = [];
  const contexts = [];
  const ruleIds = [];

  const guards = [
    checkConfigProtection,
    checkBlockNoVerify,
    checkGateGuard,
    checkCommitQuality,
    checkDocWarning,
    checkEvolveGuardOverrides,
  ];

  for (const guardFn of guards) {
    const res = guardFn(event, opts);
    if (Array.isArray(res.warnings) && res.warnings.length > 0) {
      warnings.push(...res.warnings);
    }
    if (res.additionalContext) {
      contexts.push(res.additionalContext);
    }
    if (res.ruleId && !ruleIds.includes(res.ruleId)) {
      ruleIds.push(res.ruleId);
    }
    if (res.decision === 'block') {
      return blockResult(res.reason, warnings, contexts.join('\n'), res.ruleId || '', ruleIds);
    }
  }

  return allowResult(contexts.join('\n'), warnings, ruleIds[0] || '', ruleIds);
}

module.exports = {
  scanSilentFailures,
  runPreToolGuards,
  runPostToolGuards,
  runStopGuards,
  runGitPreCommitCheck,
};
