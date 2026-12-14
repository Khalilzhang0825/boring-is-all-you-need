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
    const activeMatch = existing.find(
      (p) => p.clusterKey === cluster.clusterKey && (p.status === 'pending' || p.status === 'promoted')
    );
    if (activeMatch && activeMatch.status === 'promoted') {
      skipped.push({ clusterKey: cluster.clusterKey, reason: 'already_promoted', proposalId: activeMatch.id });
      continue;
    }

    const dismissedMatch = existing.find(
      (p) =>
        p.clusterKey === cluster.clusterKey &&
        (p.status === 'rejected' || p.status === 'rolled_back') &&
        cluster.evidenceCount <= (p.evidenceCount || 0)
    );
    if (dismissedMatch) {
      skipped.push({ clusterKey: cluster.clusterKey, reason: dismissedMatch.status, proposalId: dismissedMatch.id });
      continue;
    }

    const payload = buildPayloadFromCluster(cluster);
    const estimatedTokenDelta = computeProposalTokenDelta(cluster.kind, payload);
    const expectedGain = describeExpectedGain(cluster);

    if (activeMatch && activeMatch.status === 'pending') {
      const next = saveProposal(
        {
          ...activeMatch,
          scope: cluster.recommendedScope,
          confidence: cluster.confidence,
          evidenceCount: cluster.evidenceCount,
          sessions: cluster.sessions,
          projects: cluster.projects,
          expectedGain,
          estimatedTokenDelta,
          payload,
          evidence: cluster.recentEvidence,
          updatedAt: now,
        },
        env
      );
      updated.push(next);
      continue;
    }

    const hash = crypto.createHash('sha256').update(`${cluster.clusterKey}:${cluster.kind}`).digest('hex').slice(0, 8);
    const id = sanitizeId(`prop-${cluster.kind}-${slugify(cluster.label, 20)}-${hash}`);
    const proposal = saveProposal(
      {
        id,
        clusterKey: cluster.clusterKey,
        projectHash: identity.projectHash,
        kind: cluster.kind,
        scope: cluster.recommendedScope,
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
