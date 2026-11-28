'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  REPO_ROOT,
  mergeHookMap,
  normalizeLineEndings,
  readCoreRules,
  readJsonIfExists,
  timeoutForEvent,
  toPosixCommandPath,
} = require('../shared');

const CODEX_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'PostCompact',
  'Stop',
  'SessionEnd',
];
const CODEX_MATCHER_EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse']);
const MANAGED_PATTERN = /adapters[\/\\]codex[\/\\]hook-entry\.js/;

/**
 * Codex clamps SessionEnd command hook timeout to 3s; clamp upfront to avoid warnings.
 * @param {string} eventName
 * @returns {number}
 */
function codexTimeoutForEvent(eventName) {
  if (eventName === 'SessionEnd') return 3;
  return timeoutForEvent(eventName);
}

/**
 * Build deployment operation plan for Codex under ~/.codex/ while leaving config.toml untouched.
 * @param {{ homeDir: string, repoRoot?: string }} params
 * @returns {{ target: string, operations: object[] }}
 */
function buildPlan({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const codexDir = path.join(homeDir, '.codex');
  const agentsMdPath = path.join(codexDir, 'AGENTS.md');
  const hooksJsonPath = path.join(codexDir, 'hooks.json');
  const configTomlPath = path.join(codexDir, 'config.toml');
  const hookEntryPath = path.join(repoRoot, 'adapters', 'codex', 'hook-entry.js');

  const coreRules = readCoreRules(repoRoot, rulesOpt, env);
  const existing = readJsonIfExists(hooksJsonPath);
  if (existing.exists && (!existing.data || typeof existing.data !== 'object' || Array.isArray(existing.data))) {
    throw new Error(`Expected JSON object in ${hooksJsonPath}`);
  }

  const baseHooksFile = existing.exists ? { ...existing.data } : {};
  const mergedHooks = mergeHookMap(baseHooksFile.hooks, {
    events: CODEX_EVENTS,
    matcherEvents: CODEX_MATCHER_EVENTS,
    matcherValue: '.*',
    buildCommand: (ev) => `node "${toPosixCommandPath(hookEntryPath)}" --event ${ev}`,
    timeoutForEvent: codexTimeoutForEvent,
    managedPattern: MANAGED_PATTERN,
  });

  const nextHooksFile = {
    ...baseHooksFile,
    hooks: mergedHooks,
  };

  const operations = [
    {
      target: 'codex',
      type: 'write',
      targetPath: agentsMdPath,
      content: coreRules,
      description: 'Deploy core/rules/global.core.md to ~/.codex/AGENTS.md',
    },
    {
      target: 'codex',
      type: 'write',
      targetPath: hooksJsonPath,
      content: `${JSON.stringify(nextHooksFile, null, 2)}\n`,
      description: 'Write/merge ~/.codex/hooks.json (all 8 Codex 0.167.0 lifecycle events)',
    },
  ];

  if (fs.existsSync(configTomlPath)) {
    operations.push({
      target: 'codex',
      type: 'preserve',
      targetPath: configTomlPath,
      description: 'Preserve ~/.codex/config.toml untouched',
    });
  }

  return { target: 'codex', operations };
}

/**
 * Inspect deployment status of Codex target under homeDir.
 * @param {{ homeDir: string, repoRoot?: string }} params
 * @returns {{ target: string, installed: boolean, details: object }}
 */
function inspectStatus({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const codexDir = path.join(homeDir, '.codex');
  const agentsMdPath = path.join(codexDir, 'AGENTS.md');
  const hooksJsonPath = path.join(codexDir, 'hooks.json');
  const hasRules = fs.existsSync(agentsMdPath);
  let expectedRules = null;
  try {
    expectedRules = readCoreRules(repoRoot, rulesOpt, env);
  } catch {
    /* intentional: missing rules file reports rulesMatch=false */
    expectedRules = null;
  }
  const rulesMatch = hasRules && expectedRules !== null
    ? normalizeLineEndings(fs.readFileSync(agentsMdPath, 'utf8')) === expectedRules
    : false;
  const hooksJson = readJsonIfExists(hooksJsonPath);
  const hooksMap = hooksJson.data && hooksJson.data.hooks ? hooksJson.data.hooks : {};
  const registeredEvents = CODEX_EVENTS.filter((ev) => {
    const groups = Array.isArray(hooksMap[ev]) ? hooksMap[ev] : [];
    return groups.some(
      (g) => Array.isArray(g.hooks) && g.hooks.some((h) => h && MANAGED_PATTERN.test(String(h.command || '')))
    );
  });

  return {
    target: 'codex',
    installed: rulesMatch && registeredEvents.length === CODEX_EVENTS.length,
    details: {
      agentsMdPath,
      rulesMatch,
      hooksJsonPath,
      registeredEvents,
      missingEvents: CODEX_EVENTS.filter((ev) => !registeredEvents.includes(ev)),
      gitPreCommitScript: path.join(repoRoot, 'adapters', 'codex', 'git-pre-commit.sh'),
    },
  };
}

module.exports = {
  CODEX_EVENTS,
  CODEX_MATCHER_EVENTS,
  MANAGED_PATTERN,
  buildPlan,
  codexTimeoutForEvent,
  inspectStatus,
};
