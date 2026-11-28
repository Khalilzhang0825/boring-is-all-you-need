'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  REPO_ROOT,
  mergeHookMap,
  normalizeLineEndings,
  readCoreRules,
  readJsonIfExists,
  toPosixCommandPath,
} = require('../shared');

const CLAUDE_EVENTS = [
  'SessionStart',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'Stop',
  'SessionEnd',
];

const CLAUDE_TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);
const MANAGED_PATTERN = /adapters[\/\\]claude[\/\\]hook-entry\.js/;
const REMOVE_PATTERNS = [/ponytail-context\.sh/];

/**
 * Build the deployment operation plan for Claude Code under target homeDir.
 * @param {{ homeDir: string, repoRoot?: string }} params
 * @returns {{ target: string, operations: object[] }}
 */
function buildPlan({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const claudeDir = path.join(homeDir, '.claude');
  const claudeMdPath = path.join(claudeDir, 'CLAUDE.md');
  const settingsPath = path.join(claudeDir, 'settings.json');
  const hookEntryPath = path.join(repoRoot, 'adapters', 'claude', 'hook-entry.js');

  const coreRules = readCoreRules(repoRoot, rulesOpt, env);
  const existing = readJsonIfExists(settingsPath);
  if (existing.exists && (!existing.data || typeof existing.data !== 'object' || Array.isArray(existing.data))) {
    throw new Error(`Expected JSON object in ${settingsPath}`);
  }

  const baseSettings = existing.exists ? { ...existing.data } : {};
  const mergedHooks = mergeHookMap(baseSettings.hooks, {
    events: CLAUDE_EVENTS,
    matcherEvents: CLAUDE_TOOL_EVENTS,
    buildCommand: (ev) => `node "${toPosixCommandPath(hookEntryPath)}" ${ev}`,
    managedPattern: MANAGED_PATTERN,
    removePatterns: REMOVE_PATTERNS,
  });

  const nextSettings = {
    ...baseSettings,
    hooks: mergedHooks,
  };

  return {
    target: 'claude',
    operations: [
      {
        target: 'claude',
        type: 'write',
        targetPath: claudeMdPath,
        content: coreRules,
        description: 'Deploy core global rules to ~/.claude/CLAUDE.md',
      },
      {
        target: 'claude',
        type: 'write',
        targetPath: settingsPath,
        content: `${JSON.stringify(nextSettings, null, 2)}\n`,
        description: 'Merge ~/.claude/settings.json (preserve user keys & custom hooks, add Boring Harness hooks)',
      },
    ],
  };
}

/**
 * Inspect deployment status of Claude Code target under homeDir.
 * @param {{ homeDir: string, repoRoot?: string, rulesOpt?: string, env?: NodeJS.ProcessEnv }} params
 * @returns {{ target: string, installed: boolean, details: object }}
 */
function inspectStatus({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const claudeMdPath = path.join(homeDir, '.claude', 'CLAUDE.md');
  const settingsPath = path.join(homeDir, '.claude', 'settings.json');
  const hasRules = fs.existsSync(claudeMdPath);
  const settings = readJsonIfExists(settingsPath);
  const hooks = settings.data && settings.data.hooks ? settings.data.hooks : {};
  const registeredEvents = CLAUDE_EVENTS.filter((ev) => {
    const groups = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    return groups.some(
      (g) => Array.isArray(g.hooks) && g.hooks.some((h) => h && MANAGED_PATTERN.test(String(h.command || '')))
    );
  });
  let expectedRules = null;
  try {
    expectedRules = readCoreRules(repoRoot, rulesOpt, env);
  } catch {
    /* intentional: missing rules file reports rulesMatch=false */
    expectedRules = null;
  }
  const rulesMatch = hasRules && expectedRules !== null
    ? normalizeLineEndings(fs.readFileSync(claudeMdPath, 'utf8')) === expectedRules
    : false;

  return {
    target: 'claude',
    installed: rulesMatch && registeredEvents.length === CLAUDE_EVENTS.length,
    details: {
      claudeMdPath,
      rulesMatch,
      settingsPath,
      registeredEvents,
      missingEvents: CLAUDE_EVENTS.filter((ev) => !registeredEvents.includes(ev)),
    },
  };
}

module.exports = {
  CLAUDE_EVENTS,
  MANAGED_PATTERN,
  buildPlan,
  inspectStatus,
};
