'use strict';

const path = require('node:path');
const crypto = require('node:crypto');
const {
  resolveDataDir,
  resolveProjectIdentity,
  atomicWriteFile,
  sanitizeId,
  slugify,
  tryParseJson,
  formatFrontmatter,
} = require('./paths');
const { findPotentialSecrets, findSecretsInValue, redactPotentialSecrets } = require('./secrets');
const { isPrivateWorkspace } = require('./private-workspace');
const classifyMod = require('./classify');
const snapshotsMod = require('./snapshots');
const userMemMod = require('./user-memory');
const distillMod = require('./distill');
const activityMapMod = require('./activity-map');
const recallMod = require('./recall');

const READONLY_BOUNDARY_BEGIN = recallMod.READONLY_MEMORY_BEGIN;
const READONLY_BOUNDARY_END = recallMod.READONLY_MEMORY_END;
const MEMORY_SUMMARY_MAX_CHARS = activityMapMod.USER_MEMORY_MAX_CHARS;

function resolvePhase2Pipeline(options = {}) {
  if (options && options.pipeline && typeof options.pipeline === 'object') {
    return options.pipeline;
  }
  return { classifyMod, snapshotsMod, userMemMod, distillMod, activityMapMod, recallMod };
}

function redactSecretsStrict(text) {
  if (!text || typeof text !== 'string') return { text: '', redactedCount: 0, findings: [] };
  const findings = findPotentialSecrets(text);
  return { text: redactPotentialSecrets(text), redactedCount: findings.length, findings };
}

function isStrictlyWrappedReadOnly(text) {
  if (!text.startsWith(READONLY_BOUNDARY_BEGIN) || !text.endsWith(READONLY_BOUNDARY_END)) {
    return false;
  }
  const inner = text.slice(READONLY_BOUNDARY_BEGIN.length, text.length - READONLY_BOUNDARY_END.length);
  if (
    /---\s*(?:BEGIN|END)\s+READ-ONLY\s+MEMORY\s+DATA/i.test(inner)
    || inner.includes(READONLY_BOUNDARY_BEGIN)
    || inner.includes(READONLY_BOUNDARY_END)
  ) {
    return false;
  }
  return true;
}

function wrapReadOnlyReference(body, meta = {}, options = {}) {
  const trimmed = String(body || '').trim();
  if (!trimmed) return '';
  if (isStrictlyWrappedReadOnly(trimmed)) return trimmed;
  const resolved = resolvePhase2Pipeline(options);
  const wrapFn = typeof resolved.wrapReadOnlyMemory === 'function' ? resolved.wrapReadOnlyMemory : recallMod.wrapReadOnlyMemory;
  const safeTrimmed = recallMod.sanitizeReadOnlyBoundaryContent(trimmed);
  return wrapFn(safeTrimmed, {
    label: meta.origin || 'readonly-memory',
    sourceIds: meta.sourceIds || (meta.origin ? [meta.origin] : []),
  });
}

function classifyEntryScope(entry, options = {}) {
  const p = resolvePhase2Pipeline(options);
  const fn = (typeof p.classifyMemoryScope === 'function' && p.classifyMemoryScope)
    || (typeof p.classifyScope === 'function' && p.classifyScope)
    || classifyMod.classifyMemoryScope;
  const res = fn(entry, options);
  return typeof res === 'string' ? { scope: res, reason: 'phase2-classify' } : res;
}

function createPreWriteSnapshot({ cwd = process.cwd(), env = process.env, reason = 'memory-write', scope = 'all', pipeline } = {}) {
  const p = resolvePhase2Pipeline({ pipeline });
  const { projectHash } = resolveProjectIdentity(cwd);
  const fn = (typeof p.createMemorySnapshot === 'function' && p.createMemorySnapshot)
    || (typeof p.createSnapshot === 'function' && p.createSnapshot)
    || snapshotsMod.createMemorySnapshot;
  const res = fn({ scope, projectHash, cwd, reason, env });
  return {
    ...res,
    ok: res && res.ok !== false,
    snapshotId: res ? res.snapshotId : null,
    snapshotPath: res ? (res.snapshotPath || res.snapshotDir || null) : null,
    snapshotDir: res ? (res.snapshotDir || res.snapshotPath || null) : null,
  };
}

