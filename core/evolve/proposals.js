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
} = require('../memory/paths');
const { clusterObservations } = require('./cluster');
const { redactSecretsInValue } = require('../memory/secrets');

function getEvolveRoot(env = process.env) {
  return path.join(resolveDataDir(env), 'evolve');
}

function getProposalsDir(env = process.env) {
  return path.join(getEvolveRoot(env), 'proposals');
}

function getSnapshotsDir(env = process.env) {
  return path.join(getEvolveRoot(env), 'snapshots');
}

function getOverridesPath(env = process.env) {
  return path.join(getEvolveRoot(env), 'overrides.json');
}

function getTelemetryPath(env = process.env) {
  return path.join(getEvolveRoot(env), 'telemetry.json');
}

function getSurfacingPath(env = process.env) {
  return path.join(getEvolveRoot(env), 'surfacing.json');
}

function readSurfacingState(env = process.env) {
  const filePath = getSurfacingPath(env);
  if (!fs.existsSync(filePath)) return {};
  const parsed = tryParseJson(fs.readFileSync(filePath, 'utf8'));
  return parsed.ok && parsed.value && typeof parsed.value === 'object' ? parsed.value : {};
}

function writeSurfacingState(map, env = process.env) {
  const filePath = getSurfacingPath(env);
  atomicWriteFile(filePath, `${JSON.stringify(map || {}, null, 2)}\n`);
  return filePath;
}

function buildProposalEvidenceKey(proposal) {
  const version = Number(proposal && proposal.version) || 1;
  const count = Number(proposal && proposal.evidenceCount) || 0;
  const sessCount = Array.isArray(proposal && proposal.sessions) ? proposal.sessions.length : 0;
  return `${version}:${count}:${sessCount}`;
}

/**
 * Return a single concise one-line RSI notice for the top mature unsurfaced pending proposal
 * belonging to `cwd`, recording its evidence fingerprint so identical evidence does not spam.
 */
