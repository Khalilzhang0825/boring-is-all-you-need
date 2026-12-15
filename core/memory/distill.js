'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  resolveDataDir,
  resolveProjectIdentity,
  atomicWriteFile,
  sanitizeId,
  slugify,
  tryParseJson,
} = require('./paths');
const {
  findSecretsInValue,
  redactPotentialSecrets,
  redactSecretsInValue,
  redactAndTruncate,
} = require('./secrets');
const { isPrivateWorkspace } = require('./private-workspace');
const {
  getUserMemoryDir,
  getProjectDigestsDir,
  recordProjectMeta,
  rememberMemory,
  listMemoryEntries,
  serializeEntry,
} = require('./user-memory');
const {
  classifyMemoryScope,
  enforcePinnedProtection,
} = require('./classify');
const { createMemorySnapshot } = require('./snapshots');
const {
  USER_MEMORY_MAX_CHARS,
  buildMemorySummary,
  refreshActivityMap,
} = require('./activity-map');

const DISTILL_SCHEMA_VERSION = 1;
const DISTILL_REMINDER_SESSION_THRESHOLD = 3;
const DISTILL_REMINDER_HOURS_THRESHOLD = 24;
const DISTILL_REMINDER_COOLDOWN_MS = 6 * 60 * 60 * 1000;

const TRIVIAL_MESSAGE_RE = /^(?:yes|no|ok|okay|sure|yep|nope|y|n|thanks|thx|done|continue|go|lgtm|\/compact|\/clear|\/status|确定|好的|好|行|嗯|继续|谢谢|收到|可以|没问题)[!.,。！？\s]*$/i;

const REMEMBER_CUE_PATTERNS = [
  /(?:请记住|记住|以后默认|以后都|从现在开始.*(?:默认|用)|帮我记住|改掉.*习惯)/,
  /\b(?:please\s+remember|remember\s+that|from\s+now\s+on\s+(?:always|use|prefer)|always\s+prefer|my\s+preference\s+is)\b/i,
];

const FORGET_CUE_PATTERNS = [
  /(?:忘掉|忘记|别再记住|不要再记住|删掉这条记忆|遗忘这条|移除这条偏好)/,
  /\b(?:forget\s+(?:that|my|this)|stop\s+remembering|delete\s+that\s+memory|remove\s+that\s+preference)\b/i,
];

function getDistillStatePath(env = process.env) {
  return path.join(getUserMemoryDir(env), 'distill-state.json');
}

function defaultDistillState() {
  return {
    version: 1,
    pendingSessions: 0,
    pendingSessionList: [],
    processedSessionFiles: [],
    lastDistilledAt: null,
    lastReminderAt: null,
    lastRemindedCount: 0,
    updatedAt: null,
  };
}

function makePendingSessionKey(projectHash, sessionId) {
  return `${String(projectHash || '')}::${String(sessionId || '')}`;
}

function normalizeTitleKey(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ')
    .trim();
}

function loadDistillState({ env = process.env } = {}) {
  const filePath = getDistillStatePath(env);
  if (!fs.existsSync(filePath)) {
    return defaultDistillState();
  }
  const parsed = tryParseJson(fs.readFileSync(filePath, 'utf8'));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    return defaultDistillState();
  }
  const raw = parsed.value;
  const list = Array.isArray(raw.pendingSessionList)
    ? raw.pendingSessionList.filter((s) => s && typeof s === 'object')
    : [];
  const processedFiles = Array.isArray(raw.processedSessionFiles)
    ? raw.processedSessionFiles.map(String).filter(Boolean)
    : [];
  return {
    version: 1,
    pendingSessions: Number.isFinite(raw.pendingSessions) && raw.pendingSessions >= 0
      ? raw.pendingSessions
      : list.length,
    pendingSessionList: list,
    processedSessionFiles: processedFiles,
    lastDistilledAt: typeof raw.lastDistilledAt === 'string' ? raw.lastDistilledAt : null,
    lastReminderAt: typeof raw.lastReminderAt === 'string' ? raw.lastReminderAt : null,
    lastRemindedCount: Number.isFinite(raw.lastRemindedCount) ? raw.lastRemindedCount : 0,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : null,
  };
}

