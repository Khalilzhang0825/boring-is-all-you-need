'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  resolveDataDir,
  resolveProjectIdentity,
  atomicWriteFile,
  tryParseJson,
} = require('./paths');
const { redactAndTruncate } = require('./secrets');

const PRIVATE_MARKER_FILE = '.harness-private';

function normalizeWorkspacePath(targetPath) {
  const resolved = path.resolve(String(targetPath || process.cwd()));
  try {
    return fs.realpathSync.native(resolved);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return resolved;
    }
    throw new Error(`Failed to resolve workspace path ${resolved}: ${err.message}`, { cause: err });
  }
}

function isSameOrSubpath(candidatePath, basePath) {
  const rel = path.relative(basePath, candidatePath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function getPrivateWorkspacesConfigPath(env = process.env) {
  return path.join(resolveDataDir(env), 'user', 'private-workspaces.json');
}

function loadPrivateWorkspacesConfig({ env = process.env } = {}) {
  const configPath = getPrivateWorkspacesConfigPath(env);
  if (!fs.existsSync(configPath)) {
    return { version: 1, workspaces: [], configPath };
  }
  const raw = fs.readFileSync(configPath, 'utf8');
  const parsed = tryParseJson(raw);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    throw new Error(`Malformed private workspaces config at ${configPath}: ${parsed.error || 'expected object'}`);
  }
  const workspaces = Array.isArray(parsed.value.workspaces)
    ? parsed.value.workspaces.filter((item) => item && typeof item === 'object')
    : [];
  return { version: 1, workspaces, configPath };
}

function savePrivateWorkspacesConfig(workspaces, { env = process.env } = {}) {
  const configPath = getPrivateWorkspacesConfigPath(env);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    workspaces,
  };
  atomicWriteFile(configPath, `${JSON.stringify(payload, null, 2)}\n`);
  return { configPath, workspaces };
}

