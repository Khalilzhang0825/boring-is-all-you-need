'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  isGuardEnabled,
  allowResult,
  blockResult,
  extractToolInput,
  extractEditTargets,
  resolveTargetPath,
} = require('./utils');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'ApplyPatch']);

const PROTECTED_CONFIG_BASENAMES = new Set([
  '.eslintrc',
  '.eslintrc.js',
  '.eslintrc.cjs',
  '.eslintrc.json',
  '.eslintrc.yml',
  '.eslintrc.yaml',
  'eslint.config.js',
  'eslint.config.mjs',
  'eslint.config.cjs',
  'eslint.config.ts',
  'eslint.config.mts',
  'eslint.config.cts',
  'biome.json',
  'biome.jsonc',
  '.prettierrc',
  '.prettierrc.json',
  '.prettierrc.js',
  '.prettierrc.cjs',
  '.prettierrc.mjs',
  '.prettierrc.yml',
  '.prettierrc.yaml',
  'prettier.config.js',
  'prettier.config.cjs',
  'prettier.config.mjs',
  'tsconfig.json',
  'tsconfig.build.json',
  '.ruff.toml',
  'ruff.toml',
  'mypy.ini',
  '.golangci.yml',
  '.golangci.yaml',
  '.markdownlint.json',
]);

/**
 * H09 Config Protection: block modifying existing lint/formatter/typechecker configs.
 */
function checkConfigProtection(event, options = {}) {
  const env = options.env || process.env;
  if (!isGuardEnabled('H09', 'pre:config-protection', { ...options, env })) {
    return allowResult();
  }

  const { cwd, toolName } = extractToolInput(event);
  if (!EDIT_TOOLS.has(toolName)) {
    return allowResult();
  }

  if (env.HARNESS_ALLOW_CONFIG_EDIT === '1') {
    return allowResult();
  }

  const targets = extractEditTargets(event);
  for (const target of targets) {
    if (!target.filePath) continue;
    const resolvedPath = resolveTargetPath(target.filePath, cwd);
    const baseName = path.basename(resolvedPath);
    if (!PROTECTED_CONFIG_BASENAMES.has(baseName)) {
      continue;
    }
    if (!fs.existsSync(resolvedPath)) {
      continue;
    }
    return blockResult(
      `[H09 Config Protection] Refusing to edit existing protected config "${baseName}" (${resolvedPath}). ` +
      'Fix the underlying issue in source code instead of weakening lint/type/formatter rules ' +
      '(or set HARNESS_ALLOW_CONFIG_EDIT=1 if config change is explicitly approved).',
      [],
      '',
      'H09'
    );
  }

  return allowResult();
}

module.exports = {
  PROTECTED_CONFIG_BASENAMES,
  checkConfigProtection,
};
