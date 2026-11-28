'use strict';

const VALID_PROFILES = Object.freeze(['off', 'minimal', 'standard', 'strict']);

const HOOK_ALIASES = Object.freeze({
  H01: ['session:start'],
  H02: ['pre:suggest-compact'],
  H03: ['post:context-monitor'],
  H04: ['session:pre-compact', 'pre:compact', 'session:post-compact', 'post:compact'],
  H05: ['session:stop', 'stop:snapshot'],
  H06: ['session:end'],
  H07: ['prompt:skill-router', 'pre:invocation'],
  H08: ['pre:gateguard'],
  H09: ['pre:config-protection'],
  H10: ['pre:block-no-verify'],
  H11: ['pre:commit-quality'],
  H12: ['pre:doc-warning'],
  H13: ['stop:format-typecheck'],
  H14: ['post:quality-gate'],
  H15: ['post:silent-failure', 'stop:silent-failure'],
  H20: ['post:observation', 'stop:observation', 'session:observation'],
  H22: ['stop:desktop-notify'],
});

const ID_TO_CODE = new Map();
for (const [code, ids] of Object.entries(HOOK_ALIASES)) {
  const lowerCode = code.toLowerCase();
  for (const id of ids) {
    ID_TO_CODE.set(id.toLowerCase(), lowerCode);
  }
}

/**
 * Resolve active hook profile from env.HARNESS_HOOK_PROFILE.
 * Defaults to 'standard' when unset or unrecognized.
 */
function resolveHookProfile(env = process.env) {
  const raw = env && typeof env.HARNESS_HOOK_PROFILE === 'string'
    ? env.HARNESS_HOOK_PROFILE.trim().toLowerCase()
    : '';
  if (VALID_PROFILES.includes(raw)) {
    return raw;
  }
  return 'standard';
}

/**
 * Parse comma-separated disabled hook codes or canonical IDs.
 */
function parseDisabledHooks(env = process.env) {
  const raw = env && typeof env.HARNESS_DISABLED_HOOKS === 'string'
    ? env.HARNESS_DISABLED_HOOKS
    : '';
  if (!raw.trim()) {
    return new Set();
  }
  const items = raw
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  return new Set(items);
}

/**
 * Expand a short code (e.g. 'H01') or canonical ID (e.g. 'session:start')
 * into the set of equivalent identifiers checked against disabled hooks.
 */
function expandHookIdentifiers(idOrCode) {
  const normalized = String(idOrCode || '').trim().toLowerCase();
  const keys = new Set();
  if (!normalized) {
    return keys;
  }
  keys.add(normalized);

  const upperCode = normalized.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(HOOK_ALIASES, upperCode)) {
    for (const id of HOOK_ALIASES[upperCode]) {
      keys.add(id.toLowerCase());
    }
    return keys;
  }

  const mappedCode = ID_TO_CODE.get(normalized);
  if (mappedCode) {
    keys.add(mappedCode);
  }
  return keys;
}

/**
 * Determine whether a hook (by code or canonical ID) is enabled under the
 * active profile and HARNESS_DISABLED_HOOKS overrides.
 */
function isHookEnabled(idOrCode, options = {}) {
  const {
    profiles = ['minimal', 'standard', 'strict'],
    env = process.env,
  } = options || {};

  if (!idOrCode) {
    return false;
  }

  const activeProfile = resolveHookProfile(env);
  if (activeProfile === 'off') {
    return false;
  }
  if (Array.isArray(profiles) && !profiles.includes(activeProfile)) {
    return false;
  }

  const disabled = parseDisabledHooks(env);
  if (disabled.size === 0) {
    return true;
  }

  const normalized = String(idOrCode).trim().toLowerCase();
  if (disabled.has(normalized)) {
    return false;
  }

  const upperCode = normalized.toUpperCase();
  if (Object.prototype.hasOwnProperty.call(HOOK_ALIASES, upperCode)) {
    const ids = HOOK_ALIASES[upperCode];
    if (ids.length > 0 && ids.every((id) => disabled.has(id.toLowerCase()))) {
      return false;
    }
    return true;
  }

  const mappedCode = ID_TO_CODE.get(normalized);
  if (mappedCode && disabled.has(mappedCode)) {
    return false;
  }
  return true;
}

module.exports = {
  VALID_PROFILES,
  HOOK_ALIASES,
  resolveHookProfile,
  parseDisabledHooks,
  expandHookIdentifiers,
  isHookEnabled,
};
