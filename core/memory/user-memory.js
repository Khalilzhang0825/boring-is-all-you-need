'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  resolveDataDir,
  resolveProjectIdentity,
  ensureDir,
  atomicWriteFile,
  sanitizeId,
  slugify,
  tryParseJson,
  parseFrontmatter,
  formatFrontmatter,
} = require('./paths');
const { redactAndTruncate } = require('./secrets');

const DEFAULT_MAX_TITLE_CHARS = 160;
const DEFAULT_MAX_BODY_CHARS = 4000;

function getUserMemoryDir(env = process.env) {
  return path.join(resolveDataDir(env), 'user');
}

function getUserEntriesDir(env = process.env) {
  return path.join(getUserMemoryDir(env), 'entries');
}

function getProjectMemoryDir(projectHash, env = process.env) {
  return path.join(resolveDataDir(env), 'projects', sanitizeId(projectHash, 'project'));
}

function getProjectEntriesDir(projectHash, env = process.env) {
  return path.join(getProjectMemoryDir(projectHash, env), 'entries');
}

function getProjectDigestsDir(projectHash, env = process.env) {
  return path.join(getProjectMemoryDir(projectHash, env), 'digests');
}

function getProjectMetaPath(projectHash, env = process.env) {
  return path.join(getProjectMemoryDir(projectHash, env), 'project-meta.json');
}

function recordProjectMeta(identity, env = process.env) {
  if (!identity || !identity.projectHash || !identity.projectRoot) return null;
  const metaPath = getProjectMetaPath(identity.projectHash, env);
  const payload = {
    version: 1,
    projectHash: identity.projectHash,
    projectName: identity.projectName || path.basename(identity.projectRoot),
    projectRoot: identity.projectRoot,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(metaPath, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

function readProjectMeta(projectHash, env = process.env) {
  if (!projectHash) return null;
  const metaPath = getProjectMetaPath(projectHash, env);
  if (!fs.existsSync(metaPath)) return null;
  const parsed = tryParseJson(fs.readFileSync(metaPath, 'utf8'));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') return null;
  return parsed.value;
}

function getLegacyProjectVaultDir(projectHash, env = process.env) {
  return path.join(resolveDataDir(env), 'vault', 'project', sanitizeId(projectHash, 'project'));
}

function getLegacyUserVaultDir(env = process.env) {
  return path.join(resolveDataDir(env), 'vault', 'user');
}

function parseEntryFile(filePath, { defaultScope = 'project', legacy = false, defaultKind = 'note' } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const { hasFrontmatter, data, body } = parseFrontmatter(raw);
  const id = sanitizeId(data.id || path.basename(filePath, '.md'));
  const scope = data.scope === 'user' || data.scope === 'global' ? 'user' : (data.scope === 'project' ? 'project' : defaultScope);
  const versionNum = Number(data.version);
  return {
    id,
    hasFrontmatter,
    title: String(data.title || id),
    body: body.trim(),
    scope,
    kind: String(data.kind || defaultKind),
    category: String(data.category || (scope === 'user' ? 'preference' : 'fact')),
    projectHash: data.projectHash || null,
    projectName: data.projectName || null,
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    sourceHost: String(data.sourceHost || 'unknown'),
    targetHosts: Array.isArray(data.targetHosts) && data.targetHosts.length > 0 ? data.targetHosts.map(String) : ['all'],
    status: String(data.status || 'active'),
    pinned: Boolean(data.pinned) || (Array.isArray(data.tags) && data.tags.some((t) => String(t).toLowerCase() === 'pinned')),
    source: String(data.source || (legacy ? 'legacy-vault' : 'explicit')),
    origin: data.origin ? String(data.origin) : '',
    readOnlyRef: Boolean(data.readOnlyRef),
    importHash: data.importHash ? String(data.importHash) : '',
    conflictKey: data.conflictKey ? String(data.conflictKey) : '',
    promotionCandidateKey: data.promotionCandidateKey ? String(data.promotionCandidateKey) : '',
    supersedes: Array.isArray(data.supersedes) ? data.supersedes.map(String) : [],
    supersededBy: data.supersededBy ? String(data.supersededBy) : null,
    archivedAt: data.archivedAt || null,
    archivedReason: data.archivedReason || null,
    version: Number.isFinite(versionNum) && versionNum >= 1 ? versionNum : 1,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null,
    legacy: Boolean(legacy),
    filePath,
  };
}

function readEntriesInDir(dirPath, options) {
  if (!fs.existsSync(dirPath)) return [];
  const entries = [];
  for (const item of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith('.md')) continue;
    entries.push(parseEntryFile(path.join(dirPath, item.name), options));
  }
  return entries;
}

function serializeEntry(meta, body) {
  const cleanMeta = {};
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v) && v.length === 0 && k !== 'tags' && k !== 'targetHosts') continue;
    cleanMeta[k] = v;
  }
  return formatFrontmatter(cleanMeta, `${String(body || '').trim()}\n`);
}

