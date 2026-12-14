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
const { findPotentialSecrets } = require('./secrets');

function getProjectVaultDir(projectHash, env = process.env) {
  return path.join(resolveDataDir(env), 'vault', 'project', projectHash);
}

function getUserVaultDir(env = process.env) {
  return path.join(resolveDataDir(env), 'vault', 'user');
}

function readVaultEntry(filePath, expectedScope) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const { hasFrontmatter, data, body } = parseFrontmatter(raw);
  const id = sanitizeId(data.id || path.basename(filePath, '.md'));
  return {
    id,
    hasFrontmatter,
    title: String(data.title || id),
    kind: String(data.kind || 'note'),
    scope: data.scope === 'user' ? 'user' : (expectedScope || 'project'),
    projectHash: data.projectHash || null,
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    sourceHost: String(data.sourceHost || 'unknown'),
    targetHosts: Array.isArray(data.targetHosts) ? data.targetHosts.map(String) : ['all'],
    status: String(data.status || 'active'),
    acknowledgedAt: data.acknowledgedAt || null,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null,
    body: body.trim(),
    filePath,
  };
}

function collectEntriesFromDir(dirPath, scope) {
  if (!fs.existsSync(dirPath)) return [];
  const entries = [];
  for (const item of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith('.md')) continue;
    entries.push(readVaultEntry(path.join(dirPath, item.name), scope));
  }
  return entries;
}

function vaultSave(
  {
    id,
    title,
    body,
    kind = 'note',
    scope = 'project',
    tags = [],
    sourceHost = 'unknown',
    targetHosts = ['all'],
    status,
  },
  { cwd = process.cwd(), env = process.env } = {}
) {
  if (!title || typeof title !== 'string' || !title.trim()) {
    throw new Error('vaultSave requires a non-empty title');
  }
  if (typeof body !== 'string' || !body.trim()) {
    throw new Error('vaultSave requires a non-empty body');
  }
  if (scope !== 'project' && scope !== 'user') {
    throw new Error(`Invalid vault scope "${scope}": expected "project" or "user"`);
  }

  const secretFindings = findPotentialSecrets(`${title}\n${body}`);
  if (secretFindings.length > 0) {
    const summary = secretFindings.map((f) => `${f.kind}@line${f.line}`).join(', ');
    throw new Error(`SECRET_DETECTED: refused to save vault entry (${summary})`);
  }

  const identity = resolveProjectIdentity(cwd);
  const targetDir = scope === 'user'
    ? getUserVaultDir(env)
    : getProjectVaultDir(identity.projectHash, env);

  const now = new Date();
  const datePrefix = now.toISOString().slice(0, 10).replace(/-/g, '');
  const entryId = id
    ? sanitizeId(id)
    : sanitizeId(`${datePrefix}-${slugify(title, 32)}-${crypto.randomBytes(3).toString('hex')}`);

  const meta = {
    id: entryId,
    title: title.trim(),
    kind: String(kind || 'note'),
    scope,
    ...(scope === 'project' ? { projectHash: identity.projectHash, projectName: identity.projectName } : {}),
    tags: Array.isArray(tags) ? tags.map(String) : [],
    sourceHost: String(sourceHost || 'unknown'),
    targetHosts: Array.isArray(targetHosts) && targetHosts.length > 0 ? targetHosts.map(String) : ['all'],
    status: status || (kind === 'handoff' ? 'pending' : 'active'),
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };

  const filePath = path.join(targetDir, `${entryId}.md`);
  atomicWriteFile(filePath, formatFrontmatter(meta, `${body.trim()}\n`));
  return { ...meta, body: body.trim(), filePath };
}

function matchesTargetHost(entry, targetHost) {
  if (!targetHost) return true;
  const targets = entry.targetHosts || ['all'];
  return targets.includes('all') || targets.includes(targetHost);
}

