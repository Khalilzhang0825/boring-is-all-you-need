'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveDataDir, resolveProjectIdentity } = require('../memory/paths');
const { isPrivateWorkspace, resolveStoredProjectRoot } = require('../memory/private-workspace');
const {
  ELIGIBLE_OBS_TYPES,
  getProjectInstinctsDir,
  readObservations,
  extractRuleId,
  isGenericObservationRuleId,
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
    const storedRoot = resolveStoredProjectRoot(dirent.name, env);
    if (isPrivateWorkspace(storedRoot, { env, projectHash: dirent.name }).isPrivate) {
      continue;
    }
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

function normalizePathForMatch(filePath) {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  return raw.replace(/\\/g, '/').toLowerCase();
}

function filePathsCorrelate(incidentPath, editedPath) {
  const inc = normalizePathForMatch(incidentPath);
  const edt = normalizePathForMatch(editedPath);
  if (!inc) return Boolean(edt);
  if (!edt) return false;
  if (inc === edt) return true;
  return inc.endsWith(`/${edt}`) || edt.endsWith(`/${inc}`) || path.basename(inc) === path.basename(edt);
}

function hasExplicitRepairAnnotation(obs, canonicalType) {
  if (canonicalType === 'user-correction') return true;
  const d = obs.detail || {};
  return Boolean(
    (typeof d.fixHint === 'string' && d.fixHint.trim()) ||
    (typeof d.repairNote === 'string' && d.repairNote.trim()) ||
    d.verifiedFix === true ||
    d.explicitFix === true
  );
}

/**
 * Fold per-session chronological observations into deduplicated incidents and correlate
 * deterministic repair evidence:
 *   1) incident -> successful file-edit on target file -> verification-pass (exit code 0), OR
 *   2) explicit user-correction / repair annotation.
 */
function buildSessionIncidents(entries) {
  const bySession = new Map();
  for (const obs of entries) {
    const projectHash = String(obs.projectHash || 'unknown');
    const sessionId = String(obs.sessionId || 'unknown');
    const streamKey = `${projectHash}::${sessionId}`;
    if (!bySession.has(streamKey)) {
      bySession.set(streamKey, []);
    }
    bySession.get(streamKey).push(obs);
  }

  const allIncidents = [];
  let eligibleCount = 0;

  for (const sessionEntries of bySession.values()) {
    const openIncidents = new Map();
    const closedIncidents = [];

    for (const obs of sessionEntries) {
      const rawType = String(obs.type || '').toLowerCase();
      const d = obs.detail || {};

      if (rawType === 'file-edit' || rawType === 'file_edit') {
        const editPath = String(d.filePath || '');
        for (const inc of openIncidents.values()) {
          if (filePathsCorrelate(inc.targetFile, editPath)) {
            inc.hasEditAfter = true;
            inc.repairedFile = editPath || inc.repairedFile;
          }
        }
        continue;
      }

      if (rawType === 'verification-pass' || rawType === 'verification_pass') {
        const exitCode = d.exitCode === undefined ? 0 : Number(d.exitCode);
        if (exitCode !== 0) continue;
        for (const [key, inc] of Array.from(openIncidents.entries())) {
          if (inc.hasEditAfter) {
            inc.hasVerifyAfter = true;
            inc.verified = true;
            inc.repairMethod = 'edit-and-verify';
            inc.verifyCommand = String(d.command || obs.summary || '');
            closedIncidents.push(inc);
            openIncidents.delete(key);
          }
        }
        continue;
      }

      const isSilentCat = d.category === 'silent-failure';
      const canonicalType = isSilentCat ? 'silent-failure' : ELIGIBLE_OBS_TYPES.get(rawType);
      if (!canonicalType) continue;
      eligibleCount += 1;

      const keyInfo = buildPatternKey(obs, canonicalType);
      if (!keyInfo) continue;

      const rawRuleId = extractRuleId(obs);
      const specificRuleId = isGenericObservationRuleId(rawRuleId) ? '' : rawRuleId;
      const explicitRepair = hasExplicitRepairAnnotation(obs, canonicalType);
      const existingOpen = openIncidents.get(keyInfo.groupKey);

      if (existingOpen && canonicalType !== 'user-correction') {
        // Fold consecutive retries of the same unresolved incident into a single incident count
        existingOpen.rawCount += 1;
        existingOpen.entries.push(obs);
        if (!existingOpen.ruleId && specificRuleId) {
          existingOpen.ruleId = specificRuleId;
        }
        if (!existingOpen.targetFile && d.filePath) {
          existingOpen.targetFile = String(d.filePath);
        }
        if (explicitRepair && !existingOpen.verified) {
          existingOpen.verified = true;
          existingOpen.repairMethod = 'explicit-correction';
        }
        continue;
      }

      const inc = {
        clusterKey: keyInfo.groupKey,
        instinctId: keyInfo.instinctId,
        canonicalType,
        label: keyInfo.label,
        ruleId: specificRuleId,
        projectHash: String(obs.projectHash || 'unknown'),
        sessionId: String(obs.sessionId || 'unknown'),
        targetFile: String(d.filePath || ''),
        rawCount: 1,
        entries: [obs],
        hasEditAfter: false,
        hasVerifyAfter: false,
        verified: explicitRepair,
        repairMethod: explicitRepair ? 'explicit-correction' : 'none',
        repairedFile: '',
        verifyCommand: '',
      };

      if (canonicalType === 'user-correction') {
        closedIncidents.push(inc);
      } else {
        openIncidents.set(keyInfo.groupKey, inc);
      }
    }

    for (const inc of openIncidents.values()) {
      closedIncidents.push(inc);
    }
    allIncidents.push(...closedIncidents);
  }

  return { incidents: allIncidents, eligibleObservations: eligibleCount };
}

/**
 * Cluster eligible observations into normalized recurring incident patterns with retry folding,
 * cross-session/cross-project attribution, and deterministic repair-evidence qualification.
 * @param {{ cwd?: string, allProjects?: boolean, minCount?: number, minSessions?: number, env?: NodeJS.ProcessEnv }} [options]
 * @returns {{ totalObservations: number, eligibleObservations: number, clusters: object[], investigations: object[] }}
 */
function clusterObservations({
  cwd = process.cwd(),
  allProjects = false,
  minCount = 2,
  minSessions,
  env = process.env,
} = {}) {
  const { entries } = collectObservations({ cwd, allProjects, env });
  const threshold = Math.max(1, Number(minCount) || 2);
  const sessionThreshold = Number.isFinite(Number(minSessions))
    ? Math.max(1, Number(minSessions))
    : Math.min(threshold, 2);

  const { incidents, eligibleObservations } = buildSessionIncidents(entries);
  const groups = new Map();

  for (const inc of incidents) {
    if (!groups.has(inc.clusterKey)) {
      groups.set(inc.clusterKey, {
        clusterKey: inc.clusterKey,
        instinctId: inc.instinctId,
        canonicalType: inc.canonicalType,
        label: inc.label,
        ruleId: inc.ruleId || '',
        incidents: [],
        entries: [],
      });
    }
    const g = groups.get(inc.clusterKey);
    if (!g.ruleId && inc.ruleId) g.ruleId = inc.ruleId;
    g.incidents.push(inc);
    g.entries.push(...inc.entries);
  }

  const clusters = [];
  const investigations = [];

  for (const g of groups.values()) {
    const incidentCount = g.incidents.length;
    const rawOccurrenceCount = g.incidents.reduce((sum, inc) => sum + inc.rawCount, 0);
    const sessions = Array.from(new Set(g.incidents.map((inc) => inc.sessionId)));
    const projects = Array.from(new Set(g.incidents.map((inc) => inc.projectHash)));
    const verifiedIncidents = g.incidents.filter((inc) => inc.verified);
    const hasValidRepairEvidence = verifiedIncidents.length > 0;
    const repairMethod = verifiedIncidents.some((inc) => inc.repairMethod === 'edit-and-verify')
      ? 'edit-and-verify'
      : (hasValidRepairEvidence ? 'explicit-correction' : 'none');

    const latest = g.entries[g.entries.length - 1];
    const kind = inferProposalKind(g.entries);
    const confidence = Math.min(
      0.95,
      Math.max(0.55, Number((0.45 + incidentCount * 0.1 + (projects.length >= 2 ? 0.1 : 0)).toFixed(2)))
    );
    // Strict project-scoped default: never recommend global without multi-project evidence
    const recommendedScope = projects.length >= 2 ? 'global' : 'project';

    const record = {
      clusterKey: g.clusterKey,
      instinctId: g.instinctId,
      canonicalType: g.canonicalType,
      label: g.label,
      ruleId: g.ruleId || '',
      kind,
      recommendedScope,
      confidence,
      evidenceCount: incidentCount,
      rawOccurrenceCount,
      sessions,
      projects,
      hasValidRepairEvidence,
      repairEvidence: {
        verified: hasValidRepairEvidence,
        method: repairMethod,
        repairSessions: Array.from(new Set(verifiedIncidents.map((inc) => inc.sessionId))),
        details: verifiedIncidents.slice(-3).map((inc) => ({
          sessionId: inc.sessionId,
          method: inc.repairMethod,
          repairedFile: inc.repairedFile || inc.targetFile || '',
          verifyCommand: inc.verifyCommand || '',
        })),
      },
      latestDetail: latest.detail || {},
      latestSummary: latest.summary || '',
      recentEvidence: g.entries.slice(-5).map((e) => ({
        timestamp: e.timestamp || null,
        sessionId: e.sessionId || 'unknown',
        projectHash: e.projectHash || 'unknown',
        type: e.type || g.canonicalType,
        summary: e.summary || '',
      })),
    };

    if (incidentCount >= threshold && sessions.length >= sessionThreshold && hasValidRepairEvidence) {
      clusters.push(record);
    } else if (!hasValidRepairEvidence && (incidentCount >= threshold || rawOccurrenceCount >= 2)) {
      investigations.push({
        ...record,
        status: 'investigation',
        reason: 'missing_repair_evidence',
      });
    }
  }

  clusters.sort((a, b) => {
    if (b.evidenceCount !== a.evidenceCount) return b.evidenceCount - a.evidenceCount;
    return b.confidence - a.confidence;
  });
  investigations.sort((a, b) => b.rawOccurrenceCount - a.rawOccurrenceCount);

  return {
    totalObservations: entries.length,
    eligibleObservations,
    clusters,
    investigations,
  };
}

module.exports = {
  collectObservations,
  clusterObservations,
};