function consumeNextSessionStartRsiNotice({ cwd = process.cwd(), env = process.env } = {}) {
  if (env && env.HARNESS_EVOLVE_OVERRIDES === 'off') {
    return '';
  }
  const identity = resolveProjectIdentity(cwd);
  const pending = listProposals({ status: 'pending', env }).filter((p) => {
    const isForProject =
      p.scope === 'global' ||
      p.targetProjectHash === identity.projectHash ||
      (!p.targetProjectHash && p.projectHash === identity.projectHash);
    if (!isForProject) return false;
    const sessCount = Array.isArray(p.sessions) ? p.sessions.length : 0;
    const evCount = Number(p.evidenceCount) || 0;
    return sessCount >= 2 || evCount >= 2;
  });
  if (pending.length === 0) {
    return '';
  }

  const surfacing = readSurfacingState(env);
  const unsurfaced = pending.filter((p) => surfacing[p.id] !== buildProposalEvidenceKey(p));
  if (unsurfaced.length === 0) {
    return '';
  }

  unsurfaced.sort((a, b) => {
    if ((b.confidence || 0) !== (a.confidence || 0)) return (b.confidence || 0) - (a.confidence || 0);
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const top = unsurfaced[0];
  surfacing[top.id] = buildProposalEvidenceKey(top);
  writeSurfacingState(surfacing, env);

  const sessionCount = Array.isArray(top.sessions) && top.sessions.length > 0
    ? top.sessions.length
    : (Number(top.evidenceCount) || 2);
  const extraCount = unsurfaced.length - 1;
  const extraText = extraCount > 0 ? `, +${extraCount} more` : '';
  const targetLabel = top.scope === 'global' ? `global/${identity.projectName}` : identity.projectName;
  return `[Governed RSI] Pending proposal ${top.id} (project=${targetLabel}, sessions=${sessionCount}${extraText}) — run \`harness evolve review ${top.id}\` to inspect, approve, or reject.`;
}

/**
 * Deterministic token estimate (conservative for mixed English/CJK UTF-8 text).
 * @param {string} text
 * @returns {number}
 */
function estimateTokens(text) {
  const bytes = Buffer.byteLength(String(text || ''), 'utf8');
  if (bytes === 0) return 0;
  return Math.ceil(bytes / 3.5);
}

function buildProposalDedupeKey({ scope = 'project', targetProjectHash = '', kind = 'instinct', clusterKey = '' }) {
  const normScope = scope === 'global' ? 'global' : 'project';
  const normProject = normScope === 'global' ? 'global' : String(targetProjectHash || 'unknown');
  return `${normScope}:${normProject}:${String(kind || 'instinct')}:${String(clusterKey || '')}`;
}

function validateProposalPayload(proposal) {
  if (!proposal || typeof proposal !== 'object') {
    return { ok: false, reason: 'Proposal must be an object' };
  }
  const kind = String(proposal.kind || '');
  const payload = proposal.payload;
  if (!payload || typeof payload !== 'object') {
    return { ok: false, reason: `Proposal (${kind || 'unknown'}) is missing payload object` };
  }

  const hasInstinct = Boolean(payload.instinct && typeof payload.instinct === 'object');
  const hasRule = Boolean(payload.rule && typeof payload.rule === 'object');
  const hasSynonym = Boolean(payload.synonym && typeof payload.synonym === 'object');

  if (kind === 'instinct') {
    if (!hasInstinct || hasRule || hasSynonym) {
      return { ok: false, reason: 'Discriminated payload mismatch: kind "instinct" requires only payload.instinct' };
    }
    const inst = payload.instinct;
    const rawId = String(inst.id || '').trim();
    if (!rawId || !String(inst.title || '').trim() || !String(inst.action || '').trim()) {
      return { ok: false, reason: 'payload.instinct requires non-empty id, title, and action' };
    }
    const safeId = sanitizeId(rawId, '');
    if (!safeId || safeId !== rawId) {
      return { ok: false, reason: `payload.instinct.id "${rawId}" is invalid or non-canonical` };
    }
    return { ok: true, reason: 'Valid instinct payload' };
  }

  if (kind === 'guard-tuning') {
    if (!hasRule || hasInstinct || hasSynonym) {
      return { ok: false, reason: 'Discriminated payload mismatch: kind "guard-tuning" requires only payload.rule' };
    }
    const r = payload.rule;
    if (!String(r.id || '').trim() || !String(r.pattern || '').trim()) {
      return { ok: false, reason: 'payload.rule requires non-empty id and pattern' };
    }
    if (r.matchType && r.matchType !== 'bash' && r.matchType !== 'file') {
      return { ok: false, reason: `Invalid guard rule matchType "${r.matchType}"` };
    }
    if (r.decision && r.decision !== 'block' && r.decision !== 'warn') {
      return { ok: false, reason: `Invalid guard rule decision "${r.decision}"` };
    }
    return { ok: true, reason: 'Valid guard-tuning payload' };
  }

  if (kind === 'skill-route') {
    if (!hasSynonym || hasInstinct || hasRule) {
      return { ok: false, reason: 'Discriminated payload mismatch: kind "skill-route" requires only payload.synonym' };
    }
    const s = payload.synonym;
    if (!Array.isArray(s.patterns) || s.patterns.length === 0 || !Array.isArray(s.tokens) || s.tokens.length === 0) {
      return { ok: false, reason: 'payload.synonym requires non-empty patterns and tokens arrays' };
    }
    return { ok: true, reason: 'Valid skill-route payload' };
  }

  return { ok: false, reason: `Unsupported proposal kind "${kind}"` };
}

function isOverrideEffectiveForProject(entry, activeProjectHash) {
  if (!entry || typeof entry !== 'object') return false;
  const scope = entry.scope ? String(entry.scope) : '';
  const targetHash = entry.targetProjectHash ? String(entry.targetProjectHash) : '';
  if (scope === 'global') return true;
  if (scope === 'project' || targetHash) {
    return Boolean(activeProjectHash) && targetHash === activeProjectHash;
  }
  // Fail closed: unscoped override entries lacking both scope and targetProjectHash are never applied globally
  return false;
}

/**
 * Unified project-scoped override loader shared by PreToolUse guards, H07 SkillRouter, and Eval-Gate.
 */
function loadEffectiveOverrides({ cwd = process.cwd(), projectHash = '', env = process.env } = {}) {
  if (env && env.HARNESS_EVOLVE_OVERRIDES === 'off') {
    return { version: 1, projectHash: '', guardRules: [], skillSynonyms: [] };
  }
  const activeHash = String(projectHash || resolveProjectIdentity(cwd).projectHash);
  const raw = readOverrides(env);
  return {
    version: 1,
    projectHash: activeHash,
    guardRules: raw.guardRules.filter((r) => isOverrideEffectiveForProject(r, activeHash)),
    skillSynonyms: raw.skillSynonyms.filter((s) => isOverrideEffectiveForProject(s, activeHash)),
  };
}

function readOverrides(env = process.env) {
  const filePath = getOverridesPath(env);
  if (!fs.existsSync(filePath)) {
    return { version: 1, guardRules: [], skillSynonyms: [] };
  }
  const parsed = tryParseJson(fs.readFileSync(filePath, 'utf8'));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    return { version: 1, guardRules: [], skillSynonyms: [] };
  }
  const v = parsed.value;
  return {
    version: 1,
    guardRules: Array.isArray(v.guardRules) ? v.guardRules : [],
    skillSynonyms: Array.isArray(v.skillSynonyms) ? v.skillSynonyms : [],
  };
}

function writeOverrides(overrides, env = process.env) {
  const filePath = getOverridesPath(env);
  const normalized = {
    version: 1,
    guardRules: Array.isArray(overrides.guardRules) ? overrides.guardRules : [],
    skillSynonyms: Array.isArray(overrides.skillSynonyms) ? overrides.skillSynonyms : [],
  };
  atomicWriteFile(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  return filePath;
}

function readTelemetry(env = process.env) {
  const filePath = getTelemetryPath(env);
  if (!fs.existsSync(filePath)) {
    return {
      totalGateRuns: 0,
      gatePassCount: 0,
      gateFailCount: 0,
      lastEvalAt: null,
      lastEvalPassRate: null,
      lastEvalPassed: 0,
      lastEvalTotal: 0,
      lastProposalId: null,
    };
  }
  const parsed = tryParseJson(fs.readFileSync(filePath, 'utf8'));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    return {
      totalGateRuns: 0,
      gatePassCount: 0,
      gateFailCount: 0,
      lastEvalAt: null,
      lastEvalPassRate: null,
      lastEvalPassed: 0,
      lastEvalTotal: 0,
      lastProposalId: null,
    };
  }
  return parsed.value;
}

function writeTelemetry(telemetry, env = process.env) {
  const filePath = getTelemetryPath(env);
  atomicWriteFile(filePath, `${JSON.stringify(telemetry, null, 2)}\n`);
  return filePath;
}

function listProposals({ status = 'all', env = process.env } = {}) {
  const dir = getProposalsDir(env);
  if (!fs.existsSync(dir)) return [];
  const items = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const filePath = path.join(dir, entry.name);
    const parsed = tryParseJson(fs.readFileSync(filePath, 'utf8'));
    if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') continue;
    if (status !== 'all' && parsed.value.status !== status) continue;
    items.push({ ...parsed.value, filePath });
  }
  return items.sort((a, b) => String(b.updatedAt || b.createdAt || '').localeCompare(String(a.updatedAt || a.createdAt || '')));
}