function saveDistillState(state, { env = process.env } = {}) {
  const filePath = getDistillStatePath(env);
  const payload = {
    ...defaultDistillState(),
    ...state,
    version: 1,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

function isSubstantiveSession({
  userMessages = [],
  modifiedFiles = [],
  toolCallCount = 0,
  observations = [],
} = {}) {
  if (Array.isArray(modifiedFiles) && modifiedFiles.length > 0) return true;
  if (Number.isFinite(toolCallCount) && toolCallCount >= 2) return true;
  if (Array.isArray(observations) && observations.length > 0) return true;

  const msgs = Array.isArray(userMessages) ? userMessages : [];
  for (const rawMsg of msgs) {
    const cleaned = String(rawMsg || '').replace(/\s+/g, ' ').trim();
    if (!cleaned) continue;
    if (TRIVIAL_MESSAGE_RE.test(cleaned)) continue;
    if (cleaned.length >= 12) {
      return true;
    }
  }
  return false;
}

function recordCompletedSession({
  cwd = process.cwd(),
  sessionId = 'default',
  userMessages = [],
  modifiedFiles = [],
  toolCallCount = 0,
  host = 'unknown',
  timestamp = '',
  env = process.env,
} = {}) {
  const identity = resolveProjectIdentity(cwd);
  if (isPrivateWorkspace(cwd, { env, projectHash: identity.projectHash }).isPrivate) {
    return { recorded: false, substantive: false, reason: 'private-workspace' };
  }

  const substantive = isSubstantiveSession({ userMessages, modifiedFiles, toolCallCount });
  if (!substantive) {
    return { recorded: false, substantive: false, reason: 'non-substantive' };
  }

  const state = loadDistillState({ env });
  const sid = String(sessionId || 'default');
  const existingIdx = state.pendingSessionList.findIndex(
    (s) => s.sessionId === sid && s.projectHash === identity.projectHash
  );

  const safeMessages = (Array.isArray(userMessages) ? userMessages : [])
    .map((m) => redactAndTruncate(String(m || '').replace(/\r?\n/g, ' ').trim(), 240))
    .filter((m) => m && !TRIVIAL_MESSAGE_RE.test(m))
    .slice(-5);

  const record = {
    sessionId: sid,
    projectHash: identity.projectHash,
    projectName: identity.projectName,
    projectRoot: identity.projectRoot,
    host: String(host || 'unknown'),
    timestamp: timestamp || new Date().toISOString(),
    modifiedFiles: (Array.isArray(modifiedFiles) ? modifiedFiles : []).slice(0, 15).map(String),
    messages: safeMessages,
  };

  if (existingIdx >= 0) {
    state.pendingSessionList[existingIdx] = record;
  } else {
    state.pendingSessionList.push(record);
    if (state.pendingSessionList.length > 50) {
      state.pendingSessionList = state.pendingSessionList.slice(-50);
    }
  }
  state.pendingSessions = state.pendingSessionList.length;
  saveDistillState(state, { env });
  return { recorded: true, substantive: true, pendingSessions: state.pendingSessions };
}

function getDistillStatus({ env = process.env, nowMs = Date.now() } = {}) {
  const state = loadDistillState({ env });
  const pendingSessions = state.pendingSessions;
  const lastDistilledMs = state.lastDistilledAt ? Date.parse(state.lastDistilledAt) : NaN;
  const hoursSinceDistill = Number.isFinite(lastDistilledMs)
    ? (nowMs - lastDistilledMs) / (3600 * 1000)
    : null;

  const thresholdMet = pendingSessions >= DISTILL_REMINDER_SESSION_THRESHOLD
    || (pendingSessions >= 1 && hoursSinceDistill !== null && hoursSinceDistill >= DISTILL_REMINDER_HOURS_THRESHOLD);

  let throttled = false;
  if (state.lastReminderAt) {
    const lastRemMs = Date.parse(state.lastReminderAt);
    if (Number.isFinite(lastRemMs) && nowMs - lastRemMs < DISTILL_REMINDER_COOLDOWN_MS) {
      throttled = true;
    }
  }

  const shouldRemind = thresholdMet && !throttled;
  const reason = !thresholdMet
    ? 'below-threshold'
    : (throttled ? 'cooldown-throttled' : (pendingSessions >= DISTILL_REMINDER_SESSION_THRESHOLD ? 'session-count' : 'age-24h'));

  return {
    pendingSessions,
    pendingSessionList: state.pendingSessionList,
    lastDistilledAt: state.lastDistilledAt,
    lastReminderAt: state.lastReminderAt,
    shouldRemind,
    throttled,
    reason,
  };
}

function markDistillReminderShown({ env = process.env, nowMs = Date.now() } = {}) {
  const state = loadDistillState({ env });
  state.lastReminderAt = new Date(nowMs).toISOString();
  state.lastRemindedCount = state.pendingSessions;
  return saveDistillState(state, { env });
}

function readRedactedProjectObservations(projectHash, env, limit = 20) {
  const obsPath = path.join(resolveDataDir(env), 'instincts', 'projects', projectHash, 'observations.jsonl');
  if (!fs.existsSync(obsPath)) return [];
  const lines = fs.readFileSync(obsPath, 'utf8').split(/\r?\n/).filter((l) => l.trim());
  const out = [];
  for (const line of lines.slice(-limit)) {
    const parsed = tryParseJson(line);
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue;
    const obs = parsed.value;
    out.push({
      timestamp: obs.timestamp || obs.ts || null,
      type: String(obs.type || obs.outcome || 'observation'),
      summary: redactAndTruncate(String(obs.summary || ''), 200),
    });
  }
  return out;
}

function packageDistillationInput({
  cwd = process.cwd(),
  maxSessions = 10,
  includeSnapshotFiles = false,
  env = process.env,
} = {}) {
  const identity = resolveProjectIdentity(cwd);
  if (isPrivateWorkspace(cwd, { env, projectHash: identity.projectHash }).isPrivate) {
    return {
      schemaVersion: DISTILL_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      skipped: true,
      reason: 'private-workspace',
      project: {
        projectHash: identity.projectHash,
        projectName: identity.projectName,
        projectRoot: identity.projectRoot,
      },
      pendingSessions: 0,
      sessions: [],
      packagedSessions: [],
      packagedSnapshotFiles: [],
      snapshotSessions: [],
      observations: [],
      pinnedMemories: [],
      currentSummary: { text: '', charCount: 0, maxChars: USER_MEMORY_MAX_CHARS },
      limits: { userSummaryMaxChars: USER_MEMORY_MAX_CHARS },
    };
  }

  const state = loadDistillState({ env });
  const cap = Number.isFinite(maxSessions) && maxSessions > 0 ? maxSessions : 10;

  const sessions = state.pendingSessionList
    .filter((s) => !isPrivateWorkspace(s.projectRoot || '', { env, projectHash: s.projectHash }).isPrivate)
    .slice(-cap);
  const packagedSessions = sessions.map((s) => ({
    projectHash: s.projectHash,
    sessionId: s.sessionId,
  }));

  const snapshotSessions = [];
  const packagedSnapshotFiles = [];
  if (includeSnapshotFiles) {
    const processedSet = new Set(state.processedSessionFiles || []);
    const sessionsDir = path.join(resolveDataDir(env), 'sessions', identity.projectHash);
    if (fs.existsSync(sessionsDir)) {
      const files = fs.readdirSync(sessionsDir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'latest-session.md')
        .map((e) => e.name)
        .sort();
      for (const name of files) {
        const fileKey = `${identity.projectHash}:${name}`;
        if (processedSet.has(fileKey) || processedSet.has(name)) continue;
        const fullPath = path.join(sessionsDir, name);
        const raw = fs.readFileSync(fullPath, 'utf8');
        snapshotSessions.push({
          id: name,
          fileKey,
          filePath: fullPath,
          content: redactPotentialSecrets(raw).slice(0, 4000),
        });
        packagedSnapshotFiles.push(fileKey);
      }
    }
  }

  const observations = readRedactedProjectObservations(identity.projectHash, env, 20);
  const activeUser = listMemoryEntries({ cwd, scope: 'user', status: 'active', env });
  const activeProject = listMemoryEntries({ cwd, scope: 'project', status: 'active', env });
  const pinnedMemories = [...activeUser, ...activeProject]
    .filter((e) => e.pinned)
    .map((e) => ({
      id: e.id,
      scope: e.scope,
      category: e.category,
      title: e.title,
      body: e.body,
      version: e.version,
    }));

  const currentSummary = buildMemorySummary({ cwd, env });

  return {
    schemaVersion: DISTILL_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    project: {
      projectHash: identity.projectHash,
      projectName: identity.projectName,
      projectRoot: identity.projectRoot,
    },
    pendingSessions: state.pendingSessions,
    sessions,
    packagedSessions,
    snapshotSessions: snapshotSessions.slice(-cap),
    packagedSnapshotFiles: packagedSnapshotFiles.slice(-cap),
    observations,
    pinnedMemories,
    currentSummary: {
      text: currentSummary.text,
      charCount: currentSummary.charCount,
      maxChars: USER_MEMORY_MAX_CHARS,
    },
    limits: {
      userSummaryMaxChars: USER_MEMORY_MAX_CHARS,
    },
  };
}

function parseSummaryUpdates(memorySummary) {
  const updates = [];
  if (typeof memorySummary === 'string') {
    let category = 'preference';
    for (const rawLine of memorySummary.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^#{1,3}\s+/.test(line)) {
        const lower = line.toLowerCase();
        if (lower.includes('profile')) category = 'profile';
        else if (lower.includes('tip')) category = 'tip';
        else category = 'preference';
        continue;
      }
      const cleaned = line.replace(/^[-*+]\s+/, '').trim();
      if (!cleaned) continue;
      updates.push({
        title: cleaned.slice(0, 64),
        body: cleaned,
        scope: 'user',
        category,
        tags: ['distill-summary'],
      });
    }
    return updates;
  }
  if (memorySummary && typeof memorySummary === 'object' && !Array.isArray(memorySummary)) {
    const pushArr = (arr, category) => {
      if (!Array.isArray(arr)) return;
      for (const item of arr) {
        const text = String(item || '').trim();
        if (!text) continue;
        updates.push({
          title: text.slice(0, 64),
          body: text,
          scope: 'user',
          category,
          tags: ['distill-summary'],
        });
      }
    };
    pushArr(memorySummary.userProfile, 'profile');
    pushArr(memorySummary.userPreferences, 'preference');
    pushArr(memorySummary.generalTips, 'tip');
  }
  return updates;
}

function formatDigestItem(d) {
  if (!d || typeof d !== 'object') return null;
  const baseBody = String(d.body || d.summary || d.intent || d.text || '').trim();
  if (!baseBody) return null;
  const outcomes = Array.isArray(d.outcomes) ? d.outcomes.map(String).filter(Boolean) : [];
  const lessons = Array.isArray(d.lessons) ? d.lessons.map(String).filter(Boolean) : [];
  const body = [
    baseBody,
    ...(outcomes.length > 0 ? ['', '### Outcomes', ...outcomes.map((o) => `- ${o}`)] : []),
    ...(lessons.length > 0 ? ['', '### Lessons', ...lessons.map((l) => `- ${l}`)] : []),
  ].join('\n');
  return {
    ...d,
    title: String(d.title || 'Session Digest').trim(),
    body,
  };
}

function normalizeDistillItems(items, defaultScope) {
  return items
    .filter((item) => item && typeof item === 'object')
    .map((item) => {
      const rawBody = String(item.body || item.text || item.summary || '').trim();
      const rawTitle = String(item.title || '').trim();
      if (!rawBody) return null;
      return {
        id: item.id ? sanitizeId(item.id) : undefined,
        title: redactAndTruncate(rawTitle || rawBody.slice(0, 64), 160),
        body: redactAndTruncate(rawBody, 2000),
        scope: item.scope || defaultScope,
        category: item.category ? String(item.category) : undefined,
        kind: item.kind ? String(item.kind) : undefined,
        tags: Array.isArray(item.tags) ? item.tags.map((t) => redactAndTruncate(String(t), 48)) : [],
        pinned: false,
        source: 'distill',
      };
    })
    .filter(Boolean);
}

function validateDistillationOutput(payload, {
  cwd = process.cwd(),
  rejectSecrets = false,
  env = process.env,
} = {}) {
  const errors = [];
  const warnings = [];

  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return { ok: false, errors: ['Distillation payload must be a JSON object'], warnings, secretFindings: [], protectedPinnedIds: [], pinnedBlockedCount: 0, normalized: null };
  }

  for (const field of ['sessionDigests', 'userMemoryUpdates', 'projectMemoryUpdates', 'userMemory', 'projectMemory', 'rsiCandidates']) {
    if (payload[field] !== undefined && !Array.isArray(payload[field])) {
      errors.push(`Field "${field}" must be an array when provided`);
    }
  }
  if (
    payload.sessionDigest !== undefined &&
    (!payload.sessionDigest || typeof payload.sessionDigest !== 'object' || Array.isArray(payload.sessionDigest))
  ) {
    errors.push('Field "sessionDigest" must be an object when provided');
  }
  if (
    payload.memorySummary !== undefined &&
    typeof payload.memorySummary !== 'string' &&
    (!payload.memorySummary || typeof payload.memorySummary !== 'object' || Array.isArray(payload.memorySummary))
  ) {
    errors.push('Field "memorySummary" must be a string or object when provided');
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings, secretFindings: [], protectedPinnedIds: [], pinnedBlockedCount: 0, normalized: null };
  }

  // Scan ALL raw unescaped string leaf values in the entire payload (no JSON.stringify escaping!).
  const secretFindings = findSecretsInValue(payload);
  if (secretFindings.length > 0) {
    if (rejectSecrets) {
      errors.push(`Unredacted secret detected in distillation output (${secretFindings.map((f) => f.kind).join(', ')})`);
      return { ok: false, errors, warnings, secretFindings, protectedPinnedIds: [], pinnedBlockedCount: 0, normalized: null };
    }
    warnings.push(`Redacted ${secretFindings.length} potential secret(s) before disk write`);
  }

  const rawDigestInputs = [
    ...(payload.sessionDigest ? [formatDigestItem(payload.sessionDigest)] : []),
    ...((payload.sessionDigests || []).map(formatDigestItem)),
  ].filter(Boolean);
  const digests = normalizeDistillItems(rawDigestInputs, 'project').map((d) => ({
    ...d,
    kind: 'session-digest',
    category: 'digest',
  }));

  const summaryUserItems = payload.memorySummary !== undefined ? parseSummaryUpdates(payload.memorySummary) : [];
  const rawUserUpdates = normalizeDistillItems(
    [...(payload.userMemoryUpdates || []), ...(payload.userMemory || []), ...summaryUserItems],
    'user'
  );
  const rawProjectUpdates = normalizeDistillItems(
    [...(payload.projectMemoryUpdates || []), ...(payload.projectMemory || [])],
    'project'
  );

  // Re-route any auto-scoped entries via 3-step classifier
  const userUpdates = [];
  const projectUpdates = [];
  for (const item of [...rawUserUpdates, ...rawProjectUpdates]) {
    if (item.scope === 'auto') {
      const cls = classifyMemoryScope(item);
      if (cls.scope === 'user') userUpdates.push({ ...item, scope: 'user', category: item.category || cls.category });
      else projectUpdates.push({ ...item, scope: 'project', category: item.category || cls.category });
    } else if (item.scope === 'user' || item.scope === 'global') {
      userUpdates.push({ ...item, scope: 'user' });
    } else {
      projectUpdates.push({ ...item, scope: 'project' });
    }
  }

  // Enforce Pinned Memory protection against existing active pinned entries (by ID OR normalized title)
  const existingUser = listMemoryEntries({ cwd, scope: 'user', status: 'active', includeLegacyVault: true, env });
  const existingProject = listMemoryEntries({ cwd, scope: 'project', status: 'active', includeLegacyVault: true, env });
  const userPinnedCheck = enforcePinnedProtection(existingUser, userUpdates);
  const projPinnedCheck = enforcePinnedProtection(existingProject, projectUpdates);

  const protectedPinnedIds = Array.from(new Set([
    ...userPinnedCheck.protectedIds,
    ...projPinnedCheck.protectedIds,
  ]));

  const existingPinnedIds = new Set(
    [...existingUser, ...existingProject].filter((e) => e.pinned).map((e) => e.id)
  );
  const existingPinnedTitleKeys = new Set(
    [...existingUser, ...existingProject].filter((e) => e.pinned).map((e) => normalizeTitleKey(e.title)).filter(Boolean)
  );
  const existingUserBodyKeys = new Set(
    existingUser.map((e) => `${normalizeTitleKey(e.title)}::${String(e.body || '').trim().toLowerCase()}`)
  );
  const existingProjBodyKeys = new Set(
    existingProject.map((e) => `${normalizeTitleKey(e.title)}::${String(e.body || '').trim().toLowerCase()}`)
  );

  let pinnedBlockedCount = 0;
  const filterSafe = (items, existingBodyKeys) => {
    const kept = [];
    const batchSeen = new Set();
    for (const item of items) {
      const tKey = normalizeTitleKey(item.title);
      if ((item.id && existingPinnedIds.has(item.id)) || (tKey && existingPinnedTitleKeys.has(tKey))) {
        pinnedBlockedCount += 1;
        continue;
      }
      const dedupeKey = `${tKey}::${String(item.body || '').trim().toLowerCase()}`;
      if (existingBodyKeys.has(dedupeKey) || batchSeen.has(dedupeKey)) {
        continue;
      }
      batchSeen.add(dedupeKey);
      kept.push(item);
    }
    return kept;
  };

  const safeUserUpdates = filterSafe(userUpdates, existingUserBodyKeys);
  const safeProjectUpdates = filterSafe(projectUpdates, existingProjBodyKeys);

  if (pinnedBlockedCount > 0) {
    warnings.push('Skipped automatic overwrite of Pinned Memory entry');
  }

  return {
    ok: true,
    errors,
    warnings,
    secretFindings,
    protectedPinnedIds,
    pinnedBlockedCount,
    normalized: {
      schemaVersion: DISTILL_SCHEMA_VERSION,
      sessionDigests: digests,
      userMemoryUpdates: safeUserUpdates,
      projectMemoryUpdates: safeProjectUpdates,
      rsiCandidates: Array.isArray(payload.rsiCandidates) ? payload.rsiCandidates : [],
    },
  };
}