function deriveTitleFromBody(body) {
  const firstLine = String(body || '').trim().split(/\r?\n/)[0] || 'Memory Note';
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

function rememberMemory(input, { cwd = process.cwd(), env = process.env } = {}) {
  const opts = typeof input === 'string' ? { body: input } : (input || {});
  const rawBody = String(opts.body || opts.text || opts.content || '').trim();
  const rawTitle = String(opts.title || '').trim() || deriveTitleFromBody(rawBody);

  if (!rawBody) {
    throw new Error('rememberMemory requires non-empty text/body');
  }

  const maxTitleChars = Number.isFinite(opts.maxTitleChars) && opts.maxTitleChars > 0
    ? opts.maxTitleChars
    : DEFAULT_MAX_TITLE_CHARS;
  const maxBodyChars = Number.isFinite(opts.maxBodyChars) && opts.maxBodyChars > 0
    ? opts.maxBodyChars
    : DEFAULT_MAX_BODY_CHARS;

  // Always redact single-line and multi-line secrets BEFORE truncating.
  const safeTitle = redactAndTruncate(rawTitle, maxTitleChars);
  let safeBody = redactAndTruncate(rawBody, maxBodyChars);
  const { READONLY_MEMORY_BEGIN, READONLY_MEMORY_END } = require('./recall');
  if (
    rawBody.includes(READONLY_MEMORY_BEGIN) &&
    rawBody.includes(READONLY_MEMORY_END) &&
    !safeBody.includes(READONLY_MEMORY_END)
  ) {
    const suffix = `\n...[truncated]\n${READONLY_MEMORY_END}`;
    const room = Math.max(0, maxBodyChars - suffix.length);
    safeBody = `${safeBody.slice(0, room).trimEnd()}${suffix}`;
  }

  const rawScope = String(opts.scope || 'project').trim().toLowerCase();
  const {
    classifyMemoryScope,
    extractConflictSignals,
    computePromotionCandidateKey,
  } = require('./classify');

  let scope = rawScope === 'global' ? 'user' : rawScope;
  let classification = null;
  if (scope === 'auto') {
    classification = classifyMemoryScope({
      title: safeTitle,
      body: safeBody,
      category: opts.category,
      conflictKey: opts.conflictKey,
    });
    scope = classification.scope;
  }
  if (scope !== 'user' && scope !== 'project') {
    throw new Error(`Invalid memory scope "${opts.scope}": expected "user", "project", or "auto"`);
  }

  const combinedText = `${safeTitle}\n${safeBody}`;
  const conflictSignals = extractConflictSignals(combinedText, opts.conflictKey || '');
  const resolvedConflictKey = opts.conflictKey
    || (classification && classification.conflictKey)
    || (conflictSignals[0] ? conflictSignals[0].topic : '');
  const resolvedCandidateKey = opts.promotionCandidateKey
    || (classification && classification.promotionCandidateKey)
    || computePromotionCandidateKey(safeBody);

  const identity = resolveProjectIdentity(cwd);
  const targetDir = scope === 'user'
    ? getUserEntriesDir(env)
    : getProjectEntriesDir(identity.projectHash, env);

  const now = new Date();
  const datePrefix = now.toISOString().slice(0, 10).replace(/-/g, '');
  const entryId = opts.id
    ? sanitizeId(opts.id)
    : sanitizeId(`${scope === 'user' ? 'usr' : 'prj'}-${datePrefix}-${slugify(safeTitle, 28)}-${crypto.randomBytes(3).toString('hex')}`);

  const filePath = path.join(targetDir, `${entryId}.md`);
  const existing = fs.existsSync(filePath)
    ? parseEntryFile(filePath, { defaultScope: scope })
    : null;

  const effectiveSource = String(opts.source || 'explicit');
  const isExplicitSource = effectiveSource === 'explicit' || effectiveSource === 'user';
  const isPinned = opts.pinned !== undefined
    ? Boolean(opts.pinned)
    : isExplicitSource;

  // Non-explicit sources (distill, codex-import, etc.) must NEVER overwrite or archive existing Pinned Memory.
  if (!isExplicitSource && opts.allowPinnedOverride !== true) {
    if (existing && existing.pinned) {
      return { ...existing, protectedPinned: true };
    }
    const normTitle = safeTitle.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
    if (normTitle) {
      const activeInScope = listMemoryEntries({
        cwd,
        scope,
        status: 'active',
        includeLegacyVault: true,
        includeDigests: false,
        env,
      });
      const pinnedCollision = activeInScope.find(
        (e) => e.pinned && e.title.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim() === normTitle
      );
      if (pinnedCollision) {
        return { ...pinnedCollision, protectedPinned: true };
      }
    }
  }

  // Only explicit user-authored writes may auto-supersede contradicting active entries in the same scope.
  const supersededIds = Array.isArray(opts.supersedes) ? opts.supersedes.map(String) : [];
  if (isExplicitSource && resolvedConflictKey && conflictSignals.length > 0) {
    const newValue = conflictSignals.find((s) => s.topic === resolvedConflictKey)?.value || '';
    const activeInScope = listMemoryEntries({
      cwd,
      scope,
      status: 'active',
      includeLegacyVault: false,
      includeDigests: false,
      env,
    });
    for (const prev of activeInScope) {
      if (prev.id === entryId) continue;
      const prevSignals = extractConflictSignals(`${prev.title}\n${prev.body}`, prev.conflictKey || '');
      const prevMatch = prevSignals.find((s) => s.topic === resolvedConflictKey);
      if (prevMatch && newValue && prevMatch.value !== newValue) {
        archiveEntry(prev, {
          reason: `Superseded by ${entryId} (${resolvedConflictKey}: ${prevMatch.value} -> ${newValue})`,
          supersededBy: entryId,
          cwd,
          env,
        });
        if (!supersededIds.includes(prev.id)) {
          supersededIds.push(prev.id);
        }
      }
    }
  }

  const meta = {
    id: entryId,
    title: safeTitle,
    scope,
    kind: String(opts.kind || (scope === 'user' ? 'preference' : 'note')),
    category: String(opts.category || (classification && classification.category) || (scope === 'user' ? 'preference' : 'fact')),
    ...(scope === 'project'
      ? { projectHash: identity.projectHash, projectName: identity.projectName }
      : {}),
    tags: Array.isArray(opts.tags) ? opts.tags.map((t) => redactAndTruncate(String(t), 48)) : [],
    sourceHost: String(opts.sourceHost || 'cli'),
    targetHosts: Array.isArray(opts.targetHosts) && opts.targetHosts.length > 0
      ? opts.targetHosts.map(String)
      : ['all'],
    status: String(opts.status || 'active'),
    pinned: isPinned,
    source: String(opts.source || 'explicit'),
    ...(opts.origin ? { origin: String(opts.origin) } : {}),
    ...(opts.readOnlyRef ? { readOnlyRef: true } : {}),
    ...(opts.importHash ? { importHash: String(opts.importHash) } : {}),
    conflictKey: resolvedConflictKey || undefined,
    promotionCandidateKey: resolvedCandidateKey || undefined,
    supersedes: supersededIds.length > 0 ? supersededIds : undefined,
    version: existing ? existing.version + 1 : 1,
    createdAt: existing?.createdAt || now.toISOString(),
    updatedAt: now.toISOString(),
  };

  atomicWriteFile(filePath, serializeEntry(meta, safeBody));
  if (scope === 'project') {
    recordProjectMeta(identity, env);
  }
  return {
    ...meta,
    supersedes: supersededIds,
    conflictKey: resolvedConflictKey,
    promotionCandidateKey: resolvedCandidateKey,
    supersededBy: null,
    archivedAt: null,
    archivedReason: null,
    legacy: false,
    classification,
    body: safeBody,
    filePath,
  };
}

function listMemoryEntries({
  cwd = process.cwd(),
  projectHash = '',
  scope = 'all',
  status = 'active',
  includeArchived = false,
  includeLegacyVault = true,
  includeDigests = true,
  kind = '',
  category = '',
  env = process.env,
} = {}) {
  const normalizedScope = scope === 'global' ? 'user' : scope;
  const effectiveHash = projectHash || resolveProjectIdentity(cwd).projectHash;

  const rawEntries = [];
  if (normalizedScope === 'project' || normalizedScope === 'all') {
    rawEntries.push(...readEntriesInDir(getProjectEntriesDir(effectiveHash, env), { defaultScope: 'project' }));
    if (includeDigests) {
      rawEntries.push(...readEntriesInDir(getProjectDigestsDir(effectiveHash, env), {
        defaultScope: 'project',
        defaultKind: 'session-digest',
      }));
    }
    if (includeLegacyVault) {
      rawEntries.push(...readEntriesInDir(getLegacyProjectVaultDir(effectiveHash, env), {
        defaultScope: 'project',
        legacy: true,
      }));
    }
  }
  if (normalizedScope === 'user' || normalizedScope === 'all') {
    rawEntries.push(...readEntriesInDir(getUserEntriesDir(env), { defaultScope: 'user' }));
    if (includeLegacyVault) {
      rawEntries.push(...readEntriesInDir(getLegacyUserVaultDir(env), {
        defaultScope: 'user',
        legacy: true,
      }));
    }
  }

  // Deduplicate by id (prefer v5 entry over legacy vault if same id exists).
  const byId = new Map();
  for (const entry of rawEntries) {
    const prev = byId.get(entry.id);
    if (!prev || (prev.legacy && !entry.legacy)) {
      byId.set(entry.id, entry);
    }
  }

  let results = Array.from(byId.values());
  if (!includeArchived && status && status !== 'all') {
    if (status === 'active') {
      results = results.filter((e) => e.status !== 'archived' && e.status !== 'forgotten' && e.status !== 'superseded');
    } else {
      results = results.filter((e) => e.status === status);
    }
  }
  if (kind) {
    results = results.filter((e) => e.kind === kind);
  }
  if (category) {
    results = results.filter((e) => e.category === category);
  }

  results.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
  return results;
}

function readMemoryEntry(id, { cwd = process.cwd(), projectHash = '', env = process.env } = {}) {
  const safeId = sanitizeId(id, '');
  if (!safeId) return null;
  const effectiveHash = projectHash || resolveProjectIdentity(cwd).projectHash;
  const candidates = [
    { filePath: path.join(getProjectEntriesDir(effectiveHash, env), `${safeId}.md`), opts: { defaultScope: 'project' } },
    { filePath: path.join(getProjectDigestsDir(effectiveHash, env), `${safeId}.md`), opts: { defaultScope: 'project', defaultKind: 'session-digest' } },
    { filePath: path.join(getUserEntriesDir(env), `${safeId}.md`), opts: { defaultScope: 'user' } },
    { filePath: path.join(getLegacyProjectVaultDir(effectiveHash, env), `${safeId}.md`), opts: { defaultScope: 'project', legacy: true } },
    { filePath: path.join(getLegacyUserVaultDir(env), `${safeId}.md`), opts: { defaultScope: 'user', legacy: true } },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.filePath)) {
      return parseEntryFile(c.filePath, c.opts);
    }
  }
  return null;
}