function scoreEntryQuery(entry, queryLower) {
  if (!queryLower) return 1;
  const title = entry.title.toLowerCase();
  const tags = entry.tags.join(' ').toLowerCase();
  const body = entry.body.toLowerCase();
  const id = entry.id.toLowerCase();
  if (id === queryLower || title === queryLower) return 100;
  let score = 0;
  for (const token of queryLower.split(/\s+/).filter(Boolean)) {
    if (title.includes(token)) score += 10;
    else if (tags.includes(token)) score += 6;
    else if (id.includes(token) || entry.kind.toLowerCase().includes(token)) score += 4;
    else if (body.includes(token)) score += 2;
    else return 0;
  }
  return score;
}

function vaultSearch(
  query = '',
  { cwd = process.cwd(), scope = 'all', targetHost = '', kind = '', status = '', limit = 20, env = process.env } = {}
) {
  const identity = resolveProjectIdentity(cwd);
  let pool = [];
  if (scope === 'project' || scope === 'all') {
    pool = pool.concat(collectEntriesFromDir(getProjectVaultDir(identity.projectHash, env), 'project'));
  }
  if (scope === 'user' || scope === 'all') {
    pool = pool.concat(collectEntriesFromDir(getUserVaultDir(env), 'user'));
  }

  const queryLower = String(query || '').trim().toLowerCase();
  const statusFilter = typeof status === 'string' ? status.trim() : '';
  const scored = [];
  for (const entry of pool) {
    if (kind && entry.kind !== kind) continue;
    if (statusFilter && entry.status !== statusFilter) continue;
    if (!matchesTargetHost(entry, targetHost)) continue;
    const score = scoreEntryQuery(entry, queryLower);
    if (score <= 0) continue;
    scored.push({
      score,
      entry: {
        ...entry,
        snippet: entry.body.slice(0, 200),
      },
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(b.entry.updatedAt || '').localeCompare(String(a.entry.updatedAt || ''));
  });

  const cap = typeof limit === 'number' && limit > 0 ? limit : 20;
  return scored.slice(0, cap).map((item) => item.entry);
}

function vaultRead(id, { cwd = process.cwd(), env = process.env } = {}) {
  const safeId = sanitizeId(id, '');
  if (!safeId) return null;
  const identity = resolveProjectIdentity(cwd);
  const candidates = [
    { filePath: path.join(getProjectVaultDir(identity.projectHash, env), `${safeId}.md`), scope: 'project' },
    { filePath: path.join(getUserVaultDir(env), `${safeId}.md`), scope: 'user' },
  ];
  for (const c of candidates) {
    if (fs.existsSync(c.filePath)) {
      return readVaultEntry(c.filePath, c.scope);
    }
  }
  return null;
}

function formatDocsHandoffBlock({ id = '', fromHost, toHost, title, body }) {
  const now = new Date();
  const stamp = `${now.toISOString().slice(0, 10)} ${now.toISOString().slice(11, 16)}`;
  const idComment = id ? `\n<!-- handoff-id: ${id} -->` : '';
  return `## ${stamp} — ${fromHost || 'unknown'} -> ${toHost || 'all'}: ${title}${idComment}\n\n${body.trim()}\n`;
}

function markDocsHandoffsAcknowledged(projectRoot, updatedIds, nowIso) {
  if (!Array.isArray(updatedIds) || updatedIds.length === 0) return false;
  const handoffPath = path.join(projectRoot, 'docs', 'HANDOFF.md');
  if (!fs.existsSync(handoffPath)) return false;

  const raw = fs.readFileSync(handoffPath, 'utf8');
  const idSet = new Set(updatedIds);
  const parts = raw.split(/(?=^##\s+)/m);
  let changed = false;

  const updatedParts = parts.map((part) => {
    const idMatch = part.match(/<!--\s*handoff-id:\s*([a-zA-Z0-9._-]+)\s*-->/);
    if (!idMatch || !idSet.has(idMatch[1])) {
      return part;
    }
    if (/<!--\s*handoff-status:\s*acknowledged\b/i.test(part)) {
      return part;
    }
    changed = true;
    const ackComment = `<!-- handoff-status: acknowledged; acknowledged-at: ${nowIso} -->`;
    return part.replace(idMatch[0], `${idMatch[0]}\n${ackComment}`);
  });

  if (changed) {
    atomicWriteFile(handoffPath, updatedParts.join(''));
  }
  return changed;
}

function vaultHandoff(
  { fromHost, toHost, title, body, appendDocsHandoff = false },
  { cwd = process.cwd(), env = process.env } = {}
) {
  const identity = resolveProjectIdentity(cwd);
  const saved = vaultSave(
    {
      title,
      body,
      kind: 'handoff',
      scope: 'project',
      tags: ['handoff'],
      sourceHost: fromHost || 'unknown',
      targetHosts: [toHost || 'all'],
      status: 'pending',
    },
    { cwd, env }
  );

  let docsHandoffPath = null;
  if (appendDocsHandoff) {
    const docsDir = path.join(identity.projectRoot, 'docs');
    ensureDir(docsDir);
    docsHandoffPath = path.join(docsDir, 'HANDOFF.md');
    const block = formatDocsHandoffBlock({ id: saved.id, fromHost, toHost, title, body });
    const existing = fs.existsSync(docsHandoffPath) ? fs.readFileSync(docsHandoffPath, 'utf8') : '# HANDOFF\n';
    const separator = existing.endsWith('\n\n') ? '' : (existing.endsWith('\n') ? '\n' : '\n\n');
    atomicWriteFile(docsHandoffPath, `${existing}${separator}${block}`);
  }

  return { ...saved, docsHandoffPath };
}

function acknowledgeHandoffEntry(entry, nowIso) {
  const raw = fs.readFileSync(entry.filePath, 'utf8');
  const { data, body } = parseFrontmatter(raw);
  const updatedMeta = {
    ...data,
    id: data.id || entry.id,
    status: 'acknowledged',
    acknowledgedAt: nowIso,
    updatedAt: nowIso,
  };
  atomicWriteFile(entry.filePath, formatFrontmatter(updatedMeta, body));
}

function vaultAckHandoff(idOrAll, { cwd = process.cwd(), env = process.env } = {}) {
  const target = typeof idOrAll === 'string' ? idOrAll.trim() : '';
  if (!target) {
    return {
      ok: false,
      updatedCount: 0,
      updatedIds: [],
      error: 'Missing handoff id or --all',
    };
  }
  if (target !== '--all' && target !== 'all' && (target.includes('/') || target.includes('\\') || target.includes('..'))) {
    return {
      ok: false,
      updatedCount: 0,
      updatedIds: [],
      error: `Invalid handoff id "${target}": path characters are not allowed`,
    };
  }

  const identity = resolveProjectIdentity(cwd);
  const projectDir = getProjectVaultDir(identity.projectHash, env);
  const entries = collectEntriesFromDir(projectDir, 'project');
  const handoffs = entries.filter((entry) => entry.kind === 'handoff');
  const pending = handoffs.filter((entry) => entry.status === 'pending');
  const nowIso = new Date().toISOString();

  if (target === '--all' || target === 'all') {
    const updatedIds = [];
    for (const entry of pending) {
      acknowledgeHandoffEntry(entry, nowIso);
      updatedIds.push(entry.id);
    }
    markDocsHandoffsAcknowledged(identity.projectRoot, updatedIds, nowIso);
    return { ok: true, updatedCount: updatedIds.length, updatedIds };
  }

  const exactPending = pending.find((entry) => entry.id === target);
  if (exactPending) {
    acknowledgeHandoffEntry(exactPending, nowIso);
    markDocsHandoffsAcknowledged(identity.projectRoot, [exactPending.id], nowIso);
    return { ok: true, updatedCount: 1, updatedIds: [exactPending.id] };
  }

  const exactAny = entries.find((entry) => entry.id === target);
  if (exactAny) {
    if (exactAny.kind !== 'handoff') {
      return {
        ok: false,
        updatedCount: 0,
        updatedIds: [],
        error: `Vault entry "${target}" has kind "${exactAny.kind}", not "handoff"`,
      };
    }
    return {
      ok: false,
      updatedCount: 0,
      updatedIds: [],
      error: `Handoff "${target}" is already ${exactAny.status}`,
    };
  }

  const prefixMatches = pending.filter((entry) => entry.id.startsWith(target));
  if (prefixMatches.length > 1) {
    return {
      ok: false,
      updatedCount: 0,
      updatedIds: [],
      error: `Ambiguous handoff prefix "${target}" matches ${prefixMatches.length} pending handoffs: ${prefixMatches.map((m) => m.id).join(', ')}`,
    };
  }
  if (prefixMatches.length === 1) {
    const matched = prefixMatches[0];
    acknowledgeHandoffEntry(matched, nowIso);
    markDocsHandoffsAcknowledged(identity.projectRoot, [matched.id], nowIso);
    return { ok: true, updatedCount: 1, updatedIds: [matched.id] };
  }

  return {
    ok: false,
    updatedCount: 0,
    updatedIds: [],
    error: `No pending handoff found matching "${target}"`,
  };
}

function auditMarkdownDir(dirPath, scope, seenIds, issues) {
  if (!fs.existsSync(dirPath)) return 0;
  let count = 0;
  for (const item of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!item.isFile() || !item.name.endsWith('.md')) continue;
    count += 1;
    const filePath = path.join(dirPath, item.name);
    const raw = fs.readFileSync(filePath, 'utf8');
    const entry = readVaultEntry(filePath, scope);
    if (!entry.hasFrontmatter) {
      issues.push({ level: 'error', file: filePath, message: 'Missing YAML frontmatter' });
    }
    if (seenIds.has(entry.id)) {
      issues.push({ level: 'warning', file: filePath, message: `Duplicate entry id "${entry.id}"` });
    }
    seenIds.add(entry.id);
    const secrets = findPotentialSecrets(raw);
    if (secrets.length > 0) {
      issues.push({
        level: 'error',
        file: filePath,
        message: `Potential secret detected (${secrets.map((s) => `${s.kind}@line${s.line}`).join(', ')})`,
      });
    }
  }
  return count;
}

function auditObservationsFile(obsPath, issues) {
  if (!fs.existsSync(obsPath)) return;
  const lines = fs.readFileSync(obsPath, 'utf8').split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    const parsed = tryParseJson(lines[i]);
    if (!parsed.ok) {
      issues.push({ level: 'warning', file: obsPath, message: `Malformed JSONL at line ${i + 1}: ${parsed.error}` });
    }
  }
}

function vaultDoctor({ cwd = process.cwd(), env = process.env } = {}) {
  const dataDir = resolveDataDir(env);
  const identity = resolveProjectIdentity(cwd);
  const issues = [];
  const seenIds = new Set();

  const projectVaultDir = getProjectVaultDir(identity.projectHash, env);
  const userVaultDir = getUserVaultDir(env);
  const projectInstinctsDir = path.join(dataDir, 'instincts', 'projects', identity.projectHash);
  const globalInstinctsDir = path.join(dataDir, 'instincts', 'global');
  const sessionsDir = path.join(dataDir, 'sessions', identity.projectHash);

  const projectVaultCount = auditMarkdownDir(projectVaultDir, 'project', seenIds, issues);
  const userVaultCount = auditMarkdownDir(userVaultDir, 'user', seenIds, issues);
  const projectInstinctCount = auditMarkdownDir(projectInstinctsDir, 'project', new Set(), issues);
  const globalInstinctCount = auditMarkdownDir(globalInstinctsDir, 'global', new Set(), issues);
  auditObservationsFile(path.join(projectInstinctsDir, 'observations.jsonl'), issues);

  let sessionSnapshotCount = 0;
  if (fs.existsSync(sessionsDir)) {
    sessionSnapshotCount = fs.readdirSync(sessionsDir).filter((name) => name.endsWith('.md')).length;
  }

  return {
    ok: issues.every((issue) => issue.level !== 'error'),
    issues,
    stats: {
      dataDir,
      projectHash: identity.projectHash,
      projectVaultCount,
      userVaultCount,
      projectInstinctCount,
      globalInstinctCount,
      sessionSnapshotCount,
    },
  };
}

module.exports = {
  vaultSave,
  vaultSearch,
  vaultRead,
  vaultHandoff,
  vaultAckHandoff,
  vaultDoctor,
};
