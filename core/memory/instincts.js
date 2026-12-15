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
const { redactPotentialSecrets, redactSecretsInValue } = require('./secrets');
const { recordProjectMeta } = require('./user-memory');

const ELIGIBLE_OBS_TYPES = new Map([
  ['error-fix', 'error-fix'],
  ['error_fix', 'error-fix'],
  ['tool-failure', 'error-fix'],
  ['tool_failure', 'error-fix'],
  ['guard-hit', 'guard-hit'],
  ['guard_hit', 'guard-hit'],
  ['guard-block', 'guard-hit'],
  ['guard_block', 'guard-hit'],
  ['guard-warn', 'guard-hit'],
  ['guard_warn', 'guard-hit'],
  ['silent-failure', 'silent-failure'],
  ['silent_failure', 'silent-failure'],
  ['user-correction', 'user-correction'],
  ['user_correction', 'user-correction'],
]);

function getProjectInstinctsDir(projectHash, env = process.env) {
  return path.join(resolveDataDir(env), 'instincts', 'projects', projectHash);
}

function getGlobalInstinctsDir(env = process.env) {
  return path.join(resolveDataDir(env), 'instincts', 'global');
}

function extractSections(body) {
  const actionMatch = /^##\s+Action\s*\r?\n([\s\S]*?)(?=^##\s+|(?![\s\S]))/m.exec(body);
  const evidenceMatch = /^##\s+Evidence\s*\r?\n([\s\S]*?)(?=^##\s+|(?![\s\S]))/m.exec(body);
  return {
    action: actionMatch ? actionMatch[1].trim() : body.trim(),
    evidence: evidenceMatch ? evidenceMatch[1].trim() : '',
  };
}

function readInstinctFile(filePath, defaultScope) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const { data, body } = parseFrontmatter(raw);
  const { action, evidence } = extractSections(body);
  const id = sanitizeId(data.id || path.basename(filePath, '.md'));
  return {
    id,
    title: String(data.title || id),
    scope: data.scope === 'global' ? 'global' : defaultScope,
    confidence: typeof data.confidence === 'number' ? data.confidence : 0.5,
    tags: Array.isArray(data.tags) ? data.tags.map(String) : [],
    stack: Array.isArray(data.stack) ? data.stack.map(String) : [],
    sourceProjects: Array.isArray(data.sourceProjects) ? data.sourceProjects.map(String) : [],
    seenCount: typeof data.seenCount === 'number' ? data.seenCount : 1,
    createdAt: data.createdAt || null,
    updatedAt: data.updatedAt || null,
    action,
    evidence,
    filePath,
  };
}

function listInstinctsInDir(dirPath, defaultScope) {
  if (!fs.existsSync(dirPath)) return [];
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    results.push(readInstinctFile(path.join(dirPath, entry.name), defaultScope));
  }
  return results;
}

function findProjectsWithInstinctId(id, env = process.env) {
  const projectsRoot = path.join(resolveDataDir(env), 'instincts', 'projects');
  if (!fs.existsSync(projectsRoot)) return [];
  const hashes = [];
  for (const entry of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(projectsRoot, entry.name, `${id}.md`);
    if (fs.existsSync(candidate)) {
      hashes.push(entry.name);
    }
  }
  return hashes;
}

function listInstincts({ cwd = process.cwd(), scope = 'all', env = process.env } = {}) {
  const identity = resolveProjectIdentity(cwd);
  const items = [];
  if (scope === 'project' || scope === 'all') {
    const projDir = getProjectInstinctsDir(identity.projectHash, env);
    for (const inst of listInstinctsInDir(projDir, 'project')) {
      const seenProjects = findProjectsWithInstinctId(inst.id, env);
      inst.autoEligible = seenProjects.length >= 2 || inst.confidence >= 0.8;
      items.push(inst);
    }
  }
  if (scope === 'global' || scope === 'all') {
    const globalDir = getGlobalInstinctsDir(env);
    for (const inst of listInstinctsInDir(globalDir, 'global')) {
      inst.autoEligible = true;
      items.push(inst);
    }
  }
  return items.sort((a, b) => {
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });
}

