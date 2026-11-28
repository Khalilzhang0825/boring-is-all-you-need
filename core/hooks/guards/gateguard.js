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
  isPathInList,
  addUniquePath,
  stripHeredocs,
  stripShellLiterals,
  tokenizeShellSegment,
  skipCommandPrefixes,
  expandCommandSegments,
  parseGitSegment,
} = require('./utils');
const { stripCommentsKeepStrings } = require('./silent-failure-detector');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'ApplyPatch']);
const HASH_COMMENT_EXTS = new Set(['.py', '.sh', '.bash', '.zsh', '.yml', '.yaml', '.toml', '.rb', '.pl']);

/**
 * Determine whether a resolved path belongs to a sensitive target class.
 */
function isSensitiveTarget(resolvedPath, cwd) {
  const base = path.basename(resolvedPath);
  const rel = path.relative(cwd, resolvedPath).replace(/\\/g, '/');
  const checkPath = rel.startsWith('..') ? base : rel;

  if (base.startsWith('.env')) return true;
  if (base === 'Dockerfile' || base.startsWith('Dockerfile.')) return true;
  if (base.startsWith('docker-compose')) return true;
  if (/(^|\/)(migrations|\.github\/workflows)(\/|$)/i.test(checkPath)) return true;
  if (/(secret|auth|token)/i.test(checkPath)) return true;
  return false;
}

