'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { writeFileAtomic } = require('../../adapters/shared');

const SHARED_AGENTS_REL = ['.agents', 'skills'];

/**
 * Host skill directories whose clients natively load `~/.agents/skills` too.
 * Mirroring identical skills into both roots causes duplicate pairs inside the client.
 */
const DUAL_SCAN_HOST_ROOTS = [
  { harness: 'codex', relParts: ['.codex', 'skills'] },
  { harness: 'cursor', relParts: ['.cursor', 'skills'] },
  { harness: 'opencode', relParts: ['.opencode', 'skills'] },
  { harness: 'opencode-config', relParts: ['.config', 'opencode', 'skills'] },
  { harness: 'antigravity-legacy', relParts: ['.gemini', 'antigravity', 'skills'] },
];

const IGNORED_DIGEST_NAMES = new Set(['.curator-meta.json', '.DS_Store', '__pycache__']);
const IGNORED_DIGEST_EXTS = new Set(['.pyc', '.pyo']);

/**
 * Resolve canonical directory path, returning null when missing.
 * @param {string} targetPath
 * @returns {{ exists: boolean, broken: boolean, realPath: string }}
 */
function inspectSkillEntryPath(targetPath) {
  let lstat;
  try {
    lstat = fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return { exists: false, broken: false, realPath: '' };
    }
    throw new Error(`Failed to inspect skill entry ${targetPath}: ${err.message}`, { cause: err });
  }

  let stat = lstat;
  let realPath = targetPath;
  if (lstat.isSymbolicLink()) {
    try {
      stat = fs.statSync(targetPath);
      realPath = fs.realpathSync(targetPath);
    } catch (err) {
      if (err && err.code === 'ENOENT') {
        return { exists: true, broken: true, realPath: '' };
      }
      throw new Error(`Failed to follow skill symlink ${targetPath}: ${err.message}`, { cause: err });
    }
  } else {
    realPath = fs.realpathSync(targetPath);
  }

  if (!stat.isDirectory()) {
    return { exists: false, broken: false, realPath: '' };
  }
  return { exists: true, broken: false, realPath };
}

/**
 * Compute deterministic SHA-256 tree digest for a skill directory (ignoring curator/OS metadata).
 * @param {string} skillDir
 * @returns {{ broken: boolean, realPath: string, digest: string }}
 */
function computeSkillTreeDigest(skillDir) {
  const info = inspectSkillEntryPath(skillDir);
  if (!info.exists || info.broken) {
    return { broken: info.broken, realPath: info.realPath, digest: '' };
  }

  const hash = crypto.createHash('sha256');
  function walk(curDir, relBase) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (IGNORED_DIGEST_NAMES.has(ent.name)) continue;
      const ext = path.extname(ent.name).toLowerCase();
      if (IGNORED_DIGEST_EXTS.has(ext)) continue;

      const absPath = path.join(curDir, ent.name);
      const relPath = relBase ? `${relBase}/${ent.name}` : ent.name;
      const stat = fs.statSync(absPath);
      if (stat.isDirectory()) {
        hash.update(`D:${relPath}\n`);
        walk(absPath, relPath);
      } else if (stat.isFile()) {
        hash.update(`F:${relPath}:${stat.size}\n`);
        hash.update(fs.readFileSync(absPath));
      }
    }
  }

  walk(info.realPath, '');
  return { broken: false, realPath: info.realPath, digest: hash.digest('hex') };
}

/**
 * List visible (non-dot) skill directory names under a skills root.
 * @param {string} dirPath
 * @returns {string[]}
 */
function listVisibleSkillNames(dirPath) {
  if (!dirPath || !fs.existsSync(dirPath)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dirPath)) {
    if (!ent || ent.startsWith('.')) continue;
    const full = path.join(dirPath, ent);
    const info = inspectSkillEntryPath(full);
    if (info.exists) out.push(ent);
  }
  return out.sort();
}

/**
 * Inspect whether Skill Curator's config lists both `~/.agents/skills` and dual-scanning host dirs.
 * @param {string} homeDir
 * @param {string} sharedDir
 * @returns {{ configPath: string, exists: boolean, hasSharedDir: boolean, redundantDirs: Array<{ harness: string, path: string }>, parsed: object | null }}
 */
