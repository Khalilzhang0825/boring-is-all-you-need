'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  resolveProjectIdentity,
  ensureDir,
  atomicWriteFile,
  tryParseJson,
} = require('../memory/paths');
const { redactPotentialSecrets } = require('../memory/secrets');
const {
  recordObservation,
  upsertInstinct,
  getProjectInstinctsDir,
  getGlobalInstinctsDir,
} = require('../memory/instincts');
const { collectObservations, clusterObservations } = require('./cluster');
const {
  getSnapshotsDir,
  getOverridesPath,
  readOverrides,
  writeOverrides,
  readTelemetry,
  listProposals,
  getProposal,
  saveProposal,
  generateProposals,
  formatProposalDiff,
} = require('./proposals');
const { evaluateProposalGate } = require('./gate');

/**
 * Record an observation (e.g., user-correction, silent-failure, tool-failure, guard-hit)
 * into the active project's observations.jsonl.
 */
function observePattern({ cwd = process.cwd(), sessionId = 'cli', type = 'user-correction', summary, detail = {}, env = process.env }) {
  if (!String(summary || '').trim()) {
    throw new Error('observePattern requires a non-empty summary');
  }
  return recordObservation({ cwd, sessionId, type, summary, detail, env });
}

function captureSnapshot(proposal, { cwd, env }) {
  const modifiesOverrides = proposal.kind === 'guard-tuning' || proposal.kind === 'skill-route';
  const overridesPath = modifiesOverrides ? getOverridesPath(env) : null;
  const overridesExisted = Boolean(overridesPath && fs.existsSync(overridesPath));

  let instinctPath = null;
  let instinctExisted = false;
  let instinctRaw = null;
  if (proposal.kind === 'instinct' && proposal.payload && proposal.payload.instinct) {
    const inst = proposal.payload.instinct;
    const identity = resolveProjectIdentity(cwd);
    const targetDir = inst.scope === 'global'
      ? getGlobalInstinctsDir(env)
      : getProjectInstinctsDir(proposal.projectHash || identity.projectHash, env);
    instinctPath = path.join(targetDir, `${inst.id}.md`);
    instinctExisted = fs.existsSync(instinctPath);
    instinctRaw = instinctExisted ? fs.readFileSync(instinctPath, 'utf8') : null;
  }

  const snapDir = getSnapshotsDir(env);
  ensureDir(snapDir);
  const snapPath = path.join(snapDir, `${proposal.id}.json`);
  const snapshot = {
    proposalId: proposal.id,
    kind: proposal.kind,
    capturedAt: new Date().toISOString(),
    modifiesOverrides,
    overridesPath,
    overridesExisted,
    instinctPath,
    instinctExisted,
    instinctRaw,
  };
  atomicWriteFile(snapPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  return { snapPath, snapshot };
}

/**
 * Explicitly promote a candidate proposal after passing deterministic Eval-Gate.
 * Blocked proposals are never applied and return `{ promoted: false, blocked: true, gate }`.
 */
function promoteProposal(id, { cwd = process.cwd(), repoRoot, env = process.env } = {}) {
  const proposal = getProposal(id, { env });
  if (!proposal) {
    throw new Error(`Proposal not found: ${id}`);
  }
  if (proposal.status === 'promoted') {
    return { promoted: true, alreadyPromoted: true, blocked: false, proposal };
  }

  const gate = evaluateProposalGate(proposal, { cwd, repoRoot, env, persistTelemetry: true });
  const now = new Date().toISOString();
  if (!gate.ok) {
    const updated = saveProposal(
      {
        ...proposal,
        lastEval: { ok: false, passRate: gate.passRate, passed: gate.passed, total: gate.total, reasons: gate.reasons, at: now },
        updatedAt: now,
      },
      env
    );
    return { promoted: false, blocked: true, gate, proposal: updated };
  }

  const { snapPath } = captureSnapshot(proposal, { cwd, env });
  let appliedTarget = '';

  if (proposal.kind === 'instinct' && proposal.payload && proposal.payload.instinct) {
    const inst = proposal.payload.instinct;
    const evidenceText = (proposal.evidence || [])
      .map((e) => redactPotentialSecrets(`- [${e.timestamp || 'n/a'}] (${e.sessionId}) ${e.summary}`))
      .join('\n');
    const saved = upsertInstinct(
      {
        ...inst,
        confidence: Math.max(0.75, Number(inst.confidence) || 0.75),
        evidence: evidenceText,
      },
      { cwd, projectHash: proposal.projectHash || '', env }
    );
    appliedTarget = saved.filePath;
  } else if (proposal.kind === 'guard-tuning' && proposal.payload && proposal.payload.rule) {
    const overrides = readOverrides(env);
    const rule = proposal.payload.rule;
    overrides.guardRules = overrides.guardRules.filter((r) => r.id !== rule.id);
    overrides.guardRules.push({ ...rule, proposalId: proposal.id, promotedAt: now });
    appliedTarget = writeOverrides(overrides, env);
  } else if (proposal.kind === 'skill-route' && proposal.payload && proposal.payload.synonym) {
    const overrides = readOverrides(env);
    const syn = proposal.payload.synonym;
    overrides.skillSynonyms = overrides.skillSynonyms.filter((s) => s.proposalId !== proposal.id);
    overrides.skillSynonyms.push({ ...syn, proposalId: proposal.id, promotedAt: now });
    appliedTarget = writeOverrides(overrides, env);
  }

  const promotedProposal = saveProposal(
    {
      ...proposal,
      status: 'promoted',
      promotedAt: now,
      snapshotPath: snapPath,
      appliedTarget,
      lastEval: { ok: true, passRate: gate.passRate, passed: gate.passed, total: gate.total, reasons: [], at: now },
      updatedAt: now,
    },
    env
  );

  return {
    promoted: true,
    blocked: false,
    gate,
    snapshotPath: snapPath,
    appliedTarget,
    proposal: promotedProposal,
  };
}

/**
 * Reject a pending proposal with an optional audit reason.
 */
function rejectProposal(id, { reason = 'Rejected by user', env = process.env } = {}) {
  const proposal = getProposal(id, { env });
  if (!proposal) {
    throw new Error(`Proposal not found: ${id}`);
  }
  if (proposal.status === 'promoted') {
    throw new Error(`Proposal ${proposal.id} is already promoted; use \`harness evolve rollback ${proposal.id}\` instead.`);
  }
  const now = new Date().toISOString();
  const updated = saveProposal(
    {
      ...proposal,
      status: 'rejected',
      rejectedReason: String(reason || 'Rejected by user'),
      updatedAt: now,
    },
    env
  );
  return { rejected: true, proposal: updated };
}

/**
 * Roll back a previously promoted proposal surgically without clobbering unrelated promoted overrides.
 */
function rollbackProposal(id, { env = process.env } = {}) {
  const proposal = getProposal(id, { env });
  if (!proposal) {
    throw new Error(`Proposal not found: ${id}`);
  }
  const snapPath = proposal.snapshotPath || path.join(getSnapshotsDir(env), `${proposal.id}.json`);
  if (!fs.existsSync(snapPath)) {
    throw new Error(`No snapshot found for proposal ${proposal.id} at ${snapPath}`);
  }
  const parsed = tryParseJson(fs.readFileSync(snapPath, 'utf8'));
  if (!parsed.ok || !parsed.value) {
    throw new Error(`Malformed snapshot file ${snapPath}: ${parsed.error}`);
  }
  const snap = parsed.value;
  const restored = [];

  if (snap.modifiesOverrides && snap.overridesPath && fs.existsSync(snap.overridesPath)) {
    const live = readOverrides(env);
    const nextGuardRules = live.guardRules.filter((r) => r && r.proposalId !== proposal.id);
    const nextSkillSynonyms = live.skillSynonyms.filter((s) => s && s.proposalId !== proposal.id);
    if (nextGuardRules.length === 0 && nextSkillSynonyms.length === 0 && !snap.overridesExisted) {
      fs.unlinkSync(snap.overridesPath);
      restored.push(`removed:${snap.overridesPath}`);
    } else {
      writeOverrides({ guardRules: nextGuardRules, skillSynonyms: nextSkillSynonyms }, env);
      restored.push(snap.overridesPath);
    }
  }

  if (snap.instinctPath) {
    if (snap.instinctExisted && typeof snap.instinctRaw === 'string') {
      atomicWriteFile(snap.instinctPath, snap.instinctRaw);
      restored.push(snap.instinctPath);
    } else if (fs.existsSync(snap.instinctPath)) {
      fs.unlinkSync(snap.instinctPath);
      restored.push(`removed:${snap.instinctPath}`);
    }
  }

  const now = new Date().toISOString();
  const updated = saveProposal(
    {
      ...proposal,
      status: 'rolled_back',
      rolledBackAt: now,
      updatedAt: now,
    },
    env
  );

  return { rolledBack: true, restored, proposal: updated };
}

/**
 * Build compact Governed RSI telemetry summary for `harness hud`.
 */
function getEvolveSummary({ cwd = process.cwd(), env = process.env } = {}) {
  const { entries } = collectObservations({ cwd, allProjects: true, env });
  const proposals = listProposals({ status: 'all', env });
  const telemetry = readTelemetry(env);
  const overrides = readOverrides(env);

  const highRiskBlocks = entries.filter((obs) => {
    const t = String(obs.type || '').toLowerCase();
    return t === 'guard-block' || t === 'silent-failure';
  }).length;

  const counts = {
    total: proposals.length,
    pending: proposals.filter((p) => p.status === 'pending').length,
    promoted: proposals.filter((p) => p.status === 'promoted').length,
    rejected: proposals.filter((p) => p.status === 'rejected').length,
    rolledBack: proposals.filter((p) => p.status === 'rolled_back').length,
  };

  return {
    totalObservations: entries.length,
    highRiskBlocks,
    proposals: counts,
    activeOverrides: {
      guardRules: overrides.guardRules.length,
      skillSynonyms: overrides.skillSynonyms.length,
    },
    latestEval: {
      passRate: telemetry.lastEvalPassRate,
      passed: telemetry.lastEvalPassed || 0,
      total: telemetry.lastEvalTotal || 0,
      at: telemetry.lastEvalAt || null,
      totalGateRuns: telemetry.totalGateRuns || 0,
    },
  };
}

module.exports = {
  observePattern,
  collectObservations,
  clusterObservations,
  generateProposals,
  listProposals,
  getProposal,
  formatProposalDiff,
  evaluateProposalGate,
  promoteProposal,
  rejectProposal,
  rollbackProposal,
  readOverrides,
  writeOverrides,
  getEvolveSummary,
};