function updateMemoryEntry(id, patch = {}, { cwd = process.cwd(), projectHash = '', env = process.env } = {}) {
  const existing = readMemoryEntry(id, { cwd, projectHash, env });
  if (!existing) {
    throw new Error(`Memory entry not found: ${id}`);
  }
  if (existing.legacy) {
    throw new Error(`Cannot mutate legacy v4.1 vault entry "${id}" directly; create a v5 override or archive it via forgetMemory`);
  }
  const now = new Date().toISOString();
  const nextTitle = patch.title !== undefined
    ? redactAndTruncate(String(patch.title), DEFAULT_MAX_TITLE_CHARS)
    : existing.title;
  const nextBody = patch.body !== undefined
    ? redactAndTruncate(String(patch.body), DEFAULT_MAX_BODY_CHARS)
    : existing.body;

  const meta = {
    id: existing.id,
    title: nextTitle,
    scope: existing.scope,
    kind: patch.kind !== undefined ? String(patch.kind) : existing.kind,
    category: patch.category !== undefined ? String(patch.category) : existing.category,
    ...(existing.projectHash ? { projectHash: existing.projectHash } : {}),
    ...(existing.projectName ? { projectName: existing.projectName } : {}),
    tags: Array.isArray(patch.tags) ? patch.tags.map(String) : existing.tags,
    sourceHost: patch.sourceHost !== undefined ? String(patch.sourceHost) : existing.sourceHost,
    targetHosts: Array.isArray(patch.targetHosts) ? patch.targetHosts.map(String) : existing.targetHosts,
    status: patch.status !== undefined ? String(patch.status) : existing.status,
    pinned: patch.pinned !== undefined ? Boolean(patch.pinned) : true,
    source: patch.source !== undefined ? String(patch.source) : existing.source,
    conflictKey: patch.conflictKey !== undefined ? String(patch.conflictKey) : existing.conflictKey,
    promotionCandidateKey: patch.promotionCandidateKey !== undefined
      ? String(patch.promotionCandidateKey)
      : existing.promotionCandidateKey,
    supersedes: Array.isArray(patch.supersedes) ? patch.supersedes.map(String) : existing.supersedes,
    supersededBy: patch.supersededBy !== undefined ? patch.supersededBy : existing.supersededBy,
    archivedAt: patch.archivedAt !== undefined ? patch.archivedAt : existing.archivedAt,
    archivedReason: patch.archivedReason !== undefined
      ? redactAndTruncate(String(patch.archivedReason), 200)
      : existing.archivedReason,
    version: existing.version + 1,
    createdAt: existing.createdAt || now,
    updatedAt: now,
  };

  atomicWriteFile(existing.filePath, serializeEntry(meta, nextBody));
  return { ...existing, ...meta, body: nextBody };
}