function getProposal(id, { env = process.env } = {}) {
  const rawId = String(id || '').trim();
  if (!rawId) return null;
  const all = listProposals({ status: 'all', env });
  const exact = all.find((p) => p.id === rawId);
  if (exact) return exact;
  const prefixMatches = all.filter((p) => p.id.startsWith(rawId));
  if (prefixMatches.length === 1) return prefixMatches[0];
  return null;
}

function saveProposal(proposal, env = process.env) {
  const dir = getProposalsDir(env);
  ensureDir(dir);
  const safeId = sanitizeId(proposal.id, 'prop');
  const filePath = path.join(dir, `${safeId}.json`);
  const copy = redactSecretsInValue({ ...proposal, id: safeId });
  delete copy.filePath;
  atomicWriteFile(filePath, `${JSON.stringify(copy, null, 2)}\n`);
  return { ...copy, filePath };
}

function buildPayloadFromCluster(cluster) {
  const d = cluster.latestDetail || {};
  if (cluster.kind === 'guard-tuning') {
    const matchType = d.matchType === 'file' ? 'file' : 'bash';
    const pattern = String(d.guardPattern || d.pattern || cluster.label || '').trim();
    const decision = d.decision === 'warn' ? 'warn' : 'block';
    const message = String(
      d.fixHint || d.message || `[Governed Guard] Blocked recurring risky pattern (${cluster.label}).`
    ).trim();
    return {
      rule: {
        id: sanitizeId(`evolve-${slugify(cluster.label, 24)}`),
        matchType,
        pattern,
        decision,
        message,
      },
    };
  }

  if (cluster.kind === 'skill-route') {
    const patterns = Array.isArray(d.routePatterns)
      ? d.routePatterns.map(String)
      : [String(d.routePattern || cluster.label).trim().toLowerCase()];
    const tokens = Array.isArray(d.routeTokens)
      ? d.routeTokens.map(String)
      : [String(d.targetSkill || cluster.label).trim().toLowerCase()];
    return {
      synonym: {
        id: sanitizeId(d.synonymId || `syn-${slugify(cluster.label, 24)}`),
        patterns: patterns.filter(Boolean),
        tokens: tokens.filter(Boolean),
      },
    };
  }

  const action = String(
    d.fixHint || cluster.latestSummary || `Prevent repeated ${cluster.canonicalType}: ${cluster.label}`
  ).trim();
  return {
    instinct: {
      id: cluster.instinctId,
      title: `${cluster.canonicalType}: ${cluster.label}`,
      scope: cluster.recommendedScope,
      confidence: Math.max(0.75, cluster.confidence),
      tags: Array.from(new Set([cluster.canonicalType, ...(Array.isArray(d.tags) ? d.tags : [])])),
      stack: Array.isArray(d.stack) ? d.stack : [],
      seenCount: cluster.evidenceCount,
      sourceProjects: cluster.projects,
      action,
    },
  };
}