function inspectCuratorConfig(homeDir, sharedDir) {
  const configPath = path.join(homeDir, '.config', 'skill-curator', 'config.json');
  if (!fs.existsSync(configPath)) {
    return { configPath, exists: false, hasSharedDir: false, redundantDirs: [], parsed: null };
  }

  const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const dirs = Array.isArray(parsed && parsed.global_core_dirs) ? parsed.global_core_dirs : [];
  const norm = (p) => {
    const resolved = path.resolve(String(p || ''));
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const sharedKey = norm(sharedDir);
  const hasSharedDir = dirs.some((d) => norm(d) === sharedKey);

  const dualMap = new Map(
    DUAL_SCAN_HOST_ROOTS.map((r) => [norm(path.join(homeDir, ...r.relParts)), r.harness])
  );
  const redundantDirs = [];
  if (hasSharedDir) {
    for (const dir of dirs) {
      const key = norm(dir);
      if (dualMap.has(key)) {
        redundantDirs.push({ harness: dualMap.get(key), path: dir });
      }
    }
  }

  return { configPath, exists: true, hasSharedDir, redundantDirs, parsed };
}

/**
 * Scan for duplicate skills across shared `~/.agents/skills` and dual-scanning agent directories
 * (`~/.codex/skills`, `~/.cursor/skills`, `~/.opencode/skills`, etc.), plus redundant curator config entries.
 * @param {string} homeDir
 * @returns {object}
 */
function inspectCrossHostSkillDuplicates(homeDir) {
  const resolvedHome = path.resolve(homeDir);
  const sharedDir = path.join(resolvedHome, ...SHARED_AGENTS_REL);
  const sharedNames = listVisibleSkillNames(sharedDir);
  const sharedMap = new Map();
  for (const name of sharedNames) {
    const entryPath = path.join(sharedDir, name);
    sharedMap.set(name, { entryPath, ...computeSkillTreeDigest(entryPath) });
  }

  const duplicates = [];
  for (const root of DUAL_SCAN_HOST_ROOTS) {
    const hostDir = path.join(resolvedHome, ...root.relParts);
    for (const name of listVisibleSkillNames(hostDir)) {
      if (!sharedMap.has(name)) continue;
      const sharedInfo = sharedMap.get(name);
      const dupPath = path.join(hostDir, name);
      const dupDigest = computeSkillTreeDigest(dupPath);
      const identical = !sharedInfo.broken && !dupDigest.broken && sharedInfo.digest === dupDigest.digest;
      duplicates.push({
        name,
        harness: root.harness,
        sharedPath: sharedInfo.entryPath,
        duplicatePath: dupPath,
        identical,
        diverged: !identical && !sharedInfo.broken && !dupDigest.broken,
        broken: sharedInfo.broken || dupDigest.broken,
      });
    }
  }

  const curator = inspectCuratorConfig(resolvedHome, sharedDir);
  const identicalDuplicates = duplicates.filter((d) => d.identical);
  const divergedDuplicates = duplicates.filter((d) => !d.identical);

  return {
    ok: duplicates.length === 0 && curator.redundantDirs.length === 0,
    homeDir: resolvedHome,
    sharedDir,
    sharedCount: sharedNames.length,
    duplicates,
    identicalDuplicates,
    divergedDuplicates,
    redundantCuratorDirs: curator.redundantDirs,
    curatorConfigPath: curator.configPath,
  };
}

/**
 * Remove identical duplicate skill copies from dual-scanning host directories and prune
 * redundant dual-scan dirs from `~/.config/skill-curator/config.json`.
 * Never deletes diverged duplicates unless `force: true`.
 * @param {{ homeDir: string, apply?: boolean, force?: boolean }} options
 * @returns {object}
 */
function dedupeCrossHostSkills({ homeDir, apply = false, force = false }) {
  const report = inspectCrossHostSkillDuplicates(homeDir);
  if (!apply) {
    return {
      mode: 'dry-run',
      ...report,
      removed: [],
      skippedDiverged: report.divergedDuplicates,
      updatedCuratorConfig: false,
    };
  }

  const removed = [];
  const skippedDiverged = [];
  for (const dup of report.duplicates) {
    if (!dup.identical && !(force && !dup.broken)) {
      skippedDiverged.push(dup);
      continue;
    }
    fs.rmSync(dup.duplicatePath, { recursive: true, force: true });
    removed.push(dup);
  }

  let updatedCuratorConfig = false;
  if (report.redundantCuratorDirs.length > 0 && fs.existsSync(report.curatorConfigPath)) {
    const parsed = JSON.parse(fs.readFileSync(report.curatorConfigPath, 'utf8'));
    const removeSet = new Set(
      report.redundantCuratorDirs.map((r) => {
        const resolved = path.resolve(String(r.path || ''));
        return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      })
    );
    const nextDirs = (parsed.global_core_dirs || []).filter((d) => {
      const resolved = path.resolve(String(d || ''));
      const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
      return !removeSet.has(key);
    });
    const nextConfig = { ...parsed, global_core_dirs: nextDirs };
    writeFileAtomic(report.curatorConfigPath, `${JSON.stringify(nextConfig, null, 2)}\n`);
    updatedCuratorConfig = true;
  }

  const remaining = inspectCrossHostSkillDuplicates(homeDir);
  return {
    mode: 'apply',
    removed,
    skippedDiverged,
    updatedCuratorConfig,
    curatorConfigPath: report.curatorConfigPath,
    remaining,
    ok: remaining.ok,
  };
}

module.exports = {
  SHARED_AGENTS_REL,
  DUAL_SCAN_HOST_ROOTS,
  computeSkillTreeDigest,
  listVisibleSkillNames,
  inspectCrossHostSkillDuplicates,
  dedupeCrossHostSkills,
};
