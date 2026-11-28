'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BRAND_NAME, PLUGIN_NAME, VERSION } = require('../../core/constants');
const {
  REPO_ROOT,
  normalizeLineEndings,
  readCoreRules,
  readJsonIfExists,
  timeoutForEvent,
  toPosixCommandPath,
} = require('../shared');

const ANTIGRAVITY_EVENTS = ['SessionStart', 'PreInvocation', 'PreToolUse', 'PostToolUse', 'Stop'];

/**
 * Build Antigravity hooks.json object pointing to adapters/antigravity/hook-entry.js.
 * @param {string} hookEntryPath
 * @returns {object}
 */
function buildHooksConfig(hookEntryPath) {
  const cmd = (ev) => `node "${toPosixCommandPath(hookEntryPath)}" ${ev}`;
  return {
    [PLUGIN_NAME]: {
      enabled: true,
      SessionStart: [
        { type: 'command', command: cmd('SessionStart'), timeout: timeoutForEvent('SessionStart') },
      ],
      PreInvocation: [
        { type: 'command', command: cmd('PreInvocation'), timeout: timeoutForEvent('PreInvocation') },
      ],
      PreToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: cmd('PreToolUse'), timeout: timeoutForEvent('PreToolUse') }],
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [{ type: 'command', command: cmd('PostToolUse'), timeout: timeoutForEvent('PostToolUse') }],
        },
      ],
      Stop: [
        { type: 'command', command: cmd('Stop'), timeout: timeoutForEvent('Stop') },
      ],
    },
  };
}

/**
 * Build deployment plan for Antigravity plugin under ~/.gemini/config/plugins/boring-harness/.
 * Retires duplicate migrated-settings/rules/global.md only, never touching migrated-settings/skills/.
 * @param {{ homeDir: string, repoRoot?: string, rulesOpt?: string, env?: NodeJS.ProcessEnv }} params
 * @returns {{ target: string, operations: object[] }}
 */
function buildPlan({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const pluginsRoot = path.join(homeDir, '.gemini', 'config', 'plugins');
  const pluginDir = path.join(pluginsRoot, PLUGIN_NAME);
  const hookEntryPath = path.join(repoRoot, 'adapters', 'antigravity', 'hook-entry.js');
  const coreRules = readCoreRules(repoRoot, rulesOpt, env);

  const pluginJson = {
    name: PLUGIN_NAME,
    displayName: BRAND_NAME,
    version: VERSION,
    description: `${BRAND_NAME}: compact global rules, project memory vault, skill router, Governed RSI, and deterministic safety/quality hooks.`,
  };

  const operations = [
    {
      target: 'antigravity',
      type: 'write',
      targetPath: path.join(pluginDir, 'plugin.json'),
      content: `${JSON.stringify(pluginJson, null, 2)}\n`,
      description: 'Write Antigravity plugin.json manifest',
    },
    {
      target: 'antigravity',
      type: 'write',
      targetPath: path.join(pluginDir, 'rules', 'global.md'),
      content: coreRules,
      description: `Deploy core global rules to ${PLUGIN_NAME}/rules/global.md`,
    },
    {
      target: 'antigravity',
      type: 'write',
      targetPath: path.join(pluginDir, 'hooks.json'),
      content: `${JSON.stringify(buildHooksConfig(hookEntryPath), null, 2)}\n`,
      description: 'Write Antigravity plugin hooks.json (SessionStart, PreInvocation, PreToolUse, PostToolUse, Stop)',
    },
  ];

  const migratedRulePath = path.join(pluginsRoot, 'migrated-settings', 'rules', 'global.md');
  if (fs.existsSync(migratedRulePath)) {
    operations.push({
      target: 'antigravity',
      type: 'retire',
      targetPath: migratedRulePath,
      description: 'Backup and retire duplicate migrated-settings/rules/global.md (skills/ preserved untouched)',
    });
  }

  const migratedSkillsDir = path.join(pluginsRoot, 'migrated-settings', 'skills');
  if (fs.existsSync(migratedSkillsDir)) {
    operations.push({
      target: 'antigravity',
      type: 'preserve',
      targetPath: migratedSkillsDir,
      description: 'Preserve migrated-settings/skills/ untouched',
    });
  }

  return { target: 'antigravity', operations };
}

/**
 * Inspect deployment status of Antigravity plugin target under homeDir.
 * @param {{ homeDir: string, repoRoot?: string, rulesOpt?: string, env?: NodeJS.ProcessEnv }} params
 * @returns {{ target: string, installed: boolean, details: object }}
 */
function inspectStatus({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const pluginsRoot = path.join(homeDir, '.gemini', 'config', 'plugins');
  const pluginDir = path.join(pluginsRoot, PLUGIN_NAME);
  const pluginJson = readJsonIfExists(path.join(pluginDir, 'plugin.json'));
  const hooksJson = readJsonIfExists(path.join(pluginDir, 'hooks.json'));
  const rulesPath = path.join(pluginDir, 'rules', 'global.md');
  const migratedRulePath = path.join(pluginsRoot, 'migrated-settings', 'rules', 'global.md');

  let expectedRules = null;
  try {
    expectedRules = readCoreRules(repoRoot, rulesOpt, env);
  } catch {
    /* intentional: missing rules file reports rulesMatch=false */
    expectedRules = null;
  }
  const rulesMatch = fs.existsSync(rulesPath) && expectedRules !== null
    ? normalizeLineEndings(fs.readFileSync(rulesPath, 'utf8')) === expectedRules
    : false;
  const hooksEntry = hooksJson.data && hooksJson.data[PLUGIN_NAME];
  const registeredEvents = hooksEntry
    ? ANTIGRAVITY_EVENTS.filter((ev) => Array.isArray(hooksEntry[ev]) && hooksEntry[ev].length > 0)
    : [];
  const duplicateRetired = !fs.existsSync(migratedRulePath);

  return {
    target: 'antigravity',
    installed: Boolean(pluginJson.exists && rulesMatch && registeredEvents.length === ANTIGRAVITY_EVENTS.length && duplicateRetired),
    details: {
      pluginDir,
      pluginManifestExists: pluginJson.exists,
      rulesMatch,
      registeredEvents,
      duplicateRuleRetired: duplicateRetired,
    },
  };
}

module.exports = {
  ANTIGRAVITY_EVENTS,
  buildHooksConfig,
  buildPlan,
  inspectStatus,
};