function computeProposalTokenDelta(kind, payload) {
  if (kind === 'instinct' && payload && payload.instinct) {
    const line = `- [${payload.instinct.scope}:${payload.instinct.confidence}] **${payload.instinct.title}**: ${payload.instinct.action}`;
    return estimateTokens(line);
  }
  // guard-tuning and skill-route live in deterministic runtime overrides, adding 0 idle prompt tokens
  return 0;
}

function describeExpectedGain(cluster) {
  if (cluster.kind === 'guard-tuning') {
    return `Deterministically intercept recurring ${cluster.canonicalType} ("${cluster.label}", seen ${cluster.evidenceCount}x across ${cluster.sessions.length} session(s)) at PreToolUse with 0 idle prompt tokens.`;
  }
  if (cluster.kind === 'skill-route') {
    return `Improve H07 SkillRouter recall for "${cluster.label}" (seen ${cluster.evidenceCount}x) with 0 idle prompt tokens.`;
  }
  return `Surface learned guardrail in SessionStart to prevent repeat "${cluster.label}" failures (seen ${cluster.evidenceCount}x across ${cluster.sessions.length} session(s) / ${cluster.projects.length} project(s)).`;
}

/**
 * Generate structured candidate proposals from clustered observations.
 * Existing pending/promoted proposals for the same clusterKey are updated/preserved rather than duplicated.
 * @param {{ cwd?: string, allProjects?: boolean, minCount?: number, env?: NodeJS.ProcessEnv }} [options]
 */
