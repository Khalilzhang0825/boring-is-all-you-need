'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { BRAND_NAME, PLUGIN_NAME, VERSION } = require('../../core/constants');
const {
  REPO_ROOT,
  normalizeLineEndings,
  readCoreRules,
  toPosixCommandPath,
} = require('../shared');

/**
 * Generate the lightweight Pi Agent extension entry file installed into ~/.pi/agent/extensions/.
 * @param {string} hookEntryPath
 * @returns {string}
 */
function buildExtensionLoaderSource(hookEntryPath) {
  const posixPath = toPosixCommandPath(hookEntryPath);
  return [
    `'use strict';`,
    `// ${BRAND_NAME} v${VERSION} — Pi Agent Extension Bridge`,
    `const { createPiExtension } = require(${JSON.stringify(posixPath)});`,
    `const extension = createPiExtension();`,
    `module.exports = extension;`,
    `module.exports.default = extension;`,
    '',
  ].join('\n');
}

/**
 * Build deployment plan for Pi Agent under ~/.pi/agent/ (AGENTS.md + extensions/boring-harness.js).
 * @param {{ homeDir: string, repoRoot?: string, rulesOpt?: string, env?: NodeJS.ProcessEnv }} params
 * @returns {{ target: string, operations: object[] }}
 */
function buildPlan({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const piAgentDir = path.join(homeDir, '.pi', 'agent');
  const agentsMdPath = path.join(piAgentDir, 'AGENTS.md');
  const extPath = path.join(piAgentDir, 'extensions', `${PLUGIN_NAME}.js`);
  const hookEntryPath = path.join(repoRoot, 'adapters', 'pi', 'hook-entry.js');
  const coreRules = readCoreRules(repoRoot, rulesOpt, env);

  return {
    target: 'pi',
    operations: [
      {
        target: 'pi',
        type: 'write',
        targetPath: agentsMdPath,
        content: coreRules,
        description: 'Deploy core global rules to ~/.pi/agent/AGENTS.md',
      },
      {
        target: 'pi',
        type: 'write',
        targetPath: extPath,
        content: buildExtensionLoaderSource(hookEntryPath),
        description: `Install Pi Agent extension bridge to ~/.pi/agent/extensions/${PLUGIN_NAME}.js`,
      },
    ],
  };
}

/**
 * Inspect deployment status of Pi Agent target under homeDir.
 * @param {{ homeDir: string, repoRoot?: string, rulesOpt?: string, env?: NodeJS.ProcessEnv }} params
 * @returns {{ target: string, installed: boolean, details: object }}
 */
function inspectStatus({ homeDir, repoRoot = REPO_ROOT, rulesOpt = '', env = process.env }) {
  const piAgentDir = path.join(homeDir, '.pi', 'agent');
  const agentsMdPath = path.join(piAgentDir, 'AGENTS.md');
  const extPath = path.join(piAgentDir, 'extensions', `${PLUGIN_NAME}.js`);
  const hookEntryPath = path.join(repoRoot, 'adapters', 'pi', 'hook-entry.js');

  let expectedRules = null;
  try {
    expectedRules = readCoreRules(repoRoot, rulesOpt, env);
  } catch {
    /* intentional: missing rules file reports rulesMatch=false */
    expectedRules = null;
  }

  const rulesMatch = fs.existsSync(agentsMdPath) && expectedRules !== null
    ? normalizeLineEndings(fs.readFileSync(agentsMdPath, 'utf8')) === expectedRules
    : false;
  const expectedExt = buildExtensionLoaderSource(hookEntryPath);
  const extensionMatch = fs.existsSync(extPath)
    ? normalizeLineEndings(fs.readFileSync(extPath, 'utf8')) === expectedExt
    : false;

  return {
    target: 'pi',
    installed: Boolean(rulesMatch && extensionMatch),
    details: {
      agentsMdPath,
      rulesMatch,
      extPath,
      extensionMatch,
    },
  };
}

module.exports = {
  buildExtensionLoaderSource,
  buildPlan,
  inspectStatus,
};