function formatInstinctMarkdown(instinct) {
  const meta = {
    id: instinct.id,
    title: instinct.title,
    scope: instinct.scope,
    confidence: instinct.confidence,
    tags: instinct.tags,
    stack: instinct.stack,
    sourceProjects: instinct.sourceProjects,
    seenCount: instinct.seenCount,
    createdAt: instinct.createdAt,
    updatedAt: instinct.updatedAt,
  };
  const body = `## Action\n\n${instinct.action || ''}\n\n## Evidence\n\n${instinct.evidence || ''}\n`;
  return formatFrontmatter(meta, body);
}

function upsertInstinct(instinct, { cwd = process.cwd(), projectHash = '', env = process.env } = {}) {
  if (!instinct || typeof instinct !== 'object') {
    throw new Error('upsertInstinct requires an instinct object');
  }
  const identity = resolveProjectIdentity(cwd);
  const resolvedProjectHash = sanitizeId(projectHash || identity.projectHash, identity.projectHash);
  const targetScope = instinct.scope === 'global' ? 'global' : 'project';
  const rawTitle = String(instinct.title || instinct.id || '').trim();
  if (!rawTitle) {
    throw new Error('upsertInstinct requires instinct.title or instinct.id');
  }
  const id = sanitizeId(instinct.id || slugify(rawTitle, 48));
  const targetDir = targetScope === 'global'
    ? getGlobalInstinctsDir(env)
    : getProjectInstinctsDir(resolvedProjectHash, env);
  const filePath = path.join(targetDir, `${id}.md`);
  const existing = fs.existsSync(filePath) ? readInstinctFile(filePath, targetScope) : null;
  const now = new Date().toISOString();
  const rawConfidence = typeof instinct.confidence === 'number'
    ? instinct.confidence
    : (existing ? existing.confidence : 0.5);
  const confidence = Math.max(0, Math.min(1, Number(rawConfidence.toFixed(2))));
  const sourceProjects = Array.from(new Set([
    ...(existing ? existing.sourceProjects : []),
    ...(Array.isArray(instinct.sourceProjects) ? instinct.sourceProjects : []),
    ...(targetScope === 'project' ? [resolvedProjectHash] : []),
  ]));
  const merged = {
    id,
    title: String(instinct.title || existing?.title || id),
    scope: targetScope,
    confidence,
    tags: Array.from(new Set((instinct.tags || existing?.tags || []).map(String))),
    stack: Array.from(new Set((instinct.stack || existing?.stack || []).map(String))),
    sourceProjects,
    seenCount: typeof instinct.seenCount === 'number' ? instinct.seenCount : (existing?.seenCount || 1),
    createdAt: existing?.createdAt || instinct.createdAt || now,
    updatedAt: now,
    action: String(instinct.action || instinct.summary || existing?.action || ''),
    evidence: String(instinct.evidence || existing?.evidence || ''),
  };
  atomicWriteFile(filePath, formatInstinctMarkdown(merged));
  return { ...merged, filePath };
}