function hasPrivateMarkerUpwards(startDir, stopRoot) {
  let current = startDir;
  while (true) {
    const markerPath = path.join(current, PRIVATE_MARKER_FILE);
    if (fs.existsSync(markerPath)) {
      return markerPath;
    }
    if (stopRoot && current === stopRoot) {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function resolveStoredProjectRoot(projectHash, env = process.env) {
  const safeHash = String(projectHash || '').trim();
  if (!safeHash) return '';
  const dataDir = resolveDataDir(env);

  // 1. Canonical project-meta.json under <dataDir>/projects/<hash>/
  const metaPath = path.join(dataDir, 'projects', safeHash, 'project-meta.json');
  if (fs.existsSync(metaPath)) {
    const parsed = tryParseJson(fs.readFileSync(metaPath, 'utf8'));
    if (parsed.ok && parsed.value && typeof parsed.value.projectRoot === 'string' && parsed.value.projectRoot.trim()) {
      return parsed.value.projectRoot.trim();
    }
  }

  // 2. Fallback: latest-session.md under <dataDir>/sessions/<hash>/
  const latestSessionPath = path.join(dataDir, 'sessions', safeHash, 'latest-session.md');
  if (fs.existsSync(latestSessionPath)) {
    const raw = fs.readFileSync(latestSessionPath, 'utf8');
    const rootMatch = /^-\s*projectRoot:\s*(.+)$/m.exec(raw);
    if (rootMatch && rootMatch[1].trim()) {
      return rootMatch[1].trim();
    }
  }

  // 3. Fallback: activity-map.json under <dataDir>/user/
  const mapPath = path.join(dataDir, 'user', 'activity-map.json');
  if (fs.existsSync(mapPath)) {
    const parsed = tryParseJson(fs.readFileSync(mapPath, 'utf8'));
    if (parsed.ok && parsed.value && Array.isArray(parsed.value.projects)) {
      const hit = parsed.value.projects.find((p) => p && p.projectHash === safeHash && p.projectRoot);
      if (hit) return String(hit.projectRoot).trim();
    }
  }

  return '';
}

function isPrivateWorkspace(cwd = process.cwd(), { env = process.env, projectHash = '' } = {}) {
  const hasCwd = typeof cwd === 'string' && cwd.trim().length > 0;
  let identity = null;
  let normalizedCwd = '';
  let normalizedRoot = '';

  const effectiveCwd = hasCwd ? cwd : (projectHash ? resolveStoredProjectRoot(projectHash, env) : '');
  if (effectiveCwd) {
    identity = resolveProjectIdentity(effectiveCwd);
    normalizedCwd = normalizeWorkspacePath(effectiveCwd);
    normalizedRoot = normalizeWorkspacePath(identity.projectRoot);
    const markerPath = hasPrivateMarkerUpwards(normalizedCwd, normalizedRoot);
    if (markerPath) {
      return {
        isPrivate: true,
        matchedBy: 'marker-file',
        markerPath,
        reason: `Found ${PRIVATE_MARKER_FILE}`,
        projectRoot: normalizedRoot,
        projectHash: projectHash || identity.projectHash,
      };
    }
  }

  const effectiveHash = projectHash || (identity ? identity.projectHash : '');
  const { workspaces } = loadPrivateWorkspacesConfig({ env });
  for (const entry of workspaces) {
    if (effectiveHash && entry.projectHash && entry.projectHash === effectiveHash) {
      return {
        isPrivate: true,
        matchedBy: 'local-config',
        reason: entry.reason || 'Configured in private-workspaces.json',
        projectRoot: normalizedRoot || entry.projectRoot || '',
        projectHash: effectiveHash,
      };
    }
    if (entry.projectRoot && (normalizedCwd || normalizedRoot)) {
      const entryRoot = normalizeWorkspacePath(entry.projectRoot);
      if (
        (normalizedRoot && isSameOrSubpath(normalizedRoot, entryRoot)) ||
        (normalizedCwd && isSameOrSubpath(normalizedCwd, entryRoot))
      ) {
        return {
          isPrivate: true,
          matchedBy: 'local-config',
          reason: entry.reason || 'Configured in private-workspaces.json',
          projectRoot: normalizedRoot || entryRoot,
          projectHash: effectiveHash || entry.projectHash || '',
        };
      }
    }
  }

  return {
    isPrivate: false,
    matchedBy: null,
    reason: '',
    projectRoot: normalizedRoot,
    projectHash: effectiveHash,
  };
}

function addPrivateWorkspace(targetPath = process.cwd(), { env = process.env, reason = '' } = {}) {
  const identity = resolveProjectIdentity(targetPath);
  const normalizedRoot = normalizeWorkspacePath(identity.projectRoot);
  const { workspaces, configPath } = loadPrivateWorkspacesConfig({ env });
  const safeReason = redactAndTruncate(reason, 200);
  const now = new Date().toISOString();

  const existingIdx = workspaces.findIndex(
    (item) => item.projectHash === identity.projectHash || (item.projectRoot && normalizeWorkspacePath(item.projectRoot) === normalizedRoot)
  );
  const record = {
    projectRoot: normalizedRoot,
    projectName: identity.projectName,
    projectHash: identity.projectHash,
    reason: safeReason || 'Marked as Private Workspace',
    addedAt: existingIdx >= 0 ? (workspaces[existingIdx].addedAt || now) : now,
    updatedAt: now,
  };

  const next = workspaces.slice();
  if (existingIdx >= 0) {
    next[existingIdx] = record;
  } else {
    next.push(record);
  }
  savePrivateWorkspacesConfig(next, { env });
  return { ok: true, added: existingIdx < 0, workspace: record, configPath };
}

function removePrivateWorkspace(targetPath = process.cwd(), { env = process.env, projectHash = '' } = {}) {
  const hasPath = typeof targetPath === 'string' && targetPath.trim().length > 0;
  const identity = hasPath ? resolveProjectIdentity(targetPath) : null;
  const normalizedRoot = identity ? normalizeWorkspacePath(identity.projectRoot) : '';
  const effectiveHash = projectHash || (identity ? identity.projectHash : '');
  const { workspaces, configPath } = loadPrivateWorkspacesConfig({ env });

  const next = workspaces.filter((item) => {
    if (effectiveHash && item.projectHash === effectiveHash) return false;
    if (normalizedRoot && item.projectRoot && normalizeWorkspacePath(item.projectRoot) === normalizedRoot) return false;
    return true;
  });
  const removed = workspaces.length - next.length;
  if (removed > 0) {
    savePrivateWorkspacesConfig(next, { env });
  }
  return { ok: true, removed, configPath };
}

function listPrivateWorkspaces({ env = process.env } = {}) {
  const { workspaces, configPath } = loadPrivateWorkspacesConfig({ env });
  return { workspaces, configPath };
}

module.exports = {
  PRIVATE_MARKER_FILE,
  getPrivateWorkspacesConfigPath,
  loadPrivateWorkspacesConfig,
  resolveStoredProjectRoot,
  isPrivateWorkspace,
  addPrivateWorkspace,
  removePrivateWorkspace,
  listPrivateWorkspaces,
};