function archiveEntry(entry, { deleteFile = false, reason = 'Forgotten by user', supersededBy = null, cwd = process.cwd(), env = process.env } = {}) {
  const now = new Date().toISOString();
  const safeReason = redactAndTruncate(reason, 200);

  // For legacy v4.1 vault entries, never mutate the v4.1 file: write an archived tombstone in v5 tier!
  if (entry.legacy) {
    const identity = resolveProjectIdentity(cwd);
    const targetDir = entry.scope === 'user'
      ? getUserEntriesDir(env)
      : getProjectEntriesDir(entry.projectHash || identity.projectHash, env);
    const tombstonePath = path.join(targetDir, `${entry.id}.md`);
    const meta = {
      id: entry.id,
      title: entry.title,
      scope: entry.scope,
      kind: entry.kind,
      category: entry.category,
      ...(entry.scope === 'project' ? { projectHash: entry.projectHash || identity.projectHash } : {}),
      tags: entry.tags,
      sourceHost: entry.sourceHost,
      targetHosts: entry.targetHosts,
      status: 'archived',
      pinned: false,
      source: 'legacy-tombstone',
      supersededBy: supersededBy || undefined,
      archivedAt: now,
      archivedReason: safeReason,
      version: entry.version + 1,
      createdAt: entry.createdAt || now,
      updatedAt: now,
    };
    atomicWriteFile(tombstonePath, serializeEntry(meta, entry.body));
    return { id: entry.id, action: 'archived', filePath: tombstonePath };
  }

  if (deleteFile) {
    if (fs.existsSync(entry.filePath)) {
      fs.unlinkSync(entry.filePath);
    }
    return { id: entry.id, action: 'deleted', filePath: entry.filePath };
  }

  const updated = updateMemoryEntry(
    entry.id,
    {
      status: 'archived',
      pinned: entry.pinned,
      supersededBy: supersededBy || entry.supersededBy,
      archivedAt: now,
      archivedReason: safeReason,
    },
    { cwd, projectHash: entry.projectHash || '', env }
  );
  return { id: updated.id, action: 'archived', filePath: updated.filePath };
}