function promoteInstinct(id, { cwd = process.cwd(), repoRoot, env = process.env } = {}) {
  const safeId = sanitizeId(id, '');
  if (!safeId) {
    throw new Error('promoteInstinct requires a valid instinct id');
  }
  const identity = resolveProjectIdentity(cwd);
  const projPath = path.join(getProjectInstinctsDir(identity.projectHash, env), `${safeId}.md`);
  const globalPath = path.join(getGlobalInstinctsDir(env), `${safeId}.md`);

  let source = null;
  if (fs.existsSync(projPath)) {
    source = readInstinctFile(projPath, 'project');
  } else if (fs.existsSync(globalPath)) {
    source = readInstinctFile(globalPath, 'global');
  }
  if (!source) {
    throw new Error(`Instinct not found for promotion: ${safeId}`);
  }

  const seenProjects = Array.from(new Set([
    ...source.sourceProjects,
    ...findProjectsWithInstinctId(safeId, env),
  ]));
  const autoEligible = seenProjects.length >= 2;

  // Converge legacy direct promotion into the single Governed RSI proposal + Eval-Gate pipeline
  const evolve = require('../evolve');
  const now = new Date().toISOString();
  const clusterKey = `instinct-promote:${safeId}`;
  const dedupeKey = evolve.buildProposalDedupeKey({
    scope: 'global',
    targetProjectHash: 'global',
    kind: 'instinct',
    clusterKey,
  });
  const hash = crypto.createHash('sha256').update(dedupeKey).digest('hex').slice(0, 8);
  const proposalId = sanitizeId(`prop-instinct-${slugify(safeId, 20)}-${hash}`);
  const existing = evolve.getProposal(proposalId, { env });
  const candidate = evolve.saveProposal(
    {
      id: proposalId,
      dedupeKey,
      clusterKey,
      projectHash: identity.projectHash,
      targetProjectHash: 'global',
      kind: 'instinct',
      scope: 'global',
      version: existing ? (Number(existing.version) || 1) : 1,
      status: existing && existing.status === 'promoted' ? 'promoted' : 'pending',
      title: `instinct: ${source.title}`,
      canonicalType: 'instinct-promotion',
      ruleId: '',
      confidence: Math.max(0.75, Number(source.confidence) || 0.75),
      evidenceCount: Math.max(source.seenCount || 1, seenProjects.length),
      sessions: ['memory-promote'],
      projects: seenProjects,
      expectedGain: `Promote verified instinct "${source.title}" across ${seenProjects.length} project(s) via Eval-Gate.`,
      payload: {
        instinct: {
          id: source.id,
          title: source.title,
          scope: 'global',
          confidence: Math.max(0.75, Number(source.confidence) || 0.75),
          tags: source.tags,
          stack: source.stack,
          seenCount: source.seenCount,
          sourceProjects: seenProjects,
          action: source.action,
        },
      },
      evidence: source.evidence
        ? [{ timestamp: source.updatedAt || now, sessionId: 'memory-promote', projectHash: identity.projectHash, type: 'instinct', summary: source.evidence.slice(0, 300) }]
        : [],
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
      lastEval: null,
    },
    env
  );

  const promoRes = evolve.promoteProposal(candidate.id, { cwd, repoRoot, env });
  if (!promoRes.promoted) {
    return {
      promoted: false,
      blocked: true,
      autoEligible,
      proposalId: candidate.id,
      reasons: (promoRes.gate && promoRes.gate.reasons) || [promoRes.error || 'Blocked by Eval-Gate'],
      gate: promoRes.gate,
    };
  }

  const promotedInstinct = readInstinctFile(
    path.join(getGlobalInstinctsDir(env), `${safeId}.md`),
    'global'
  );
  return {
    promoted: true,
    blocked: false,
    autoEligible,
    proposalId: candidate.id,
    gate: promoRes.gate,
    instinct: promotedInstinct,
  };
}

function recordObservation({ cwd = process.cwd(), sessionId, type, summary, detail = {}, env = process.env }) {
  const identity = resolveProjectIdentity(cwd);
  const dir = getProjectInstinctsDir(identity.projectHash, env);
  ensureDir(dir);
  const obsPath = path.join(dir, 'observations.jsonl');
  // Redact single-line & multi-line secrets BEFORE any truncation or persistence to disk
  const redactedSummary = redactPotentialSecrets(String(summary || ''));
  const redactedDetail = detail && typeof detail === 'object' ? redactSecretsInValue(detail) : {};
  const observation = {
    timestamp: new Date().toISOString(),
    sessionId: String(sessionId || 'unknown'),
    projectHash: identity.projectHash,
    type: String(type || 'note'),
    summary: redactedSummary.slice(0, 600),
    detail: redactedDetail,
  };
  fs.appendFileSync(obsPath, `${JSON.stringify(observation)}\n`, 'utf8');
  recordProjectMeta(identity, env);
  return { recorded: true, path: obsPath, observation };
}

function readObservations(obsPath) {
  if (!fs.existsSync(obsPath)) return [];
  const raw = fs.readFileSync(obsPath, 'utf8');
  const list = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = tryParseJson(line);
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      list.push(parsed.value);
    }
  }
  return list;
}

function extractRuleId(obs) {
  const d = obs.detail || {};
  const explicit = d.ruleId || obs.ruleId;
  if (explicit) {
    return String(explicit).trim().toUpperCase();
  }
  const text = `${obs.summary || ''} ${d.reason || ''}`;
  const bracketMatch = /\[((?:H\d{2}|SF\d{2})(?:\/(?:H\d{2}|SF\d{2}))*)\b[^\]]*\]/i.exec(text);
  return bracketMatch ? bracketMatch[1].toUpperCase() : '';
}