function generateProposals({ cwd = process.cwd(), allProjects = false, minCount = 2, env = process.env } = {}) {
  const identity = resolveProjectIdentity(cwd);
  const clustered = clusterObservations({ cwd, allProjects, minCount, env });
  const existing = listProposals({ status: 'all', env });
  const now = new Date().toISOString();
  const created = [];
  const updated = [];
  const skipped = [];

  for (const cluster of clustered.clusters) {
    const scope = cluster.recommendedScope === 'global' && cluster.projects.length >= 2 ? 'global' : 'project';
    const targetProjectHash = scope === 'global'
      ? 'global'
      : String((cluster.projects && cluster.projects[0]) || identity.projectHash);
    const dedupeKey = buildProposalDedupeKey({
      scope,
      targetProjectHash,
      kind: cluster.kind,
      clusterKey: cluster.clusterKey,
    });

    const matchesScopeAndCluster = (p) => {
      const pScope = p.scope === 'global' ? 'global' : 'project';
      const pTarget = pScope === 'global' ? 'global' : String(p.targetProjectHash || p.projectHash || '');
      return pScope === scope && pTarget === targetProjectHash && p.clusterKey === cluster.clusterKey;
    };

    const promotedMatch = existing.find(
      (p) =>
        p.status === 'promoted' &&
        matchesScopeAndCluster(p) &&
        p.kind === cluster.kind
    );
    if (promotedMatch) {
      skipped.push({ clusterKey: cluster.clusterKey, dedupeKey, reason: 'already_promoted', proposalId: promotedMatch.id });
      continue;
    }

    const dismissedMatch = existing.find(
      (p) =>
        (p.status === 'rejected' || p.status === 'rolled_back') &&
        matchesScopeAndCluster(p) &&
        p.kind === cluster.kind &&
        cluster.evidenceCount <= (p.evidenceCount || 0)
    );
    if (dismissedMatch) {
      skipped.push({ clusterKey: cluster.clusterKey, dedupeKey, reason: dismissedMatch.status, proposalId: dismissedMatch.id });
      continue;
    }

    const pendingMatch =
      existing.find((p) => p.status === 'pending' && matchesScopeAndCluster(p) && p.kind === cluster.kind) ||
      existing.find((p) => p.status === 'pending' && matchesScopeAndCluster(p));

    const payload = buildPayloadFromCluster({ ...cluster, recommendedScope: scope });
    const estimatedTokenDelta = computeProposalTokenDelta(cluster.kind, payload);
    const expectedGain = describeExpectedGain(cluster);

    if (pendingMatch) {
      const kindChanged = pendingMatch.kind !== cluster.kind;
      const nextVersion = kindChanged ? (Number(pendingMatch.version) || 1) + 1 : (Number(pendingMatch.version) || 1);
      const next = saveProposal(
        {
          ...pendingMatch,
          kind: cluster.kind,
          scope,
          targetProjectHash,
          projectHash: targetProjectHash === 'global' ? identity.projectHash : targetProjectHash,
          dedupeKey,
          version: nextVersion,
          title: `${cluster.kind}: ${cluster.label}`,
          confidence: cluster.confidence,
          evidenceCount: cluster.evidenceCount,
          sessions: cluster.sessions,
          projects: cluster.projects,
          expectedGain,
          estimatedTokenDelta,
          payload,
          evidence: cluster.recentEvidence,
          lastEval: kindChanged ? null : pendingMatch.lastEval,
          updatedAt: now,
        },
        env
      );
      updated.push(next);
      continue;
    }

    const hash = crypto.createHash('sha256').update(dedupeKey).digest('hex').slice(0, 8);
    const id = sanitizeId(`prop-${cluster.kind}-${slugify(cluster.label, 20)}-${hash}`);
    const proposal = saveProposal(
      {
        id,
        dedupeKey,
        clusterKey: cluster.clusterKey,
        projectHash: targetProjectHash === 'global' ? identity.projectHash : targetProjectHash,
        targetProjectHash,
        kind: cluster.kind,
        scope,
        version: 1,
        status: 'pending',
        title: `${cluster.kind}: ${cluster.label}`,
        canonicalType: cluster.canonicalType,
        ruleId: cluster.ruleId,
        confidence: cluster.confidence,
        evidenceCount: cluster.evidenceCount,
        sessions: cluster.sessions,
        projects: cluster.projects,
        expectedGain,
        estimatedTokenDelta,
        payload,
        evidence: cluster.recentEvidence,
        createdAt: now,
        updatedAt: now,
        lastEval: null,
      },
      env
    );
    created.push(proposal);
  }

  return {
    totalObservations: clustered.totalObservations,
    eligibleObservations: clustered.eligibleObservations,
    clustersMatched: clustered.clusters.length,
    created,
    updated,
    skipped,
    investigations: clustered.investigations || [],
  };
}