function forgetMemory(idOrQuery, {
  cwd = process.cwd(),
  scope = 'all',
  deleteFile = false,
  reason = 'Forgotten by user',
  env = process.env,
} = {}) {
  const target = String(idOrQuery || '').trim();
  if (!target) {
    return { ok: false, forgottenIds: [], archivedCount: 0, error: 'Missing memory id or query to forget' };
  }

  const active = listMemoryEntries({ cwd, scope, status: 'active', env });

  // 1. Exact ID match
  const exact = active.find((e) => e.id === target);
  if (exact) {
    const res = archiveEntry(exact, { deleteFile, reason, cwd, env });
    return { ok: true, forgottenIds: [res.id], archivedCount: 1, actions: [res] };
  }

  // 2. Unique ID prefix match
  const prefixMatches = active.filter((e) => e.id.startsWith(target));
  if (prefixMatches.length === 1) {
    const res = archiveEntry(prefixMatches[0], { deleteFile, reason, cwd, env });
    return { ok: true, forgottenIds: [res.id], archivedCount: 1, actions: [res] };
  }

  // 3. Substring match on title/body (case-insensitive)
  const needle = target.toLowerCase();
  const textMatches = active.filter(
    (e) => e.title.toLowerCase().includes(needle) || e.body.toLowerCase().includes(needle)
  );
  if (textMatches.length === 0) {
    return { ok: false, forgottenIds: [], archivedCount: 0, error: `No active memory found matching "${target}"` };
  }

  const actions = textMatches.map((entry) => archiveEntry(entry, { deleteFile, reason, cwd, env }));
  return {
    ok: true,
    forgottenIds: actions.map((a) => a.id),
    archivedCount: actions.length,
    actions,
  };
}