function normalizeSummaryText(summary) {
  let s = String(summary || '');
  if (!s.trim()) return '';
  s = s.replace(/"[^"\n]*"|'[^'\n]*'|`[^`\n]*`/g, '"<str>"');
  s = s.replace(/:\d+(?::\d+)?\b/g, ':<n>');
  s = s.replace(
    /\[[^\]]+\]|((?:file:\/\/\/|[A-Za-z]:\\|~\/|\.\.?\/|\/)[^\s:'",;)\]\}]+|\b(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+\.[A-Za-z0-9]{1,8}\b)/g,
    (full, pathPart) => (pathPart ? '<path>' : full)
  );
  s = s.replace(/\b\d+(?:\.\d+)?\b/g, '<n>');
  return s.trim().toLowerCase().replace(/\s+/g, ' ');
}

function isGenericObservationRuleId(ruleId) {
  const upper = String(ruleId || '').trim().toUpperCase();
  return !upper || upper === 'H20' || upper.startsWith('H20:');
}

function classifyErrorCategory(text) {
  const src = String(text || '');
  if (!src.trim()) return '';
  if (/\b(?:MODULE_NOT_FOUND|ERR_MODULE_NOT_FOUND|ImportError|ModuleNotFoundError)\b|cannot find module|no module named/i.test(src)) {
    return 'module-not-found';
  }
  if (/\b(?:ETIMEDOUT|ESOCKETTIMEDOUT)\b|timed?\s*out|deadline exceeded/i.test(src)) {
    return 'timeout';
  }
  if (/\bENOSPC\b|no space left on device|disk full/i.test(src)) {
    return 'disk-full';
  }
  if (/\b(?:EACCES|EPERM)\b|permission denied/i.test(src)) {
    return 'permission-denied';
  }
  if (/\bENOENT\b|no such file or directory/i.test(src)) {
    return 'file-not-found';
  }
  if (/\b(?:TS\d{4}|SyntaxError|TypeError|ReferenceError)\b|compilation failed|failed to compile|error\[E\d+\]|build failed/i.test(src)) {
    return 'compile-error';
  }
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN)\b|network error|fetch failed/i.test(src)) {
    return 'network-error';
  }
  if (/\b(?:AssertionError|ERR_ASSERTION)\b|\bFAIL\b|test failed/i.test(src)) {
    return 'test-failure';
  }
  return '';
}

function inferTargetClass(obs) {
  const d = obs.detail || {};
  const filePath = String(d.filePath || '').trim();
  if (filePath) {
    const ext = path.extname(filePath).toLowerCase().replace(/^\./, '');
    if (ext) return ext;
  }
  const tool = String(d.toolName || '').trim().toLowerCase();
  if (tool) return tool;
  return 'general';
}

