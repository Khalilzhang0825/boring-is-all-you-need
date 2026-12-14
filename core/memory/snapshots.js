'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  resolveProjectIdentity,
  ensureDir,
  atomicWriteFile,
  sanitizeId,
  tryParseJson,
} = require('./paths');
const {
  getUserMemoryDir,
  getProjectMemoryDir,
} = require('./user-memory');

const DEFAULT_MAX_SNAPSHOTS = 10;

function resolveSnapshotScopeDir({ scope = 'user', projectHash = '', cwd = process.cwd(), env = process.env } = {}) {
  const normalizedScope = scope === 'global' ? 'user' : scope;
  if (normalizedScope === 'user') {
    const baseDir = getUserMemoryDir(env);
    return {
      scope: 'user',
      projectHash: null,
      baseDir,
      snapshotsRoot: path.join(baseDir, 'snapshots'),
      targets: ['entries', 'memory_summary.md', 'handbook.md', 'activity-map.json'],
    };
  }
  if (normalizedScope === 'project') {
    const hash = projectHash || resolveProjectIdentity(cwd).projectHash;
    const baseDir = getProjectMemoryDir(hash, env);
    return {
      scope: 'project',
      projectHash: hash,
      baseDir,
      snapshotsRoot: path.join(baseDir, 'snapshots'),
      targets: ['entries', 'digests'],
    };
  }
  if (normalizedScope === 'all') {
    const userCtx = resolveSnapshotScopeDir({ scope: 'user', env });
    const projCtx = resolveSnapshotScopeDir({ scope: 'project', projectHash, cwd, env });
    return {
      scope: 'all',
      projectHash: projCtx.projectHash,
      baseDir: userCtx.baseDir,
      snapshotsRoot: path.join(userCtx.baseDir, 'snapshots-all', projCtx.projectHash),
      targets: userCtx.targets,
      userCtx,
      projCtx,
    };
  }
  throw new Error(`Invalid snapshot scope "${scope}": expected "user", "project", or "all"`);
}

