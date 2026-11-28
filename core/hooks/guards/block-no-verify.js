'use strict';

const {
  isGuardEnabled,
  allowResult,
  blockResult,
  extractToolInput,
  stripShellLiterals,
  expandCommandSegments,
  parseGitSegment,
} = require('./utils');

const GUARDED_GIT_SUBCOMMANDS = new Set([
  'commit',
  'push',
  'merge',
  'rebase',
  'cherry-pick',
]);

const COMMIT_SHORT_VALUE_FLAGS = new Set(['m', 'F', 'C', 'c', 't', 'u']);
const COMMIT_LONG_VALUE_FLAGS = new Set(['--message', '--file', '--reuse-message', '--reedit-message', '--template', '--author', '--date']);

function hasShortNoVerifyInCluster(token) {
  if (!token.startsWith('-') || token.startsWith('--') || token.length < 2) {
    return false;
  }
  for (let i = 1; i < token.length; i += 1) {
    const ch = token[i];
    if (ch === 'n') return true;
    if (COMMIT_SHORT_VALUE_FLAGS.has(ch)) break;
  }
  return false;
}

/**
 * H10 Block --no-verify: prevent bypassing git hooks or GPG signing, without false-triggering on commit text.
 */
function checkBlockNoVerify(event, options = {}) {
  const env = options.env || process.env;
  if (!isGuardEnabled('H10', 'pre:block-no-verify', { ...options, env })) {
    return allowResult();
  }

  const { toolName, command } = extractToolInput(event);
  if (toolName !== 'Bash' || !command) {
    return allowResult();
  }

  const rawSegments = expandCommandSegments(command);
  let exportedOverride = false;

  for (const rawSegment of rawSegments) {
    const segment = stripShellLiterals(rawSegment);
    if (/\bexport\s+(?:(?:HUSKY|LEFTHOOK)=0|HUSKY_SKIP_HOOKS=1)(?=\s|$)/.test(segment)) {
      exportedOverride = true;
    }

    const git = parseGitSegment(segment);
    if (!git || !GUARDED_GIT_SUBCOMMANDS.has(git.subcommand)) {
      continue;
    }

    if (
      exportedOverride ||
      git.envVars.HUSKY === '0' ||
      git.envVars.LEFTHOOK === '0' ||
      git.envVars.HUSKY_SKIP_HOOKS === '1' ||
      env.HUSKY === '0' ||
      env.LEFTHOOK === '0' ||
      env.HUSKY_SKIP_HOOKS === '1'
    ) {
      return blockResult(
        `[H10 Block No-Verify] Hook bypass via HUSKY=0 / LEFTHOOK=0 on \`git ${git.subcommand}\` is blocked.`,
        [],
        '',
        'H10'
      );
    }

    if (Array.isArray(git.globalConfigs) && git.globalConfigs.some((cfg) => /^core\.hookspath=/i.test(cfg))) {
      return blockResult(
        `[H10 Block No-Verify] Hook bypass via \`git -c core.hooksPath=... ${git.subcommand}\` is blocked.`,
        [],
        '',
        'H10'
      );
    }

    let expectOptionValue = false;
    for (const arg of git.args) {
      if (arg === '--') break;
      if (expectOptionValue) {
        expectOptionValue = false;
        continue;
      }

      if (arg === '--no-verify' || arg.startsWith('--no-verify=')) {
        return blockResult(
          `[H10 Block No-Verify] \`git ${git.subcommand} --no-verify\` is blocked. Fix hook issues instead of bypassing.`,
          [],
          '',
          'H10'
        );
      }

      if (arg === '--no-gpg-sign') {
        return blockResult(
          `[H10 Block No-Verify] \`git ${git.subcommand} --no-gpg-sign\` is blocked.`,
          [],
          '',
          'H10'
        );
      }

      if (git.subcommand === 'commit' && hasShortNoVerifyInCluster(arg)) {
        return blockResult(
          '[H10 Block No-Verify] `git commit -n` (--no-verify) is blocked. Fix hook issues instead of bypassing.',
          [],
          '',
          'H10'
        );
      }

      if (COMMIT_LONG_VALUE_FLAGS.has(arg) || (arg.startsWith('-') && !arg.startsWith('--') && COMMIT_SHORT_VALUE_FLAGS.has(arg[arg.length - 1]))) {
        expectOptionValue = true;
      }
    }
  }

  return allowResult();
}

module.exports = {
  checkBlockNoVerify,
};