function writeSessionDigestFile(digest, { cwd, env }) {
  const identity = resolveProjectIdentity(cwd);
  const digestsDir = getProjectDigestsDir(identity.projectHash, env);
  const now = new Date();
  const datePrefix = now.toISOString().slice(0, 10).replace(/-/g, '');
  const id = digest.id
    ? sanitizeId(digest.id)
    : sanitizeId(`dig-${datePrefix}-${slugify(digest.title, 28)}-${crypto.randomBytes(3).toString('hex')}`);
  const filePath = path.join(digestsDir, `${id}.md`);
  const meta = {
    id,
    title: redactAndTruncate(digest.title, 160),
    scope: 'project',
    kind: 'session-digest',
    category: 'digest',
    projectHash: identity.projectHash,
    projectName: identity.projectName,
    tags: Array.isArray(digest.tags) ? digest.tags : ['session-digest'],
    sourceHost: 'distill',
    targetHosts: ['all'],
    status: 'active',
    pinned: false,
    source: 'distill',
    version: 1,
    createdAt: now.toISOString(),
    updatedAt: now.toISOString(),
  };
  const safeBody = redactAndTruncate(digest.body, 2000);
  atomicWriteFile(filePath, serializeEntry(meta, safeBody));
  recordProjectMeta(identity, env);
  return { ...meta, body: safeBody, filePath };
}