function stripAllCommentsAndWhitespace(text, ext) {
  let noComments = text;
  if (HASH_COMMENT_EXTS.has(ext)) {
    noComments = text.replace(/#[^\n]*/g, '');
  } else {
    noComments = stripCommentsKeepStrings(text);
  }
  return noComments.replace(/\s+/g, '');
}

function isCommentOrWhitespaceOnlyEdit(toolName, oldString, newString, content, resolvedPath) {
  const ext = path.extname(resolvedPath).toLowerCase();
  if (toolName === 'Write') {
    if (!content) return false;
    try {
      const existing = fs.readFileSync(resolvedPath, 'utf8');
      return stripAllCommentsAndWhitespace(existing, ext) === stripAllCommentsAndWhitespace(content, ext);
    } catch {
      /* expected: unreadable existing file falls back to normal read gate */
      return false;
    }
  }

  if (!oldString && !newString) return false;
  return stripAllCommentsAndWhitespace(oldString, ext) === stripAllCommentsAndWhitespace(newString, ext);
}

function checkFileGate(event, state, resolvedPath, cwd, target) {
  const readFiles = Array.isArray(state.readFiles) ? state.readFiles : [];
  if (!Array.isArray(state.gatedFiles)) state.gatedFiles = [];

  if (isSensitiveTarget(resolvedPath, cwd)) {
    if (isPathInList(readFiles, resolvedPath)) {
      return allowResult();
    }
    return blockResult(
      `[H08 GateGuard] Sensitive file "${resolvedPath}" has not been read in this session. ` +
      'Read it first and answer: (1) Which callers/services depend on it? ' +
      '(2) What is the auth/schema/env impact? (3) How will you verify and roll back if needed?',
      [],
      '',
      'H08'
    );
  }

  const { toolName, oldString, newString, content } = extractToolInput(event);
  const tOld = target ? target.oldString : oldString;
  const tNew = target ? target.newString : newString;
  const tContent = target ? target.content : content;
  const isDelete = target && target.action === 'delete';
  if (!isDelete && isCommentOrWhitespaceOnlyEdit(toolName, tOld, tNew, tContent, resolvedPath)) {
    return allowResult();
  }

  if (isPathInList(readFiles, resolvedPath) || isPathInList(state.gatedFiles, resolvedPath)) {
    return allowResult();
  }

  addUniquePath(state.gatedFiles, resolvedPath);
  return blockResult(
    `[H08 GateGuard] Existing file "${resolvedPath}" has not been read yet. ` +
    'Read the file first to inspect its context and callers before modifying it.',
    [],
    '',
    'H08'
  );
}

function isDangerousRmTarget(token) {
  const unquoted = String(token || '').replace(/^['"]|['"]$/g, '').trim();
  if (!unquoted) return false;
  let norm = unquoted.replace(/\\/g, '/').replace(/\/+/g, '/');
  if (norm.length > 1 && norm.endsWith('/')) {
    norm = norm.slice(0, -1);
  }
  const lower = norm.toLowerCase();
  const noDotSlash = norm.startsWith('./') && norm !== './*' ? norm.slice(2) : norm;

  if (norm === '/' || norm === '/*' || norm === '\\' || norm === '\\*') return true;
  if (/^[a-z]:(?:\/\*?)?$/i.test(norm)) return true;
  if (/^~(?:\/\*?)?$/.test(norm)) return true;
  if (/^\$\{?HOME\}?(?:\/\*?)?$/i.test(norm)) return true;
  if (/^(?:\$env:userprofile|%userprofile%)(?:\/\*?)?$/i.test(lower)) return true;
  if (/^[a-z]:\/users(?:\/\*?)?$/i.test(lower)) return true;
  if (norm === '*' || norm === '.*') return true;
  if (/^\.\.?(?:\/\*?)?$/.test(norm)) return true;
  if (/^(?:.*\/)?\.git(?:\/.*)?$/i.test(noDotSlash)) return true;
  return false;
}

function checkDestructiveWinShell(rawSegment, strippedSegment) {
  const strippedTokens = (strippedSegment || '').match(/\S+/g) || [];
  const { cmdIndex: sCmdIdx, cmdName: sCmdName } = skipCommandPrefixes(strippedTokens);
  if (sCmdIdx >= strippedTokens.length) return '';

  const cmdLower = sCmdName.toLowerCase();
  const rawTokens = tokenizeShellSegment(rawSegment).map((t) => t.unquoted);
  const { cmdIndex } = skipCommandPrefixes(rawTokens);

  if (cmdLower === 'remove-item' || cmdLower === 'ri' || cmdLower === 'rm') {
    let hasRecurse = false;
    let hasForce = false;
    const targets = [];
    for (let i = cmdIndex + 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i];
      const lower = tok.toLowerCase();
      if (lower.startsWith('-')) {
        if (lower === '-recurse' || lower === '-r' || lower === '-rf') hasRecurse = true;
        if (lower === '-force' || lower === '-fo' || lower === '-rf') hasForce = true;
        continue;
      }
      targets.push(tok);
    }
    if (hasRecurse && hasForce) {
      for (const target of targets) {
        if (isDangerousRmTarget(target)) {
          return `Destructive Remove-Item targeting "${target}" is blocked`;
        }
      }
    }
  }

  if (cmdLower === 'rd' || cmdLower === 'rmdir' || cmdLower === 'del' || cmdLower === 'erase') {
    let hasRecursive = false;
    let hasQuietOrForce = false;
    const targets = [];
    for (let i = cmdIndex + 1; i < rawTokens.length; i += 1) {
      const tok = rawTokens[i];
      const lower = tok.toLowerCase();
      if (lower === '/s') {
        hasRecursive = true;
        continue;
      }
      if (lower === '/q' || lower === '/f') {
        hasQuietOrForce = true;
        continue;
      }
      if (lower.startsWith('-')) {
        if (lower === '-recurse' || lower === '-r' || lower === '-rf') hasRecursive = true;
        if (lower === '-force' || lower === '-fo' || lower === '-rf') hasQuietOrForce = true;
        continue;
      }
      targets.push(tok);
    }
    if (hasRecursive && hasQuietOrForce) {
      for (const target of targets) {
        if (isDangerousRmTarget(target)) {
          return `Destructive ${sCmdName} targeting "${target}" is blocked`;
        }
      }
    }
  }

  return '';
}

function checkDestructiveRm(rawSegment, strippedSegment) {
  const strippedTokens = (strippedSegment || '').match(/\S+/g) || [];
  const { cmdIndex: sCmdIdx, cmdName: sCmdName } = skipCommandPrefixes(strippedTokens);
  if (sCmdIdx >= strippedTokens.length || sCmdName !== 'rm') return '';

  const rawTokens = tokenizeShellSegment(rawSegment).map((t) => t.unquoted);
  const { cmdIndex, cmdName } = skipCommandPrefixes(rawTokens);
  if (cmdIndex >= rawTokens.length || cmdName !== 'rm') return '';

  let hasRecursive = false;
  let hasForce = false;
  let endOfOpts = false;
  const targets = [];

  for (let i = cmdIndex + 1; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    if (!endOfOpts && tok === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts && tok.startsWith('--')) {
      if (tok === '--recursive') hasRecursive = true;
      if (tok === '--force') hasForce = true;
      continue;
    }
    if (!endOfOpts && tok.startsWith('-') && tok.length > 1) {
      if (/[rR]/.test(tok)) hasRecursive = true;
      if (/f/.test(tok)) hasForce = true;
      continue;
    }
    targets.push(tok);
  }

  if (hasRecursive && hasForce) {
    for (const target of targets) {
      if (isDangerousRmTarget(target)) {
        return `Destructive rm targeting "${target}" is blocked`;
      }
    }
  }
  return '';
}

function checkDestructiveGitRestore(args) {
  let hasStaged = false;
  let hasWorktree = false;
  let endOfOpts = false;
  const targets = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (!endOfOpts && arg === '--') {
      endOfOpts = true;
      continue;
    }
    if (!endOfOpts) {
      if (arg === '--staged' || arg === '-S') {
        hasStaged = true;
        continue;
      }
      if (arg === '--worktree' || arg === '-W') {
        hasWorktree = true;
        continue;
      }
      if (/^-[a-zA-Z]+$/.test(arg)) {
        if (arg.includes('S')) hasStaged = true;
        if (arg.includes('W')) hasWorktree = true;
        continue;
      }
      if (arg === '--source' || arg === '-s') {
        i += 1;
        continue;
      }
      if (arg.startsWith('-')) continue;
    }
    targets.push(arg);
  }

  if (hasStaged && !hasWorktree) {
    return '';
  }

  if (hasWorktree && targets.length > 0) {
    return 'Destructive `git restore --worktree` is blocked';
  }

  const targetsWholesale = targets.some((t) => {
    const unquoted = t.replace(/^['"]|['"]$/g, '');
    const clean = unquoted.length > 1 ? unquoted.replace(/\/+$/, '') : unquoted;
    return clean === '.' || clean === '..' || clean === ':/' || clean === '*';
  });
  if (targetsWholesale) {
    return 'Destructive `git restore .` is blocked';
  }
  return '';
}

function checkDestructiveGitSegment(segment) {
  const git = parseGitSegment(segment);
  if (!git) return '';

  if (git.subcommand === 'reset' && git.args.includes('--hard')) {
    return 'Destructive `git reset --hard` is blocked';
  }

  if (git.subcommand === 'clean') {
    let hasForce = false;
    let hasDir = false;
    for (const arg of git.args) {
      if (arg === '--force') hasForce = true;
      if (/^-[a-zA-Z]+$/.test(arg)) {
        if (arg.includes('f')) hasForce = true;
        if (arg.includes('d')) hasDir = true;
      }
    }
    if (hasForce && hasDir) {
      return 'Destructive `git clean -fd` is blocked';
    }
  }

  if (git.subcommand === 'checkout') {
    const dashDashIdx = git.args.indexOf('--');
    const pathArgs = dashDashIdx !== -1
      ? git.args.slice(dashDashIdx + 1)
      : git.args.filter((a) => !a.startsWith('-'));
    if (pathArgs.some((a) => a === '.' || a === './')) {
      return 'Destructive `git checkout -- .` is blocked';
    }
  }

  if (git.subcommand === 'restore') {
    const restoreReason = checkDestructiveGitRestore(git.args);
    if (restoreReason) return restoreReason;
  }

  if (git.subcommand === 'branch') {
    let hasUpperD = false;
    let hasLowerD = false;
    let hasForce = false;
    for (const arg of git.args) {
      if (arg === '--') break;
      if (arg === '--delete') hasLowerD = true;
      else if (arg === '--force') hasForce = true;
      else if (/^-[a-zA-Z]+$/.test(arg)) {
        if (arg.includes('D')) hasUpperD = true;
        if (arg.includes('d')) hasLowerD = true;
        if (arg.includes('f')) hasForce = true;
      }
    }
    if (hasUpperD || (hasLowerD && hasForce)) {
      return 'Destructive `git branch -D` (force delete) is blocked';
    }
  }

  if (git.subcommand === 'push') {
    const hasForce = git.args.some(
      (a) => a === '--force' || (/^-[a-zA-Z]+$/.test(a) && a.includes('f'))
    );
    const targetsMain = git.args.some((a) => /(?:^|:|\/|\+)(?:main|master)$/.test(a));
    if (hasForce && targetsMain) {
      return 'Force push targeting main/master is blocked';
    }
  }

  return '';
}

function checkBashGate(command, env) {
  if (!command || env.HARNESS_ALLOW_DESTRUCTIVE === '1') {
    return allowResult();
  }

  const wholeStripped = stripShellLiterals(stripHeredocs(command));
  if (/\b(?:irm|invoke-restmethod|iwr|invoke-webrequest)\b[^;\n]*\|\s*(?:iex|invoke-expression)\b/i.test(wholeStripped)) {
    return blockResult(
      '[H08 GateGuard] Remote download-and-execute PowerShell pipe is blocked ' +
      '(set HARNESS_ALLOW_DESTRUCTIVE=1 to override).',
      [],
      '',
      'H08'
    );
  }

  const rawSegments = expandCommandSegments(command);

  for (const rawSeg of rawSegments) {
    const strippedSeg = stripShellLiterals(rawSeg);
    const rmReason = checkDestructiveRm(rawSeg, strippedSeg) || checkDestructiveWinShell(rawSeg, strippedSeg);
    if (rmReason) {
      return blockResult(
        `[H08 GateGuard] ${rmReason} (set HARNESS_ALLOW_DESTRUCTIVE=1 to override).`,
        [],
        '',
        'H08'
      );
    }
    const gitReason = checkDestructiveGitSegment(strippedSeg);
    if (gitReason) {
      return blockResult(
        `[H08 GateGuard] ${gitReason} (set HARNESS_ALLOW_DESTRUCTIVE=1 to override).`,
        [],
        '',
        'H08'
      );
    }

    const git = parseGitSegment(strippedSeg);
    if (git && git.subcommand === 'commit') continue;

    const sqlMatch = rawSeg.match(/\bDROP\s+(DATABASE|TABLE)\b/i);
    if (sqlMatch) {
      return blockResult(
        `[H08 GateGuard] Destructive SQL \`DROP ${sqlMatch[1].toUpperCase()}\` is blocked ` +
        '(set HARNESS_ALLOW_DESTRUCTIVE=1 to override).',
        [],
        '',
        'H08'
      );
    }
  }

  return allowResult();
}

/**
 * H08 GateGuard: pre-edit file read gate + destructive bash command gate.
 */
function checkGateGuard(event, options = {}) {
  const env = options.env || process.env;
  if (!isGuardEnabled('H08', 'pre:gateguard', { ...options, env })) {
    return allowResult();
  }

  const state = options.state || {};
  const { cwd, toolName, command } = extractToolInput(event);

  if (toolName === 'Bash') {
    return checkBashGate(command, env);
  }

  if (EDIT_TOOLS.has(toolName)) {
    const targets = extractEditTargets(event);
    for (const target of targets) {
      if (!target.filePath) continue;
      const resolvedPath = resolveTargetPath(target.filePath, cwd);
      if (!fs.existsSync(resolvedPath)) continue;
      const res = checkFileGate(event, state, resolvedPath, cwd, target);
      if (res.decision === 'block') return res;
    }
  }

  return allowResult();
}

module.exports = {
  isSensitiveTarget,
  isCommentOrWhitespaceOnlyEdit,
  checkGateGuard,
};
