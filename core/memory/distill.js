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
  findPotentialSecrets,
  redactAndTruncate,
} = require('./secrets');
const { isPrivateWorkspace } = require('./private-workspace');
const {
  getUserMemoryDir,
  getProjectDigestsDir,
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
    lastDistilledAt: null,
    lastReminderAt: null,
    lastRemindedCount: 0,
    updatedAt: null,
  };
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
  return {
    version: 1,
    pendingSessions: Number.isFinite(raw.pendingSessions) && raw.pendingSessions >= 0
      ? raw.pendingSessions
      : list.length,
    pendingSessionList: list,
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
  env = process.env,
} = {}) {
  const identity = resolveProjectIdentity(cwd);
  const state = loadDistillState({ env });
  const cap = Number.isFinite(maxSessions) && maxSessions > 0 ? maxSessions : 10;

  const sessions = state.pendingSessionList
    .filter((s) => !isPrivateWorkspace('', { env, projectHash: s.projectHash }).isPrivate)
    .slice(-cap);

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

function collectRawStringsFromPayload(payload) {
  const texts = [];
  for (const key of ['sessionDigests', 'userMemoryUpdates', 'projectMemoryUpdates', 'rsiCandidates']) {
    const arr = Array.isArray(payload[key]) ? payload[key] : [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (typeof item.title === 'string') texts.push(item.title);
      if (typeof item.body === 'string') texts.push(item.body);
      if (typeof item.text === 'string') texts.push(item.text);
      if (typeof item.summary === 'string') texts.push(item.summary);
    }
  }
  return texts.join('\n');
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
    return { ok: false, errors: ['Distillation payload must be a JSON object'], warnings, secretFindings: [], protectedPinnedIds: [], normalized: null };
  }

  for (const field of ['sessionDigests', 'userMemoryUpdates', 'projectMemoryUpdates', 'rsiCandidates']) {
    if (payload[field] !== undefined && !Array.isArray(payload[field])) {
      errors.push(`Field "${field}" must be an array when provided`);
    }
  }
  if (errors.length > 0) {
    return { ok: false, errors, warnings, secretFindings: [], protectedPinnedIds: [], normalized: null };
  }

  const secretFindings = findPotentialSecrets(collectRawStringsFromPayload(payload));
  if (secretFindings.length > 0) {
    if (rejectSecrets) {
      errors.push(`Unredacted secret detected in distillation output (${secretFindings.map((f) => f.kind).join(', ')})`);
      return { ok: false, errors, warnings, secretFindings, protectedPinnedIds: [], normalized: null };
    }
    warnings.push(`Redacted ${secretFindings.length} potential secret(s) before disk write`);
  }

  const digests = normalizeDistillItems(payload.sessionDigests || [], 'project').map((d) => ({
    ...d,
    kind: 'session-digest',
    category: 'digest',
  }));
  const rawUserUpdates = normalizeDistillItems(payload.userMemoryUpdates || [], 'user');
  const rawProjectUpdates = normalizeDistillItems(payload.projectMemoryUpdates || [], 'project');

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

  // Enforce Pinned Memory protection against existing active pinned entries
  const existingUser = listMemoryEntries({ cwd, scope: 'user', status: 'active', env });
  const existingProject = listMemoryEntries({ cwd, scope: 'project', status: 'active', env });
  const userPinnedCheck = enforcePinnedProtection(existingUser, userUpdates);
  const projPinnedCheck = enforcePinnedProtection(existingProject, projectUpdates);

  const protectedPinnedIds = Array.from(new Set([
    ...userPinnedCheck.protectedIds,
    ...projPinnedCheck.protectedIds,
  ]));

  const existingPinnedSet = new Set(
    [...existingUser, ...existingProject].filter((e) => e.pinned).map((e) => e.id)
  );
  const safeUserUpdates = userUpdates.filter((u) => !u.id || !existingPinnedSet.has(u.id));
  const safeProjectUpdates = projectUpdates.filter((p) => !p.id || !existingPinnedSet.has(p.id));

  if (safeUserUpdates.length < userUpdates.length || safeProjectUpdates.length < projectUpdates.length) {
    warnings.push('Skipped automatic overwrite of Pinned Memory entry');
  }

  return {
    ok: true,
    errors,
    warnings,
    secretFindings,
    protectedPinnedIds,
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
  return { ...meta, body: safeBody, filePath };
}

function applyDistillationOutput(payload, {
  cwd = process.cwd(),
  source = 'host-agent',
  dryRun = false,
  rejectSecrets = false,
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
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      source,
      warnings: validation.warnings,
      protectedPinnedIds: validation.protectedPinnedIds,
      planned: {
        digests: norm.sessionDigests.length,
        userMemories: norm.userMemoryUpdates.length,
        projectMemories: norm.projectMemoryUpdates.length,
      },
    };
  }

  // Always save rolling pre-write snapshots BEFORE mutating memory files!
  const snapshots = {
    user: createMemorySnapshot({ scope: 'user', cwd, reason: `distill:${source}`, env }),
    project: (norm.sessionDigests.length > 0 || norm.projectMemoryUpdates.length > 0)
      ? createMemorySnapshot({ scope: 'project', cwd, reason: `distill:${source}`, env })
      : null,
  };

  const appliedDigests = [];
  for (const dig of norm.sessionDigests) {
    appliedDigests.push(writeSessionDigestFile(dig, { cwd, env }));
  }

  const appliedUser = [];
  for (const item of norm.userMemoryUpdates) {
    appliedUser.push(rememberMemory(
      { ...item, scope: 'user', pinned: false, source: 'distill', sourceHost: source },
      { cwd, env }
    ));
  }

  const appliedProject = [];
  for (const item of norm.projectMemoryUpdates) {
    appliedProject.push(rememberMemory(
      { ...item, scope: 'project', pinned: false, source: 'distill', sourceHost: source },
      { cwd, env }
    ));
  }

  const summary = buildMemorySummary({ cwd, persist: true, env });
  refreshActivityMap({ cwd, host: source, env });

  // Reset pending substantive session counter after successful distillation
  const nextState = loadDistillState({ env });
  nextState.pendingSessions = 0;
  nextState.pendingSessionList = [];
  nextState.lastDistilledAt = new Date().toISOString();
  nextState.lastRemindedCount = 0;
  saveDistillState(nextState, { env });

  return {
    ok: true,
    dryRun: false,
    source,
    warnings: validation.warnings,
    secretFindings: validation.secretFindings,
    protectedPinnedIds: validation.protectedPinnedIds,
    snapshots,
    applied: {
      digests: appliedDigests,
      userMemories: appliedUser,
      projectMemories: appliedProject,
    },
    summary: {
      charCount: summary.charCount,
      maxChars: summary.maxChars,
      truncated: summary.truncated,
    },
    pendingSessions: 0,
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