const ALLOWED_RSI_OBS_TYPES = new Set([
  'user-correction',
  'error-fix',
  'tool-failure',
  'guard-hit',
  'guard-block',
  'guard-warn',
  'silent-failure',
]);

function normalizeRsiCandidate(raw, source) {
  if (typeof raw === 'string') {
    const summary = redactAndTruncate(raw.trim(), 500);
    if (!summary) return null;
    return {
      type: 'user-correction',
      summary,
      detail: { source: `distill:${source}` },
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const rawSummary = String(raw.summary || raw.title || raw.action || raw.body || raw.text || '').trim();
  const summary = redactAndTruncate(rawSummary, 500);
  if (!summary) return null;
  const rawType = String(raw.type || 'user-correction').trim().toLowerCase().replace(/_/g, '-');
  const type = ALLOWED_RSI_OBS_TYPES.has(rawType) ? rawType : 'user-correction';
  const rawDetail = raw.detail && typeof raw.detail === 'object' ? { ...raw.detail } : {};
  if (typeof raw.fixHint === 'string' && raw.fixHint.trim()) rawDetail.fixHint = raw.fixHint;
  if (typeof raw.repairNote === 'string' && raw.repairNote.trim()) rawDetail.repairNote = raw.repairNote;
  if (typeof raw.ruleId === 'string' && raw.ruleId.trim()) rawDetail.ruleId = raw.ruleId;
  if (typeof raw.proposalKind === 'string' && raw.proposalKind.trim()) rawDetail.proposalKind = raw.proposalKind;
  if (typeof raw.guardPattern === 'string' && raw.guardPattern.trim()) rawDetail.guardPattern = raw.guardPattern;
  if (typeof raw.routePattern === 'string' && raw.routePattern.trim()) rawDetail.routePattern = raw.routePattern;
  rawDetail.source = `distill:${source}`;
  return {
    type,
    summary,
    detail: redactSecretsInValue(rawDetail),
  };
}

function applyDistillationOutput(payload, {
  cwd = process.cwd(),
  source = 'host-agent',
  dryRun = false,
  rejectSecrets = false,
  createCompositeSnapshot = true,
  processedSessions = null,
  processedSessionFiles = [],
  env = process.env,
} = {}) {
  const validation = validateDistillationOutput(payload, { cwd, rejectSecrets, env });
  if (!validation.ok) {
    return {
      ok: false,
      errors: validation.errors,
      warnings: validation.warnings,
      secretFindings: validation.secretFindings,
    };
  }

  const norm = validation.normalized;
  const privateStatus = isPrivateWorkspace(cwd, { env });
  const isPrivate = Boolean(privateStatus && privateStatus.isPrivate);
  const warnings = [...validation.warnings];
  if (isPrivate) {
    warnings.push('Private Workspace detected: skipped global User Memory, Memory Summary, and Recent Activity Map updates');
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      source,
      isPrivateWorkspace: isPrivate,
      warnings,
      protectedPinnedIds: validation.protectedPinnedIds,
      pinnedBlockedCount: validation.pinnedBlockedCount,
      planned: {
        digests: norm.sessionDigests.length,
        userMemories: isPrivate ? 0 : norm.userMemoryUpdates.length,
        projectMemories: norm.projectMemoryUpdates.length,
        rsiCandidates: norm.rsiCandidates.length,
      },
    };
  }

  const identity = resolveProjectIdentity(cwd);

  // Always save rolling pre-write snapshots BEFORE mutating memory files!
  // Inside a Private Workspace, only project-local snapshots are created (never touch global User Memory).
  const snapshots = isPrivate
    ? {
        user: null,
        project: (norm.sessionDigests.length > 0 || norm.projectMemoryUpdates.length > 0)
          ? createMemorySnapshot({ scope: 'project', cwd, reason: `distill:${source}`, env })
          : null,
        all: null,
      }
    : {
        user: createMemorySnapshot({ scope: 'user', cwd, reason: `distill:${source}`, env }),
        project: (norm.sessionDigests.length > 0 || norm.projectMemoryUpdates.length > 0)
          ? createMemorySnapshot({ scope: 'project', cwd, reason: `distill:${source}`, env })
          : null,
        ...(createCompositeSnapshot !== false
          ? { all: createMemorySnapshot({ scope: 'all', cwd, reason: `distill:${source}`, env }) }
          : {}),
      };

  const appliedDigests = [];
  for (const dig of norm.sessionDigests) {
    appliedDigests.push(writeSessionDigestFile(dig, { cwd, env }));
  }

  const appliedUser = [];
  if (!isPrivate) {
    for (const item of norm.userMemoryUpdates) {
      appliedUser.push(rememberMemory(
        { ...item, scope: 'user', pinned: false, source: 'distill', sourceHost: source },
        { cwd, env }
      ));
    }
  }

  const appliedProject = [];
  for (const item of norm.projectMemoryUpdates) {
    appliedProject.push(rememberMemory(
      { ...item, scope: 'project', pinned: false, source: 'distill', sourceHost: source },
      { cwd, env }
    ));
  }

  // Forward redacted RSI candidates strictly into project-scoped Governed RSI observations (never auto-promoting).
  const appliedRsiCandidates = [];
  if (Array.isArray(norm.rsiCandidates) && norm.rsiCandidates.length > 0) {
    const { observePattern } = require('../evolve');
    for (const rawCandidate of norm.rsiCandidates) {
      const normalized = normalizeRsiCandidate(rawCandidate, source);
      if (!normalized) continue;
      const obsRes = observePattern({
        cwd,
        sessionId: `distill-${sanitizeId(source, 'host')}`,
        type: normalized.type,
        summary: normalized.summary,
        detail: normalized.detail,
        env,
      });
      appliedRsiCandidates.push({
        type: normalized.type,
        summary: obsRes.observation.summary,
        projectHash: obsRes.observation.projectHash,
        path: obsRes.path,
      });
    }
  }

  let summary = null;
  let pendingSessionsCount = 0;

  if (!isPrivate) {
    // Refresh Recent Activity Map BEFORE persisting memory_summary.md so Activity Map is never dropped or stale.
    refreshActivityMap({ cwd, host: source, env });
    summary = buildMemorySummary({ cwd, persist: true, preserveSummaryPinnedLines: true, env });

    // Remove ONLY processed sessions from pendingSessionList (preserving concurrent/overflow sessions).
    const nextState = loadDistillState({ env });
    const explicitProcessed = Array.isArray(processedSessions)
      ? processedSessions
      : (Array.isArray(payload.processedSessions) ? payload.processedSessions : null);

    if (explicitProcessed !== null) {
      const processedKeySet = new Set(
        explicitProcessed
          .map((item) => {
            if (typeof item === 'string') return item;
            if (item && typeof item === 'object') {
              return makePendingSessionKey(item.projectHash || identity.projectHash, item.sessionId || item.id);
            }
            return '';
          })
          .filter(Boolean)
      );
      nextState.pendingSessionList = nextState.pendingSessionList.filter(
        (s) => !processedKeySet.has(makePendingSessionKey(s.projectHash, s.sessionId))
      );
    } else {
      // Fallback for manual CLI --apply without explicit processedSessions: remove up to default cap (10)
      // sessions belonging to the active project so concurrent sessions from other projects or overflow survive.
      const matchingIndices = [];
      for (let i = 0; i < nextState.pendingSessionList.length; i += 1) {
        if (nextState.pendingSessionList[i].projectHash === identity.projectHash) {
          matchingIndices.push(i);
        }
      }
      const removeSet = new Set(matchingIndices.slice(-10));
      nextState.pendingSessionList = nextState.pendingSessionList.filter((_, idx) => !removeSet.has(idx));
    }

    if (Array.isArray(processedSessionFiles) && processedSessionFiles.length > 0) {
      const mergedFiles = Array.from(new Set([...(nextState.processedSessionFiles || []), ...processedSessionFiles.map(String)]));
      nextState.processedSessionFiles = mergedFiles.slice(-200);
    }

    nextState.pendingSessions = nextState.pendingSessionList.length;
    nextState.lastDistilledAt = new Date().toISOString();
    nextState.lastRemindedCount = nextState.pendingSessions;
    saveDistillState(nextState, { env });
    pendingSessionsCount = nextState.pendingSessions;
  } else {
    pendingSessionsCount = loadDistillState({ env }).pendingSessions;
  }

  return {
    ok: true,
    dryRun: false,
    source,
    isPrivateWorkspace: isPrivate,
    warnings,
    secretFindings: validation.secretFindings,
    protectedPinnedIds: validation.protectedPinnedIds,
    pinnedBlockedCount: validation.pinnedBlockedCount,
    snapshots,
    applied: {
      digests: appliedDigests,
      userMemories: appliedUser,
      projectMemories: appliedProject,
      rsiCandidates: appliedRsiCandidates,
    },
    summary: summary
      ? {
          charCount: summary.charCount,
          maxChars: summary.maxChars,
          truncated: summary.truncated,
        }
      : null,
    pendingSessions: pendingSessionsCount,
  };
}

function detectExplicitMemoryCue(prompt) {
  const text = String(prompt || '').trim();
  if (!text || text.length < 4) {
    return { detected: false, action: null, hint: '' };
  }

  if (FORGET_CUE_PATTERNS.some((re) => re.test(text))) {
    return {
      detected: true,
      action: 'forget',
      hint: '[Fast-Track Memory] Explicit forget/archive cue detected — run `harness memory forget "<query-or-id>"` to archive matching memory and confirm to the user.',
    };
  }

  if (REMEMBER_CUE_PATTERNS.some((re) => re.test(text))) {
    return {
      detected: true,
      action: 'remember',
      hint: '[Fast-Track Memory] Explicit preference/correction cue detected — run `harness memory remember "<concise rule>"` (auto-classified as Pinned Memory) and mention the saved scope briefly.',
    };
  }

  return { detected: false, action: null, hint: '' };
}

module.exports = {
  DISTILL_SCHEMA_VERSION,
  DISTILL_REMINDER_SESSION_THRESHOLD,
  DISTILL_REMINDER_HOURS_THRESHOLD,
  DISTILL_REMINDER_COOLDOWN_MS,
  getDistillStatePath,
  isSubstantiveSession,
  recordCompletedSession,
  getDistillStatus,
  markDistillReminderShown,
  packageDistillationInput,
  buildDistillPack: packageDistillationInput,
  validateDistillationOutput,
  validateDistillOutput: validateDistillationOutput,
  applyDistillationOutput,
  applyDistillOutput: applyDistillationOutput,
  detectExplicitMemoryCue,
};