function buildPatternKey(obs, canonicalType) {
  const d = obs.detail || {};
  const ruleId = extractRuleId(obs);
  const specificRuleId = isGenericObservationRuleId(ruleId) ? '' : ruleId;
  const normSummary = normalizeSummaryText(obs.summary);
  const normError = normalizeSummaryText(d.error || '');
  let rawKey = '';
  let label = '';

  if (d.pattern) {
    rawKey = String(d.pattern).trim().toLowerCase().replace(/\s+/g, ' ');
    label = String(d.pattern).trim();
  } else if (specificRuleId) {
    rawKey = specificRuleId.toLowerCase();
    label = specificRuleId;
  } else {
    const errorCategory = String(d.errorCategory || classifyErrorCategory(`${obs.summary || ''} ${d.error || ''}`)).trim().toLowerCase();
    const targetClass = inferTargetClass(obs);
    const rootCause = normError || normSummary;
    if (errorCategory) {
      const rootSig = rootCause ? crypto.createHash('sha256').update(rootCause).digest('hex').slice(0, 6) : '';
      rawKey = rootSig ? `${targetClass}:${errorCategory}:${rootSig}` : `${targetClass}:${errorCategory}`;
      label = `${errorCategory} (${targetClass})`;
    } else if (rootCause) {
      rawKey = targetClass !== 'general' ? `${targetClass}:${rootCause}` : rootCause;
      label = rootCause;
    }
  }

  const normalized = String(rawKey || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return null;
  const hash = crypto.createHash('sha256').update(`${canonicalType}:${normalized}`).digest('hex').slice(0, 6);
  return {
    groupKey: `${canonicalType}:${normalized}`,
    instinctId: sanitizeId(`${canonicalType}-${slugify(normalized, 30)}-${hash}`),
    label: String(label || canonicalType).trim(),
  };
}

function evaluateSessionObservations({ cwd = process.cwd(), sessionId, env = process.env } = {}) {
  const identity = resolveProjectIdentity(cwd);
  const dir = getProjectInstinctsDir(identity.projectHash, env);
  const observations = readObservations(path.join(dir, 'observations.jsonl'));
  const groups = new Map();

  for (const obs of observations) {
    const canonicalType = ELIGIBLE_OBS_TYPES.get(String(obs.type || '').toLowerCase());
    if (!canonicalType) continue;
    const keyInfo = buildPatternKey(obs, canonicalType);
    if (!keyInfo) continue;
    if (!groups.has(keyInfo.groupKey)) {
      groups.set(keyInfo.groupKey, { ...keyInfo, canonicalType, entries: [] });
    }
    groups.get(keyInfo.groupKey).entries.push(obs);
  }

  const promoted = [];
  for (const group of groups.values()) {
    const touchedBySession = !sessionId || group.entries.some((e) => e.sessionId === sessionId);
    if (!touchedBySession || group.entries.length < 2) continue;
    const count = group.entries.length;
    const tentativeConfidence = Math.min(0.95, Math.max(0.45, Number((0.40 + count * 0.10).toFixed(2))));
    const existingPath = path.join(dir, `${group.instinctId}.md`);
    const existing = fs.existsSync(existingPath) ? readInstinctFile(existingPath, 'project') : null;
    const confidence = existing ? Math.max(existing.confidence, tentativeConfidence) : tentativeConfidence;
    const latest = group.entries[group.entries.length - 1];
    const evidenceLines = group.entries
      .slice(-3)
      .map((e) => `- [${e.timestamp}] (${e.sessionId}) ${e.summary}`);
    const saved = upsertInstinct(
      {
        id: group.instinctId,
        title: `${group.canonicalType}: ${group.label}`,
        scope: 'project',
        confidence,
        tags: [group.canonicalType, ...(latest.detail?.tags || [])],
        stack: Array.isArray(latest.detail?.stack) ? latest.detail.stack : [],
        seenCount: count,
        action: latest.detail?.fixHint || latest.summary || `Prevent repeated ${group.canonicalType}: ${group.label}`,
        evidence: evidenceLines.join('\n'),
      },
      { cwd, env }
    );
    promoted.push(saved);
  }
  return { evaluatedCount: observations.length, instincts: promoted };
}

function pruneInstincts({ maxAgeDays = 30, cwd = process.cwd(), env = process.env } = {}) {
  const identity = resolveProjectIdentity(cwd);
  const dir = getProjectInstinctsDir(identity.projectHash, env);
  const cutoffMs = Date.now() - Math.max(0, maxAgeDays) * 86400 * 1000;
  const pruned = [];
  let kept = 0;

  for (const inst of listInstinctsInDir(dir, 'project')) {
    const parsedTime = inst.updatedAt ? Date.parse(inst.updatedAt) : NaN;
    const mtimeMs = fs.statSync(inst.filePath).mtimeMs;
    const ts = Number.isFinite(parsedTime) ? Math.min(parsedTime, mtimeMs) : mtimeMs;
    if (ts < cutoffMs) {
      fs.unlinkSync(inst.filePath);
      pruned.push(inst.id);
    } else {
      kept += 1;
    }
  }

  const obsPath = path.join(dir, 'observations.jsonl');
  if (fs.existsSync(obsPath)) {
    const remaining = readObservations(obsPath).filter((obs) => {
      const ts = Date.parse(obs.timestamp || '');
      return !Number.isFinite(ts) || ts >= cutoffMs;
    });
    const text = remaining.map((o) => JSON.stringify(o)).join('\n');
    atomicWriteFile(obsPath, text ? `${text}\n` : '');
  }

  return { pruned, kept };
}

module.exports = {
  ELIGIBLE_OBS_TYPES,
  getProjectInstinctsDir,
  getGlobalInstinctsDir,
  readObservations,
  extractRuleId,
  isGenericObservationRuleId,
  classifyErrorCategory,
  normalizeSummaryText,
  buildPatternKey,
  recordObservation,
  evaluateSessionObservations,
  listInstincts,
  upsertInstinct,
  promoteInstinct,
  pruneInstincts,
};