function initTwoTierStorage({ cwd = process.cwd(), env = process.env } = {}) {
  const dataDir = resolveDataDir(env);
  const identity = resolveProjectIdentity(cwd);
  const dirs = [
    path.join(dataDir, 'sessions'),
    path.join(dataDir, 'vault'),
    path.join(dataDir, 'instincts'),
    path.join(dataDir, 'runtime'),
    getUserMemoryDir(env),
    getUserEntriesDir(env),
    path.join(getUserMemoryDir(env), 'snapshots'),
    getProjectMemoryDir(identity.projectHash, env),
    getProjectEntriesDir(identity.projectHash, env),
    getProjectDigestsDir(identity.projectHash, env),
    path.join(getProjectMemoryDir(identity.projectHash, env), 'snapshots'),
  ];
  for (const dir of dirs) {
    ensureDir(dir);
  }
  recordProjectMeta(identity, env);
  return {
    dataDir,
    userMemoryDir: getUserMemoryDir(env),
    projectMemoryDir: getProjectMemoryDir(identity.projectHash, env),
    projectHash: identity.projectHash,
  };
}

module.exports = {
  getUserMemoryDir,
  getUserEntriesDir,
  getProjectMemoryDir,
  getProjectEntriesDir,
  getProjectDigestsDir,
  getProjectMetaPath,
  recordProjectMeta,
  readProjectMeta,
  parseEntryFile,
  serializeEntry,
  rememberMemory,
  forgetMemory,
  archiveEntry,
  listMemoryEntries,
  readMemoryEntry,
  updateMemoryEntry,
  initTwoTierStorage,
};
