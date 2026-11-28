'use strict';

const fs = require('node:fs');
const path = require('node:path');

const KNOWN_PROFILES = new Set(['off', 'minimal', 'standard', 'strict']);

const HOOK_DEFAULT_PROFILES = {
  H08: ['minimal', 'standard', 'strict'],
  H09: ['minimal', 'standard', 'strict'],
  H10: ['minimal', 'standard', 'strict'],
  H11: ['minimal', 'standard', 'strict'],
  H12: ['standard', 'strict'],
  H13: ['standard', 'strict'],
  H14: ['standard', 'strict'],
  H15: ['standard', 'strict'],
};

/**
 * Resolve normalized hook profile from environment.
 */
function getHookProfile(env = process.env) {
  const raw = String((env && env.HARNESS_HOOK_PROFILE) || 'standard')
    .trim()
    .toLowerCase();
  return KNOWN_PROFILES.has(raw) ? raw : 'standard';
}

/**
 * Parse HARNESS_DISABLED_HOOKS into a lowercase set of disabled IDs/codes.
 */
function parseDisabledHooks(env = process.env) {
  const raw = String((env && env.HARNESS_DISABLED_HOOKS) || '');
  const set = new Set();
  for (const token of raw.split(',')) {
    const trimmed = token.trim().toLowerCase();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

/**
 * Check whether a guard hook (identified by short code and canonical ID) is enabled.
 */
function isGuardEnabled(code, canonicalId, options = {}) {
  const env = options.env || process.env;
  const profiles = options.profiles || HOOK_DEFAULT_PROFILES[code] || ['standard', 'strict'];
  const profile = getHookProfile(env);
  if (profile === 'off') return false;

  const disabled = parseDisabledHooks(env);
  if (code && disabled.has(String(code).toLowerCase())) return false;
  if (canonicalId && disabled.has(String(canonicalId).toLowerCase())) return false;

  if (typeof options.isHookEnabled === 'function') {
    if (code && !options.isHookEnabled(code, { profiles, env })) return false;
    if (canonicalId && !options.isHookEnabled(canonicalId, { profiles, env })) return false;
    return true;
  }

  return profiles.includes(profile);
}

/**
 * Build an allow result adhering to NormalizedResult contract.
 */
function allowResult(additionalContext = '', warnings = [], ruleId = '', ruleIds = null) {
  const res = {
    decision: 'allow',
    reason: '',
    additionalContext,
    warnings: Array.isArray(warnings) ? warnings : [],
  };
  if (ruleId) res.ruleId = ruleId;
  if (Array.isArray(ruleIds) && ruleIds.length > 0) res.ruleIds = ruleIds;
  return res;
}

/**
 * Build a block result adhering to NormalizedResult contract.
 */
function blockResult(reason, warnings = [], additionalContext = '', ruleId = '', ruleIds = null) {
  const res = {
    decision: 'block',
    reason: reason || 'Blocked by harness guard',
    additionalContext,
    warnings: Array.isArray(warnings) ? warnings : [],
  };
  if (ruleId) res.ruleId = ruleId;
  if (Array.isArray(ruleIds) && ruleIds.length > 0) res.ruleIds = ruleIds;
  return res;
}

/**
 * Parse Codex `apply_patch` or unified diff text into per-file targets and added/removed lines.
 */
function parsePatchTargets(patchText) {
  if (!patchText || typeof patchText !== 'string') return [];
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const targets = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const oldString = current.removed.join('\n');
    const newString = current.added.join('\n');
    targets.push({
      filePath: current.filePath,
      action: current.action,
      oldString,
      newString,
      content: current.action === 'add' ? newString : '',
    });
    current = null;
  };

  const hasApplyPatchHeaders = lines.some((l) => /^\*\*\* (?:Update|Add|Delete) File:\s+/.test(l));

  if (hasApplyPatchHeaders) {
    for (const line of lines) {
      const m = line.match(/^\*\*\* (Update|Add|Delete) File:\s+(.+?)\s*$/);
      if (m) {
        flush();
        current = {
          filePath: m[2],
          action: m[1].toLowerCase(),
          added: [],
          removed: [],
        };
        continue;
      }
      if (!current) continue;
      const moveMatch = line.match(/^\*\*\* Move to:\s+(.+?)\s*$/);
      if (moveMatch) {
        const dest = moveMatch[1];
        flush();
        current = { filePath: dest, action: 'add', added: [], removed: [] };
        continue;
      }
      if (line.startsWith('*** ') || line.startsWith('@@')) continue;
      if (line.startsWith('+')) {
        current.added.push(line.slice(1));
      } else if (line.startsWith('-')) {
        current.removed.push(line.slice(1));
      }
    }
    flush();
    return targets;
  }

  let pendingOldFile = '';
  for (const line of lines) {
    if (line.startsWith('--- ')) {
      const raw = line.slice(4).trim();
      pendingOldFile = raw === '/dev/null' ? '' : (raw.startsWith('a/') ? raw.slice(2) : raw);
      continue;
    }
    if (line.startsWith('+++ ')) {
      flush();
      const raw = line.slice(4).trim();
      if (raw === '/dev/null') {
        if (pendingOldFile) {
          current = { filePath: pendingOldFile, action: 'delete', added: [], removed: [] };
        }
      } else {
        const fp = raw.startsWith('b/') ? raw.slice(2) : raw;
        current = { filePath: fp, action: pendingOldFile ? 'update' : 'add', added: [], removed: [] };
      }
      pendingOldFile = '';
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@') || line.startsWith('diff --git ')) continue;
    if (line.startsWith('+')) {
      current.added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      current.removed.push(line.slice(1));
    }
  }
  flush();
  return targets;
}

/**
 * Normalize event toolInput across Claude, Antigravity, Codex, and direct callers.
 */
function extractToolInput(event = {}) {
  const ti = (event && event.toolInput) || {};
  const rawArgs = (ti && ti.rawArgs) || {};
  const cwd = (event && event.cwd) ? path.resolve(String(event.cwd)) : process.cwd();
  const toolName = String((event && event.toolName) || '');

  let filePath = String(
    ti.filePath ||
    ti.file_path ||
    ti.path ||
    rawArgs.Path ||
    rawArgs.TargetFile ||
    rawArgs.AbsolutePath ||
    rawArgs.SearchPath ||
    rawArgs.DirectoryPath ||
    rawArgs.filePath ||
    rawArgs.file_path ||
    ''
  );

  const command = String(
    ti.command ||
    ti.cmd ||
    rawArgs.CommandLine ||
    rawArgs.command ||
    rawArgs.cmd ||
    ''
  );

  const edits = Array.isArray(ti.edits)
    ? ti.edits
    : (Array.isArray(rawArgs.ReplacementChunks) ? rawArgs.ReplacementChunks : null);

  let oldString = ti.oldString ?? ti.old_string ?? rawArgs.Target ?? '';
  let newString = ti.newString ?? ti.new_string ?? rawArgs.Replacement ?? '';
  if (edits && !oldString && !newString) {
    oldString = edits
      .map((e) => (e && (e.oldString ?? e.old_string ?? e.TargetContent)) || '')
      .join('\n');
    newString = edits
      .map((e) => (e && (e.newString ?? e.new_string ?? e.ReplacementContent)) || '')
      .join('\n');
  }

  const content = ti.content ?? rawArgs.Content ?? '';

  const patchText = String(
    ti.patch ||
    rawArgs.patch ||
    rawArgs.input ||
    ((toolName === 'apply_patch' || toolName === 'ApplyPatch') ? (ti.content || ti.newString || '') : '') ||
    ''
  );
  const patchTargets = patchText ? parsePatchTargets(patchText) : [];
  if (!filePath && patchTargets.length > 0) {
    filePath = patchTargets[0].filePath;
  }
  if (!newString && patchTargets.length > 0) {
    newString = patchTargets.map((t) => t.newString).filter(Boolean).join('\n');
  }

  return {
    cwd,
    toolName,
    filePath,
    command,
    oldString: String(oldString || ''),
    newString: String(newString || ''),
    content: String(content || ''),
    edits,
    patchText,
    patchTargets,
  };
}

/**
 * Extract normalized edit targets for Edit, Write, MultiEdit, and apply_patch events.
 */
function extractEditTargets(event = {}) {
  const input = extractToolInput(event);
  if (input.patchTargets.length > 0) {
    return input.patchTargets;
  }
  if (!input.filePath) {
    return [];
  }
  return [
    {
      filePath: input.filePath,
      action: input.toolName === 'Write' ? 'add' : 'update',
      oldString: input.oldString,
      newString: input.newString,
      content: input.content,
      edits: input.edits,
    },
  ];
}

/**
 * Resolve a target file path against cwd without throwing on missing files.
 */
function resolveTargetPath(filePath, cwd = process.cwd()) {
  if (!filePath) return '';
  return path.isAbsolute(filePath)
    ? path.normalize(filePath)
    : path.resolve(cwd, filePath);
}

/**
 * Return realpath if available on disk, otherwise resolved normalized path.
 */
function tryRealpath(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    /* expected: brand-new target may not exist on disk yet */
    return path.resolve(targetPath);
  }
}

/**
 * Normalize a resolved path for duplicate/read comparison (case-insensitive on win32).
 */
function normalizePathKey(filePath, platform = process.platform) {
  const pathImpl = platform === 'win32' ? path.win32 : path;
  const normalized = pathImpl.resolve(String(filePath || ''));
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Check whether targetPath is present in list, accounting for macOS /var vs /private/var symlinks
 * and case-insensitive paths on Windows.
 */
function isPathInList(list, targetPath, platform = process.platform) {
  if (!Array.isArray(list) || !targetPath) return false;
  const pathImpl = platform === 'win32' ? path.win32 : path;
  const resolved = normalizePathKey(targetPath, platform);
  const rawReal = platform === process.platform ? tryRealpath(pathImpl.resolve(String(targetPath))) : resolved;
  const real = normalizePathKey(rawReal, platform);
  for (const item of list) {
    if (!item) continue;
    const itemResolved = normalizePathKey(String(item), platform);
    if (itemResolved === resolved || itemResolved === real) return true;
    if (platform === process.platform) {
      const itemReal = normalizePathKey(tryRealpath(pathImpl.resolve(String(item))), platform);
      if (itemReal === real) return true;
    }
  }
  return false;
}

/**
 * Append targetPath to list if not already tracked (returns true if mutated).
 */
function addUniquePath(list, targetPath) {
  if (!Array.isArray(list) || !targetPath) return false;
  const resolved = path.resolve(targetPath);
  if (isPathInList(list, resolved)) return false;
  list.push(resolved);
  return true;
}

/**
 * Strip heredoc bodies from a shell command (outside quotes) so commit messages cannot trigger flags.
 */
function stripHeredocs(command) {
  const lines = String(command || '').split(/\r?\n/);
  const kept = [];
  let activeDelim = null;
  let allowTabs = false;

  for (const line of lines) {
    if (activeDelim !== null) {
      const trimmed = allowTabs ? line.replace(/^\t+/, '') : line;
      if (trimmed === activeDelim) {
        activeDelim = null;
        allowTabs = false;
      }
      continue;
    }

    const match = findUnquotedHeredoc(line);
    if (match) {
      activeDelim = match.delim;
      allowTabs = match.allowTabs;
    }
    kept.push(line);
  }

  return kept.join('\n');
}

function findUnquotedHeredoc(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '\\' && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (!inSingle && !inDouble && ch === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      const rest = line.slice(i + 2);
      const m = rest.match(/^(-?)\s*(?:(['"])([A-Za-z0-9_.-]+)\2|([A-Za-z0-9_.-]+))/);
      if (m) {
        return { allowTabs: m[1] === '-', delim: m[3] || m[4] };
      }
    }
  }
  return null;
}

/**
 * Replace single- and double-quoted string contents with empty placeholders (preserving quoted `=0` env overrides).
 */
function stripQuotedStrings(command) {
  let out = '';
  let i = 0;
  while (i < command.length) {
    const ch = command[i];
    if (ch === '\\') {
      out += ch + (command[i + 1] || '');
      i += 2;
      continue;
    }
    if (ch === "'") {
      const end = command.indexOf("'", i + 1);
      if (end === -1) {
        out += "''";
        break;
      }
      const inner = command.slice(i + 1, end);
      out += inner === '0' && out.endsWith('=') ? '0' : "''";
      i = end + 1;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let inner = '';
      while (j < command.length) {
        if (command[j] === '\\' && j + 1 < command.length) {
          inner += command[j] + command[j + 1];
          j += 2;
          continue;
        }
        if (command[j] === '"') break;
        inner += command[j];
        j += 1;
      }
      if (j >= command.length) {
        out += '""';
        break;
      }
      out += inner === '0' && out.endsWith('=') ? '0' : '""';
      i = j + 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Strip heredocs and quoted string contents, returning cleaned command text for flag/subcommand inspection.
 */
function stripShellLiterals(command) {
  return stripQuotedStrings(stripHeredocs(command));
}

/**
 * Split a shell command into individual command segments on unquoted ;, &&, ||, |, &, newline, subshells, backticks, and command braces.
 */
function splitShellSegments(command) {
  const src = String(command || '');
  const segments = [];
  let start = 0;
  let inSingle = false;
  let inDouble = false;

  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (ch === '\\' && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    const isBraceOpen =
      ch === '{' &&
      (i === 0 || /[\s;|&(]/.test(src[i - 1])) &&
      i + 1 < src.length &&
      /\s/.test(src[i + 1]);
    const isBraceClose =
      ch === '}' &&
      (i === 0 || /[\s;]/.test(src[i - 1])) &&
      (i + 1 === src.length || /[\s;|&)\n]/.test(src[i + 1]));

    if (
      ch === ';' ||
      ch === '\n' ||
      ch === '|' ||
      ch === '&' ||
      ch === '(' ||
      ch === ')' ||
      ch === '`' ||
      isBraceOpen ||
      isBraceClose
    ) {
      const part = src.slice(start, i).trim();
      if (part) segments.push(part);
      if ((ch === '&' && src[i + 1] === '&') || (ch === '|' && src[i + 1] === '|')) {
        i += 1;
      }
      start = i + 1;
    }
  }
  const tail = src.slice(start).trim();
  if (tail) segments.push(tail);
  return segments;
}

/**
 * Tokenize a shell segment into quote-aware tokens with raw and unquoted forms.
 */
function tokenizeShellSegment(segment) {
  const src = String(segment || '');
  const tokens = [];
  let i = 0;

  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (i >= src.length) break;

    const tokStart = i;
    let unquoted = '';
    let wasQuoted = false;
    let inSingle = false;
    let inDouble = false;

    while (i < src.length) {
      const ch = src[i];
      if (!inSingle && !inDouble && /\s/.test(ch)) break;
      if (ch === "'" && !inDouble) {
        inSingle = !inSingle;
        wasQuoted = true;
        i += 1;
        continue;
      }
      if (ch === '"' && !inSingle) {
        inDouble = !inDouble;
        wasQuoted = true;
        i += 1;
        continue;
      }
      if (ch === '\\' && !inSingle && i + 1 < src.length) {
        const next = src[i + 1];
        if (!inDouble || next === '"' || next === '\\' || next === '$' || next === '`') {
          unquoted += next;
          i += 2;
          continue;
        }
      }
      unquoted += ch;
      i += 1;
    }

    tokens.push({
      raw: src.slice(tokStart, i),
      unquoted,
      wasQuoted,
    });
  }

  return tokens;
}

const COMMAND_WRAPPERS = new Set(['env', 'command', 'time', 'nohup', 'nice', 'exec', 'sudo', 'xargs']);
const WRAPPER_VALUE_FLAGS = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  sudo: new Set(['-u', '--user', '-g', '--group', '-C', '-h', '--host', '-p', '--prompt', '-r', '--role', '-t', '--type']),
  nice: new Set(['-n', '--adjustment']),
  xargs: new Set(['-I', '-L', '-n', '-P', '-s', '-d', '-E']),
};
const SHELL_BINARIES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);

/**
 * Skip leading shell wrappers (env/sudo/command/time/nohup/nice/exec) and VAR=val prefixes.
 */
function skipCommandPrefixes(tokens) {
  const envVars = {};
  let idx = 0;

  while (idx < tokens.length) {
    const tok = String(tokens[idx] || '');
    if (tok === '--') {
      idx += 1;
      continue;
    }
    const base = path.basename(tok);
    if (COMMAND_WRAPPERS.has(base)) {
      const valFlags = WRAPPER_VALUE_FLAGS[base];
      idx += 1;
      while (idx < tokens.length && String(tokens[idx] || '').startsWith('-')) {
        const flag = String(tokens[idx]);
        if (flag === '--') {
          idx += 1;
          break;
        }
        idx += 1;
        if (valFlags && valFlags.has(flag) && idx < tokens.length) {
          idx += 1;
        }
      }
      continue;
    }
    const eqIdx = tok.indexOf('=');
    if (eqIdx > 0 && /^[A-Za-z_][A-Za-z0-9_]*$/.test(tok.slice(0, eqIdx))) {
      envVars[tok.slice(0, eqIdx)] = tok.slice(eqIdx + 1);
      idx += 1;
      continue;
    }
    break;
  }

  const cmdName = idx < tokens.length ? path.basename(String(tokens[idx] || '')) : '';
  return { cmdIndex: idx, cmdName, envVars };
}

/**
 * Expand a shell command into raw segments, recursively unwrapping `sh -c` / `bash -c` / `eval` scripts.
 */
function expandCommandSegments(command, depth = 0) {
  const withoutHeredocs = depth === 0 ? stripHeredocs(command) : String(command || '');
  const rawSegments = splitShellSegments(withoutHeredocs);
  const expanded = [];

  for (const rawSeg of rawSegments) {
    expanded.push(rawSeg);
    if (depth >= 3) continue;

    const toks = tokenizeShellSegment(rawSeg);
    const { cmdIndex, cmdName } = skipCommandPrefixes(toks.map((t) => t.unquoted));
    if (cmdIndex >= toks.length) continue;

    if (cmdName === 'eval') {
      const script = toks.slice(cmdIndex + 1).map((t) => t.unquoted).join(' ');
      if (script.trim()) {
        expanded.push(...expandCommandSegments(script, depth + 1));
      }
      continue;
    }

    if (SHELL_BINARIES.has(cmdName)) {
      for (let i = cmdIndex + 1; i < toks.length; i += 1) {
        const arg = toks[i].unquoted;
        if (arg === '--') break;
        const isDashC = arg === '-c' || (/^-[a-zA-Z]+$/.test(arg) && arg.includes('c'));
        if (isDashC && i + 1 < toks.length) {
          const script = toks[i + 1].unquoted;
          if (script.trim()) {
            expanded.push(...expandCommandSegments(script, depth + 1));
          }
          break;
        }
      }
    }
  }

  return expanded;
}

const GIT_VALUE_GLOBAL_OPTS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace',
  '--super-prefix', '--exec-path', '--config-env',
]);

/**
 * Parse a shell segment for a `git <subcommand>` invocation, returning subcommand, arg tokens, env assignments, and global options.
 */
function parseGitSegment(segment) {
  const tokens = segment.match(/\S+/g) || [];
  const { cmdIndex, cmdName, envVars } = skipCommandPrefixes(tokens);
  if (cmdIndex >= tokens.length || cmdName !== 'git') return null;

  let idx = cmdIndex + 1;
  const gitDirOverrides = [];
  const globalConfigs = [];

  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '-C' && idx + 1 < tokens.length) {
      gitDirOverrides.push(tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (tok.startsWith('-C') && tok.length > 2) {
      gitDirOverrides.push(tok.slice(2));
      idx += 1;
      continue;
    }
    if (tok === '-c' && idx + 1 < tokens.length) {
      globalConfigs.push(tokens[idx + 1]);
      idx += 2;
      continue;
    }
    if (tok.startsWith('-c') && tok.length > 2) {
      globalConfigs.push(tok.slice(2));
      idx += 1;
      continue;
    }
    if (GIT_VALUE_GLOBAL_OPTS.has(tok) && idx + 1 < tokens.length) {
      idx += 2;
      continue;
    }
    if (tok.startsWith('-')) {
      idx += 1;
      continue;
    }
    break;
  }

  if (idx >= tokens.length) return null;
  const gitDirOverride = gitDirOverrides.length > 0 ? gitDirOverrides[gitDirOverrides.length - 1] : '';
  return {
    subcommand: tokens[idx],
    args: tokens.slice(idx + 1),
    envVars,
    gitDirOverride,
    gitDirOverrides,
    globalConfigs,
  };
}

/**
 * Compute 1-based line number for a 0-based string index.
 */
function getLineNumber(text, index) {
  let line = 1;
  for (let i = 0; i < index && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

module.exports = {
  HOOK_DEFAULT_PROFILES,
  getHookProfile,
  isGuardEnabled,
  allowResult,
  blockResult,
  parsePatchTargets,
  extractToolInput,
  extractEditTargets,
  resolveTargetPath,
  normalizePathKey,
  tryRealpath,
  isPathInList,
  addUniquePath,
  stripHeredocs,
  stripQuotedStrings,
  stripShellLiterals,
  splitShellSegments,
  tokenizeShellSegment,
  skipCommandPrefixes,
  expandCommandSegments,
  parseGitSegment,
  getLineNumber,
};