function collectFilesRecursively(baseDir, relTarget) {
  const fullTarget = path.join(baseDir, relTarget);
  if (!fs.existsSync(fullTarget)) return [];
  const stat = fs.statSync(fullTarget);
  if (stat.isFile()) {
    return [relTarget];
  }
  if (!stat.isDirectory()) return [];
  const collected = [];
  for (const entry of fs.readdirSync(fullTarget, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const childRel = path.join(relTarget, entry.name);
    if (entry.isDirectory()) {
      collected.push(...collectFilesRecursively(baseDir, childRel));
    } else if (entry.isFile()) {
      collected.push(childRel);
    }
  }
  return collected;
}

function pruneRollingSnapshots(snapshotsRoot, maxSnapshots) {
  if (!fs.existsSync(snapshotsRoot)) return 0;
  const dirs = fs.readdirSync(snapshotsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  let removed = 0;
  while (dirs.length > maxSnapshots) {
    const oldest = dirs.shift();
    fs.rmSync(path.join(snapshotsRoot, oldest), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

function createMemorySnapshot({
  scope = 'user',
  projectHash = '',
  cwd = process.cwd(),
  reason = 'pre-write',
  maxSnapshots = DEFAULT_MAX_SNAPSHOTS,
  env = process.env,
} = {}) {
  const ctx = resolveSnapshotScopeDir({ scope, projectHash, cwd, env });
  ensureDir(ctx.snapshotsRoot);

  const now = new Date();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const nonce = crypto.randomBytes(3).toString('hex');
  const snapshotId = sanitizeId(`snap-${stamp}-${nonce}`);
  const snapDir = path.join(ctx.snapshotsRoot, snapshotId);
  const filesDir = path.join(snapDir, 'files');
  ensureDir(filesDir);

  const files = [];
  let userFiles = [];
  let projectFiles = [];

  if (ctx.scope === 'all') {
    for (const target of ctx.userCtx.targets) {
      const relPaths = collectFilesRecursively(ctx.userCtx.baseDir, target);
      for (const rel of relPaths) {
        const src = path.join(ctx.userCtx.baseDir, rel);
        const dst = path.join(filesDir, 'user', rel);
        const content = fs.readFileSync(src, 'utf8');
        atomicWriteFile(dst, content);
        const norm = rel.replace(/\\/g, '/');
        userFiles.push(norm);
        files.push(`user/${norm}`);
      }
    }
    for (const target of ctx.projCtx.targets) {
      const relPaths = collectFilesRecursively(ctx.projCtx.baseDir, target);
      for (const rel of relPaths) {
        const src = path.join(ctx.projCtx.baseDir, rel);
        const dst = path.join(filesDir, 'project', rel);
        const content = fs.readFileSync(src, 'utf8');
        atomicWriteFile(dst, content);
        const norm = rel.replace(/\\/g, '/');
        projectFiles.push(norm);
        files.push(`project/${norm}`);
      }
    }
  } else {
    for (const target of ctx.targets) {
      const relPaths = collectFilesRecursively(ctx.baseDir, target);
      for (const rel of relPaths) {
        const src = path.join(ctx.baseDir, rel);
        const dst = path.join(filesDir, rel);
        const content = fs.readFileSync(src, 'utf8');
        atomicWriteFile(dst, content);
        files.push(rel.replace(/\\/g, '/'));
      }
    }
  }

  const manifest = {
    version: 1,
    snapshotId,
    scope: ctx.scope,
    projectHash: ctx.projectHash,
    reason: String(reason || 'pre-write'),
    createdAt: now.toISOString(),
    targets: ctx.targets,
    ...(ctx.scope === 'all'
      ? {
          userTargets: ctx.userCtx.targets,
          projectTargets: ctx.projCtx.targets,
          userFiles,
          projectFiles,
        }
      : {}),
    files,
  };
  atomicWriteFile(path.join(snapDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const keep = Number.isFinite(maxSnapshots) && maxSnapshots >= 1 ? maxSnapshots : DEFAULT_MAX_SNAPSHOTS;
  const prunedCount = pruneRollingSnapshots(ctx.snapshotsRoot, keep);

  return {
    ok: true,
    snapshotId,
    scope: ctx.scope,
    projectHash: ctx.projectHash,
    snapshotDir: snapDir,
    fileCount: files.length,
    prunedCount,
    createdAt: manifest.createdAt,
  };
}

function listMemorySnapshots({ scope = 'user', projectHash = '', cwd = process.cwd(), env = process.env } = {}) {
  const ctx = resolveSnapshotScopeDir({ scope, projectHash, cwd, env });
  if (!fs.existsSync(ctx.snapshotsRoot)) return [];

  const snapshots = [];
  for (const entry of fs.readdirSync(ctx.snapshotsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const manifestPath = path.join(ctx.snapshotsRoot, entry.name, 'manifest.json');
    if (!fs.existsSync(manifestPath)) continue;
    const parsed = tryParseJson(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue;
    const manifestScope = parsed.value.scope || ctx.scope;
    const manifestProjectHash = parsed.value.projectHash || null;
    if (manifestScope !== ctx.scope) continue;
    if ((ctx.scope === 'project' || ctx.scope === 'all') && manifestProjectHash !== ctx.projectHash) {
      continue;
    }
    snapshots.push({
      snapshotId: parsed.value.snapshotId || entry.name,
      scope: manifestScope,
      projectHash: manifestProjectHash,
      reason: parsed.value.reason || '',
      createdAt: parsed.value.createdAt || '',
      fileCount: Array.isArray(parsed.value.files) ? parsed.value.files.length : 0,
      snapshotDir: path.join(ctx.snapshotsRoot, entry.name),
    });
  }

  snapshots.sort((a, b) => String(b.createdAt || b.snapshotId).localeCompare(String(a.createdAt || a.snapshotId)));
  return snapshots;
}

function rollbackMemorySnapshot(snapshotId = 'latest', {
  scope = 'user',
  projectHash = '',
  cwd = process.cwd(),
  env = process.env,
} = {}) {
  const ctx = resolveSnapshotScopeDir({ scope, projectHash, cwd, env });
  const snapshots = listMemorySnapshots({ scope: ctx.scope, projectHash: ctx.projectHash || '', cwd, env });
  if (snapshots.length === 0) {
    return { ok: false, error: `No memory snapshots found for scope "${ctx.scope}"` };
  }

  const targetSnap = (!snapshotId || snapshotId === 'latest')
    ? snapshots[0]
    : snapshots.find((s) => s.snapshotId === snapshotId || s.snapshotId.startsWith(snapshotId));

  if (!targetSnap) {
    return { ok: false, error: `Snapshot not found: ${snapshotId}` };
  }

  const manifestPath = path.join(targetSnap.snapshotDir, 'manifest.json');
  const parsed = tryParseJson(fs.readFileSync(manifestPath, 'utf8'));
  if (!parsed.ok || !parsed.value) {
    return { ok: false, error: `Corrupt snapshot manifest: ${manifestPath}` };
  }
  const manifest = parsed.value;
  const filesDir = path.join(targetSnap.snapshotDir, 'files');
  const removedFiles = [];
  const restoredFiles = [];

  const restoreScopeTargets = (baseDir, targets, snapRelFiles, backupPrefix = '') => {
    const snapFileSet = new Set((snapRelFiles || []).map((f) => f.replace(/\\/g, '/')));
    const currentFiles = [];
    for (const target of targets) {
      currentFiles.push(...collectFilesRecursively(baseDir, target).map((f) => f.replace(/\\/g, '/')));
    }
    for (const rel of currentFiles) {
      if (!snapFileSet.has(rel)) {
        const full = path.join(baseDir, rel);
        if (fs.existsSync(full)) {
          fs.unlinkSync(full);
          removedFiles.push(backupPrefix ? `${backupPrefix}/${rel}` : rel);
        }
      }
    }
    for (const rel of snapFileSet) {
      const src = backupPrefix ? path.join(filesDir, backupPrefix, rel) : path.join(filesDir, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(baseDir, rel);
      const content = fs.readFileSync(src, 'utf8');
      atomicWriteFile(dst, content);
      restoredFiles.push(backupPrefix ? `${backupPrefix}/${rel}` : rel);
    }
  };

  if (ctx.scope === 'user') {
    const userTargets = manifest.scope === 'all' ? (manifest.userTargets || ctx.targets) : (manifest.targets || ctx.targets);
    const userFiles = manifest.scope === 'all' ? (manifest.userFiles || []) : (manifest.files || []);
    const prefix = manifest.scope === 'all' ? 'user' : '';
    restoreScopeTargets(ctx.baseDir, userTargets, userFiles, prefix);
  } else if (ctx.scope === 'all' && manifest.scope === 'all') {
    if (manifest.projectHash && manifest.projectHash !== ctx.projectHash) {
      return { ok: false, error: `Snapshot ${targetSnap.snapshotId} belongs to a different project (${manifest.projectHash})` };
    }
    const userCtx = resolveSnapshotScopeDir({ scope: 'user', env });
    const projCtx = resolveSnapshotScopeDir({ scope: 'project', projectHash: ctx.projectHash, cwd, env });
    restoreScopeTargets(userCtx.baseDir, manifest.userTargets || userCtx.targets, manifest.userFiles || [], 'user');
    restoreScopeTargets(projCtx.baseDir, manifest.projectTargets || projCtx.targets, manifest.projectFiles || [], 'project');
  } else {
    if (ctx.scope === 'project' && manifest.projectHash && manifest.projectHash !== ctx.projectHash) {
      return { ok: false, error: `Snapshot ${targetSnap.snapshotId} belongs to a different project (${manifest.projectHash})` };
    }
    restoreScopeTargets(ctx.baseDir, manifest.targets || ctx.targets, manifest.files || [], '');
  }

  return {
    ok: true,
    snapshotId: targetSnap.snapshotId,
    scope: manifest.scope || ctx.scope,
    projectHash: manifest.projectHash || ctx.projectHash,
    restoredFiles,
    removedFiles,
  };
}

module.exports = {
  DEFAULT_MAX_SNAPSHOTS,
  createMemorySnapshot,
  listMemorySnapshots,
  rollbackMemorySnapshot,
};