/**
 * Format a human-readable diff preview showing exactly what promoting this proposal will change.
 * @param {object} proposal
 * @param {{ env?: NodeJS.ProcessEnv }} [options]
 * @returns {string}
 */
function formatProposalDiff(proposal, { env = process.env } = {}) {
  if (!proposal) return 'Proposal not found.';
  const lines = [
    `Proposal: ${proposal.id} [${proposal.status}]`,
    `Kind: ${proposal.kind} | Scope: ${proposal.scope} | Confidence: ${proposal.confidence}`,
    `Evidence: ${proposal.evidenceCount} occurrence(s) across ${proposal.sessions.length} session(s), ${proposal.projects.length} project(s)`,
    `Expected Gain: ${proposal.expectedGain}`,
    `Estimated Idle Context Delta: +${proposal.estimatedTokenDelta} token(s)`,
    '--- Planned Change ---',
  ];

  if (proposal.kind === 'instinct' && proposal.payload && proposal.payload.instinct) {
    const inst = proposal.payload.instinct;
    const targetSub = inst.scope === 'global'
      ? path.join('instincts', 'global', `${inst.id}.md`)
      : path.join('instincts', 'projects', proposal.projectHash || 'project', `${inst.id}.md`);
    lines.push(`+ FILE: ${path.join(resolveDataDir(env), targetSub)}`);
    lines.push(`+ Title: ${inst.title}`);
    lines.push(`+ Action: ${inst.action}`);
  } else if (proposal.kind === 'guard-tuning' && proposal.payload && proposal.payload.rule) {
    const r = proposal.payload.rule;
    lines.push(`+ OVERRIDE: ${getOverridesPath(env)} -> guardRules[]`);
    lines.push(`+   id=${r.id} matchType=${r.matchType} decision=${r.decision} pattern=/${r.pattern}/i`);
    lines.push(`+   message="${r.message}"`);
  } else if (proposal.kind === 'skill-route' && proposal.payload && proposal.payload.synonym) {
    const s = proposal.payload.synonym;
    lines.push(`+ OVERRIDE: ${getOverridesPath(env)} -> skillSynonyms[]`);
    lines.push(`+   patterns=${JSON.stringify(s.patterns)} -> tokens=${JSON.stringify(s.tokens)}`);
  }

  return lines.join('\n');
}

module.exports = {
  getEvolveRoot,
  getProposalsDir,
  getSnapshotsDir,
  getOverridesPath,
  getTelemetryPath,
  getSurfacingPath,
  consumeNextSessionStartRsiNotice,
  buildProposalDedupeKey,
  validateProposalPayload,
  isOverrideEffectiveForProject,
  loadEffectiveOverrides,
  estimateTokens,
  readOverrides,
  writeOverrides,
  readTelemetry,
  writeTelemetry,
  listProposals,
  getProposal,
  saveProposal,
  generateProposals,
  formatProposalDiff,
};
