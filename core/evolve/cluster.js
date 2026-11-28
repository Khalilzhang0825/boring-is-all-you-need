'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveDataDir, resolveProjectIdentity } = require('../memory/paths');
const {
  ELIGIBLE_OBS_TYPES,
  getProjectInstinctsDir,
  readObservations,
  extractRuleId,
  buildPatternKey,
} = require('../memory/instincts');

/**
 * Collect observations from the active project or across all tracked projects under dataDir.
 * @param {{ cwd?: string, allProjects?: boolean, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ projectHash: string, entries: object[], sources: string[] }}
 */
function collectObservations({ cwd = process.cwd(), allProjects = false, env = process.env } = {}) {
  const identity = resolveProjectIdentity(cwd);
  const dataDir = resolveDataDir(env);
  const sources = [];
  const entries = [];

  if (!allProjects) {
    const obsPath = path.join(getProjectInstinctsDir(identity.projectHash, env), 'observations.jsonl');
    if (fs.existsSync(obsPath)) {
      sources.push(obsPath);
      for (const obs of readObservations(obsPath)) {
        entries.push({ ...obs, projectHash: obs.projectHash || identity.projectHash });
      }
    }
    return { projectHash: identity.projectHash, entries, sources };
  }

  const projectsRoot = path.join(dataDir, 'instincts', 'projects');
  if (!fs.existsSync(projectsRoot)) {
    return { projectHash: identity.projectHash, entries, sources };
  }

  for (const dirent of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const obsPath = path.join(projectsRoot, dirent.name, 'observations.jsonl');
    if (!fs.existsSync(obsPath)) continue;
    sources.push(obsPath);
    for (const obs of readObservations(obsPath)) {
      entries.push({ ...obs, projectHash: obs.projectHash || dirent.name });
    }
  }

  return { projectHash: identity.projectHash, entries, sources };
}

/**
 * Infer recommended proposal kind from observation detail metadata.
 * @param {object[]} entries
 * @returns {'instinct' | 'guard-tuning' | 'skill-route'}
 */
function inferProposalKind(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const d = entries[i].detail || {};
    if (d.proposalKind === 'guard-tuning' || d.guardPattern) return 'guard-tuning';
    if (d.proposalKind === 'skill-route' || d.routePattern) return 'skill-route';
  }
  return 'instinct';
}

/**
 * Cluster eligible observations into normalized recurring failure patterns with cross-session
 * and cross-project attribution.
 * @param {{ cwd?: string, allProjects?: boolean, minCount?: number, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ totalObservations: number, eligibleObservations: number, clusters: object[] }}
 */
function clusterObservations({ cwd = process.cwd(), allProjects = false, minCount = 2, env = process.env } = {}) {
  const { entries } = collectObservations({ cwd, allProjects, env });
  const threshold = Math.max(1, Number(minCount) || 2);
  const groups = new Map();
  let eligibleCount = 0;

  for (const obs of entries) {
    const rawType = String(obs.type || '').toLowerCase();
    const isSilentCat = obs.detail && obs.detail.category === 'silent-failure';
    const canonicalType = isSilentCat ? 'silent-failure' : ELIGIBLE_OBS_TYPES.get(rawType);
    if (!canonicalType) continue;
    eligibleCount += 1;

    const keyInfo = buildPatternKey(obs, canonicalType);
    if (!keyInfo) continue;

    if (!groups.has(keyInfo.groupKey)) {
      groups.set(keyInfo.groupKey, {
        clusterKey: keyInfo.groupKey,
        instinctId: keyInfo.instinctId,
        canonicalType,
        label: keyInfo.label,
        ruleId: extractRuleId(obs),
        entries: [],
      });
    }
    const g = groups.get(keyInfo.groupKey);
    if (!g.ruleId) {
      g.ruleId = extractRuleId(obs);
    }
    g.entries.push(obs);
  }

  const clusters = [];
  for (const g of groups.values()) {
    if (g.entries.length < threshold) continue;
    const sessions = Array.from(new Set(g.entries.map((e) => String(e.sessionId || 'unknown'))));
    const projects = Array.from(new Set(g.entries.map((e) => String(e.projectHash || 'unknown'))));
    const latest = g.entries[g.entries.length - 1];
    const kind = inferProposalKind(g.entries);
    const confidence = Math.min(
      0.95,
      Math.max(0.55, Number((0.45 + g.entries.length * 0.1 + (projects.length >= 2 ? 0.1 : 0)).toFixed(2)))
    );
    const recommendedScope = projects.length >= 2 || confidence >= 0.85 ? 'global' : 'project';

    clusters.push({
      clusterKey: g.clusterKey,
      instinctId: g.instinctId,
      canonicalType: g.canonicalType,
      label: g.label,
      ruleId: g.ruleId || '',
      kind,
      recommendedScope,
      confidence,
      evidenceCount: g.entries.length,
      sessions,
      projects,
      latestDetail: latest.detail || {},
      latestSummary: latest.summary || '',
      recentEvidence: g.entries.slice(-5).map((e) => ({
        timestamp: e.timestamp || null,
        sessionId: e.sessionId || 'unknown',
        projectHash: e.projectHash || 'unknown',
        type: e.type || g.canonicalType,
        summary: e.summary || '',
      })),
    });
  }

  clusters.sort((a, b) => {
    if (b.evidenceCount !== a.evidenceCount) return b.evidenceCount - a.evidenceCount;
    return b.confidence - a.confidence;
  });

  return {
    totalObservations: entries.length,
    eligibleObservations: eligibleCount,
    clusters,
  };
}

module.exports = {
  collectObservations,
  clusterObservations,
};