function listPreWriteSnapshots({ cwd = process.cwd(), env = process.env, scope = 'all', pipeline } = {}) {
  const p = resolvePhase2Pipeline({ pipeline });
  const fn = (typeof p.listSnapshots === 'function' && p.listSnapshots)
    || (typeof p.listMemorySnapshots === 'function' && p.listMemorySnapshots)
    || snapshotsMod.listMemorySnapshots;
  return fn({ scope, cwd, env });
}

function rollbackPreWriteSnapshot(snapshotId = '', { cwd = process.cwd(), env = process.env, scope = 'all', pipeline } = {}) {
  const p = resolvePhase2Pipeline({ pipeline });
  const { projectHash } = resolveProjectIdentity(cwd);
  const fn = (typeof p.rollbackMemorySnapshot === 'function' && p.rollbackMemorySnapshot)
    || (typeof p.rollbackSnapshot === 'function' && p.rollbackSnapshot)
    || snapshotsMod.rollbackMemorySnapshot;
  const res = fn(snapshotId || 'latest', { scope, projectHash, cwd, env });
  if (!res || typeof res !== 'object') return res;
  return {
    ...res,
    restoredFiles: Array.isArray(res.restoredFiles) ? res.restoredFiles.length : (Number(res.restoredFiles) || 0),
    removedFiles: Array.isArray(res.removedFiles) ? res.removedFiles.length : (Number(res.removedFiles) || 0),
    ...(Array.isArray(res.restoredFiles) ? { restoredFilePaths: res.restoredFiles } : {}),
    ...(Array.isArray(res.removedFiles) ? { removedFilePaths: res.removedFiles } : {}),
  };
}

function isPinnedEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.pinned === true || entry.pinned === 'true') return true;
  if (Array.isArray(entry.tags) && entry.tags.some((t) => String(t).toLowerCase() === 'pinned')) return true;
  const origin = String(entry.origin || '').toLowerCase();
  return origin === 'manual' || origin === 'user-pinned' || origin === 'pinned';
}

function normalizeTitleKey(title) {
  return String(title || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
}

function writeVaultEntryAtomic(entry, { cwd = process.cwd(), env = process.env } = {}) {
  const identity = resolveProjectIdentity(cwd);
  const scope = entry.scope === 'user' ? 'user' : 'project';
  const targetDir = scope === 'user'
    ? path.join(resolveDataDir(env), 'vault', 'user')
    : path.join(resolveDataDir(env), 'vault', 'project', identity.projectHash);
  const now = new Date();
  const entryId = entry.id
    ? sanitizeId(entry.id)
    : sanitizeId(`${now.toISOString().slice(0, 10).replace(/-/g, '')}-${slugify(entry.title, 32)}-${crypto.randomBytes(3).toString('hex')}`);
  const meta = {
    id: entryId,
    title: String(entry.title).trim(),
    kind: String(entry.kind || 'note'),
    scope,
    ...(scope === 'project' ? { projectHash: identity.projectHash, projectName: identity.projectName } : {}),
    tags: Array.isArray(entry.tags) ? Array.from(new Set(entry.tags.map(String))) : [],
    sourceHost: String(entry.sourceHost || 'harness'),
    targetHosts: Array.isArray(entry.targetHosts) && entry.targetHosts.length > 0 ? entry.targetHosts.map(String) : ['all'],
    status: String(entry.status || 'active'),
    ...(entry.pinned ? { pinned: true } : {}),
    ...(entry.readOnlyRef ? { readOnlyRef: true } : {}),
    ...(entry.origin ? { origin: String(entry.origin) } : {}),
    ...(entry.importHash ? { importHash: String(entry.importHash) } : {}),
    createdAt: entry.createdAt || now.toISOString(),
    updatedAt: now.toISOString(),
  };
  const filePath = path.join(targetDir, `${entryId}.md`);
  atomicWriteFile(filePath, formatFrontmatter(meta, `${String(entry.body || '').trim()}\n`));
  return { ...meta, body: String(entry.body || '').trim(), filePath };
}

function parseStructuredJsonOutput(rawOutput) {
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) return { ok: true, value: rawOutput };
  if (typeof rawOutput !== 'string' || !rawOutput.trim()) return { ok: false, error: 'Empty distillation output' };
  const trimmed = rawOutput.trim();
  const direct = tryParseJson(trimmed);
  if (direct.ok && direct.value && typeof direct.value === 'object' && !Array.isArray(direct.value)) return { ok: true, value: direct.value };
  const fence = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(trimmed);
  if (fence) {
    const fenced = tryParseJson(fence[1].trim());
    if (fenced.ok && fenced.value && typeof fenced.value === 'object' && !Array.isArray(fenced.value)) return { ok: true, value: fenced.value };
  }
  return { ok: false, error: `Invalid JSON distillation output: ${direct.error || 'not an object'}` };
}

function packageDistillationInput({ cwd = process.cwd(), env = process.env, maxSessions, pipeline } = {}) {
  const identity = resolveProjectIdentity(cwd);
  if (isPrivateWorkspace(cwd, { env, projectHash: identity.projectHash }).isPrivate) {
    return { skipped: true, reason: 'private-workspace', hasPending: false, pendingCount: 0, pendingSessions: [], packagedSessions: [], packagedSnapshotFiles: [], projectIdentity: identity, queueFingerprint: '', promptText: '' };
  }
  const p = resolvePhase2Pipeline({ pipeline });
  if (typeof p.packageDistillationInput === 'function') {
    const raw = p.packageDistillationInput({ cwd, maxSessions, env }) || {};
    const sessions = Array.isArray(raw.pendingSessions) ? raw.pendingSessions : (Array.isArray(raw.sessions) ? raw.sessions : []);
    const pendingCount = Number.isFinite(raw.pendingCount) ? raw.pendingCount : sessions.length;
    const ids = sessions.map((s) => (typeof s === 'string' ? s : (s.id || s.sessionId || s.filePath || ''))).filter(Boolean);
    return {
      ...raw,
      hasPending: typeof raw.hasPending === 'boolean' ? raw.hasPending : pendingCount > 0,
      pendingCount,
      pendingSessions: sessions,
      packagedSessions: Array.isArray(raw.packagedSessions) ? raw.packagedSessions : [],
      packagedSnapshotFiles: Array.isArray(raw.packagedSnapshotFiles) ? raw.packagedSnapshotFiles : [],
      projectIdentity: raw.projectIdentity || identity,
      queueFingerprint: raw.queueFingerprint || crypto.createHash('sha256').update(ids.join('|')).digest('hex').slice(0, 16),
      promptText: raw.promptText || raw.prompt || JSON.stringify(raw, null, 2),
    };
  }
  const pack = distillMod.packageDistillationInput({ cwd, maxSessions, includeSnapshotFiles: true, env });
  const pendingSessions = [];
  const seen = new Set();
  for (const s of pack.sessions || []) {
    const key = `${s.projectHash}::${s.sessionId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    pendingSessions.push({ id: s.sessionId, sessionId: s.sessionId, projectHash: s.projectHash, content: redactPotentialSecrets(JSON.stringify(s, null, 2)).slice(0, 4000) });
  }
  for (const sf of pack.snapshotSessions || []) {
    if (seen.has(sf.fileKey)) continue;
    seen.add(sf.fileKey);
    pendingSessions.push({ id: sf.id, fileKey: sf.fileKey, filePath: sf.filePath, content: sf.content });
  }
  const existingSummary = pack.currentSummary?.text || '';
  const pinnedTitles = (pack.pinnedMemories || []).map((e) => e.title).filter(Boolean);
  const queueFingerprint = crypto.createHash('sha256').update(pendingSessions.map((s) => s.fileKey || `${s.projectHash || ''}:${s.id}`).join('|')).digest('hex').slice(0, 16);
  const promptText = [
    'Distill pending sessions into JSON ({ sessionDigest, memorySummary?, userMemory?, projectMemory? }). Never output secrets or overwrite Pinned Memory.',
    `Project: ${identity.projectName} (${identity.projectHash})`,
    `Pinned Memory titles: ${pinnedTitles.join(', ') || '(none)'}`,
    existingSummary ? `\nExisting Memory Summary:\n${existingSummary.slice(0, MEMORY_SUMMARY_MAX_CHARS)}` : '',
    '\nPending Sessions:',
    ...pendingSessions.map((s) => `--- ${s.id} ---\n${s.content}`),
  ].filter(Boolean).join('\n');
  return { ...pack, hasPending: pendingSessions.length > 0, pendingCount: pendingSessions.length, pendingSessions, projectIdentity: identity, existingSummary, queueFingerprint, promptText };
}

function validateAndApplyDistillationOutput(rawOutput, { cwd = process.cwd(), env = process.env, pipeline, source = 'distill-worker', processedSessions = null, processedSessionIds = [], processedSessionFiles = [] } = {}) {
  const parsed = parseStructuredJsonOutput(rawOutput);
  if (!parsed.ok) return { ok: false, code: 'INVALID_JSON', error: parsed.error };
  const payload = parsed.value;
  const secrets = findSecretsInValue(payload);
  if (secrets.length > 0) {
    return { ok: false, code: 'SECRET_DETECTED', error: `Refused distillation output containing potential secret (${secrets.map((s) => s.kind).join(', ')})`, findings: secrets, secretFindings: secrets };
  }
  const p = resolvePhase2Pipeline({ pipeline });
  const isCustomDi = typeof p.applyDistillationOutput === 'function';
  if (!isCustomDi && ['sessionDigest', 'sessionDigests', 'memorySummary', 'userMemory', 'projectMemory', 'userMemoryUpdates', 'projectMemoryUpdates', 'rsiCandidates'].every((k) => payload[k] === undefined)) {
    return { ok: false, code: 'INVALID_SCHEMA', error: 'Distillation payload must include at least one recognized memory or digest field' };
  }
  const applyFn = isCustomDi ? p.applyDistillationOutput : distillMod.applyDistillationOutput;
  const res = applyFn(payload, { cwd, source, dryRun: false, rejectSecrets: true, createCompositeSnapshot: !isCustomDi, processedSessions, processedSessionIds, processedSessionFiles, env });
  if (!res || !res.ok) {
    const hasSecrets = Array.isArray(res?.secretFindings) && res.secretFindings.length > 0;
    return { ok: false, code: res?.code || (hasSecrets ? 'SECRET_DETECTED' : 'VALIDATION_ERROR'), error: Array.isArray(res?.errors) && res.errors.length > 0 ? res.errors.join('; ') : (res?.error || 'Distillation apply failed'), secretFindings: res?.secretFindings || [] };
  }
  const snap = res.snapshots?.all || (Array.isArray(res.snapshots) ? res.snapshots[0] : res.snapshots?.user) || null;
  const applied = res.applied && typeof res.applied === 'object' ? res.applied : {};
  const pinnedPreserved = Number.isFinite(res.pinnedBlockedCount) ? res.pinnedBlockedCount : (Number.isFinite(res.pinnedPreserved) ? res.pinnedPreserved : (Array.isArray(res.protectedPinnedIds) ? res.protectedPinnedIds.length : 0));
  return {
    ...res,
    ok: true,
    snapshotId: res.snapshotId || snap?.snapshotId || null,
    snapshotPath: res.snapshotPath || snap?.snapshotDir || snap?.snapshotPath || null,
    digestsWritten: Number.isFinite(res.digestsWritten) ? res.digestsWritten : (Array.isArray(applied.digests) ? applied.digests.length : (applied.digestsWritten || 0)),
    entriesAdded: (Array.isArray(applied.userMemories) ? applied.userMemories.length : 0) + (Array.isArray(applied.projectMemories) ? applied.projectMemories.length : 0),
    pinnedPreserved,
    summaryUpdated: typeof res.summaryUpdated === 'boolean' ? res.summaryUpdated : Boolean(res.summary),
  };
}

module.exports = {
  READONLY_BOUNDARY_BEGIN,
  READONLY_BOUNDARY_END,
  MEMORY_SUMMARY_MAX_CHARS,
  resolvePhase2Pipeline,
  redactSecretsStrict,
  wrapReadOnlyReference,
  classifyEntryScope,
  createPreWriteSnapshot,
  listPreWriteSnapshots,
  rollbackPreWriteSnapshot,
  isPinnedEntry,
  normalizeTitleKey,
  writeVaultEntryAtomic,
  packageDistillationInput,
  validateAndApplyDistillationOutput,
};
