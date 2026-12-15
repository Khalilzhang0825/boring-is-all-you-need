'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {
  resolveProjectIdentity,
  ensureDir,
  atomicWriteFile,
  sanitizeId,
  tryParseJson,
  parseFrontmatter,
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
  buildProposalDedupeKey,
  validateProposalPayload,
  loadEffectiveOverrides,
  readOverrides,
  writeOverrides,
  readTelemetry,
  listProposals,
  getProposal,
  saveProposal,
  generateProposals,
  formatProposalDiff,
  consumeNextSessionStartRsiNotice,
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

function resolveTargetScopeMeta(proposal, cwd) {
  const scope = proposal.scope === 'global' ? 'global' : 'project';
  const targetProjectHash = scope === 'global'
    ? null
    : String(proposal.targetProjectHash || proposal.projectHash || resolveProjectIdentity(cwd).projectHash);
  return { scope, targetProjectHash };
}

function resolveEffectiveInstinctTarget(proposal, { cwd, env }) {
  const { scope, targetProjectHash } = resolveTargetScopeMeta(proposal, cwd);
  const inst = proposal.payload.instinct;
  const effectiveInstScope = inst.scope === 'global' || scope === 'global' ? 'global' : 'project';
  const safeInstId = sanitizeId(inst.id, '');
  if (!safeInstId) {
    throw new Error(`Invalid instinct id in proposal ${proposal.id}`);
  }
  const identity = resolveProjectIdentity(cwd);
  const resolvedProjectHash = sanitizeId(
    targetProjectHash || proposal.projectHash || identity.projectHash,
    identity.projectHash
  );
  const targetDir = effectiveInstScope === 'global'
    ? getGlobalInstinctsDir(env)
    : getProjectInstinctsDir(resolvedProjectHash, env);
  return {
    effectiveInstScope,
    safeInstId,
    resolvedProjectHash,
    targetDir,
    filePath: path.join(targetDir, `${safeInstId}.md`),
  };
}

function sameOverrideSlot(existing, id, scope, targetProjectHash, proposalId) {
  if (!existing || typeof existing !== 'object') return false;
  if (proposalId && existing.proposalId === proposalId) return true;
  if (!id || existing.id !== id) return false;
  const exScope = existing.scope ? String(existing.scope) : 'global';
  const exHash = existing.targetProjectHash ? String(existing.targetProjectHash) : null;
  if (scope === 'global') {
    return exScope === 'global';
  }
  return exScope === 'project' && exHash === targetProjectHash;
}

function captureSnapshot(proposal, { cwd, env }) {
  const modifiesOverrides = proposal.kind === 'guard-tuning' || proposal.kind === 'skill-route';
  const overridesPath = modifiesOverrides ? getOverridesPath(env) : null;
  const overridesExisted = Boolean(overridesPath && fs.existsSync(overridesPath));
  const { scope, targetProjectHash } = resolveTargetScopeMeta(proposal, cwd);

  let replacedGuardRules = [];
  let replacedSkillSynonyms = [];
  if (modifiesOverrides && overridesExisted) {
    const live = readOverrides(env);
    if (proposal.kind === 'guard-tuning' && proposal.payload && proposal.payload.rule) {
      const ruleId = proposal.payload.rule.id;
      replacedGuardRules = live.guardRules
        .filter((r) => sameOverrideSlot(r, ruleId, scope, targetProjectHash, proposal.id))
        .map((r) => JSON.parse(JSON.stringify(r)));
    }
    if (proposal.kind === 'skill-route' && proposal.payload && proposal.payload.synonym) {
      const synId = proposal.payload.synonym.id || '';
      replacedSkillSynonyms = live.skillSynonyms
        .filter((s) => sameOverrideSlot(s, synId, scope, targetProjectHash, proposal.id))
        .map((s) => JSON.parse(JSON.stringify(s)));
    }
  }

  let instinctPath = null;
  let instinctExisted = false;
  let instinctRaw = null;
  if (proposal.kind === 'instinct' && proposal.payload && proposal.payload.instinct) {
    const target = resolveEffectiveInstinctTarget(proposal, { cwd, env });
    instinctPath = target.filePath;
    instinctExisted = fs.existsSync(instinctPath);
    instinctRaw = instinctExisted ? fs.readFileSync(instinctPath, 'utf8') : null;
  }

  const snapDir = getSnapshotsDir(env);
  ensureDir(snapDir);
  const snapPath = path.join(snapDir, `${proposal.id}.json`);
  const snapshot = {
    proposalId: proposal.id,
    kind: proposal.kind,
    scope,
    targetProjectHash,
    capturedAt: new Date().toISOString(),
    modifiesOverrides,
    overridesPath,
    overridesExisted,
    replacedGuardRules,
    replacedSkillSynonyms,
    instinctPath,
    instinctExisted,
    instinctRaw,
  };
  atomicWriteFile(snapPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  return { snapPath, snapshot };
}

function restoreFromSnapshotObject(snap, proposalId, env) {
  const restored = [];
  if (snap.modifiesOverrides && snap.overridesPath && fs.existsSync(snap.overridesPath)) {
    const live = readOverrides(env);
    let nextGuardRules = live.guardRules.filter((r) => r && r.proposalId !== proposalId);
    let nextSkillSynonyms = live.skillSynonyms.filter((s) => s && s.proposalId !== proposalId);

    if (Array.isArray(snap.replacedGuardRules) && snap.replacedGuardRules.length > 0) {
      for (const prev of snap.replacedGuardRules) {
        const exists = nextGuardRules.some(
          (r) => r.id === prev.id && (r.targetProjectHash || null) === (prev.targetProjectHash || null) && (r.scope || '') === (prev.scope || '')
        );
        if (!exists) {
          nextGuardRules.push(prev);
        }
      }
    }

    if (Array.isArray(snap.replacedSkillSynonyms) && snap.replacedSkillSynonyms.length > 0) {
      for (const prev of snap.replacedSkillSynonyms) {
        const exists = nextSkillSynonyms.some(
          (s) => (s.id || '') === (prev.id || '') && (s.targetProjectHash || null) === (prev.targetProjectHash || null) && (s.scope || '') === (prev.scope || '')
        );
        if (!exists) {
          nextSkillSynonyms.push(prev);
        }
      }
    }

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

  return restored;
}

function verifyPromotedTarget(proposal, appliedTarget, { env }) {
  if (!appliedTarget || !fs.existsSync(appliedTarget)) {
    return { ok: false, reason: `Promoted target file missing after write: ${appliedTarget || '(empty)'}` };
  }

  if (proposal.kind === 'instinct') {
    const raw = fs.readFileSync(appliedTarget, 'utf8');
    const parsed = parseFrontmatter(raw);
    const expected = proposal.payload.instinct;
    if (!parsed.hasFrontmatter || parsed.data.id !== expected.id || !parsed.body.includes(expected.action)) {
      return { ok: false, reason: `Read-back verification failed for instinct ${expected.id}` };
    }
    return { ok: true };
  }

  if (proposal.kind === 'guard-tuning') {
    const live = readOverrides(env);
    const expected = proposal.payload.rule;
    const found = live.guardRules.find(
      (r) => r && r.proposalId === proposal.id && r.id === expected.id && r.pattern === expected.pattern
    );
    if (!found) {
      return { ok: false, reason: `Read-back verification failed for guard rule ${expected.id}` };
    }
    return { ok: true };
  }

  if (proposal.kind === 'skill-route') {
    const live = readOverrides(env);
    const found = live.skillSynonyms.find((s) => s && s.proposalId === proposal.id);
    if (!found || !Array.isArray(found.patterns) || !Array.isArray(found.tokens)) {
      return { ok: false, reason: `Read-back verification failed for skill-route ${proposal.id}` };
    }
    return { ok: true };
  }

  return { ok: false, reason: `Unsupported proposal kind "${proposal.kind}" during read-back verification` };
}

/**
 * Explicitly promote a candidate proposal after passing deterministic Eval-Gate and read-back verification.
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

  const payloadValid = validateProposalPayload(proposal);
  if (!payloadValid.ok) {
    return { promoted: false, blocked: true, gate, error: payloadValid.reason, proposal };
  }

  const { scope, targetProjectHash } = resolveTargetScopeMeta(proposal, cwd);
  const { snapPath, snapshot } = captureSnapshot(proposal, { cwd, env });
  let appliedTarget = '';

  try {
    if (proposal.kind === 'instinct') {
      const inst = proposal.payload.instinct;
      const target = resolveEffectiveInstinctTarget(proposal, { cwd, env });
      const evidenceText = (proposal.evidence || [])
        .map((e) => redactPotentialSecrets(`- [${e.timestamp || 'n/a'}] (${e.sessionId}) ${e.summary}`))
        .join('\n');
      const saved = upsertInstinct(
        {
          ...inst,
          id: target.safeInstId,
          scope: target.effectiveInstScope,
          confidence: Math.max(0.75, Number(inst.confidence) || 0.75),
          evidence: evidenceText,
        },
        { cwd, projectHash: target.resolvedProjectHash, env }
      );
      appliedTarget = saved.filePath;
    } else if (proposal.kind === 'guard-tuning') {
      const overrides = readOverrides(env);
      const rule = proposal.payload.rule;
      overrides.guardRules = overrides.guardRules.filter(
        (r) => !sameOverrideSlot(r, rule.id, scope, targetProjectHash, proposal.id)
      );
      overrides.guardRules.push({
        ...rule,
        scope,
        targetProjectHash,
        proposalId: proposal.id,
        promotedAt: now,
      });
      appliedTarget = writeOverrides(overrides, env);
    } else if (proposal.kind === 'skill-route') {
      const overrides = readOverrides(env);
      const syn = proposal.payload.synonym;
      overrides.skillSynonyms = overrides.skillSynonyms.filter(
        (s) => !sameOverrideSlot(s, syn.id || '', scope, targetProjectHash, proposal.id)
      );
      overrides.skillSynonyms.push({
        ...syn,
        scope,
        targetProjectHash,
        proposalId: proposal.id,
        promotedAt: now,
      });
      appliedTarget = writeOverrides(overrides, env);
    }

    const verified = verifyPromotedTarget(proposal, appliedTarget, { env });
    if (!verified.ok) {
      restoreFromSnapshotObject(snapshot, proposal.id, env);
      return {
        promoted: false,
        blocked: true,
        gate,
        error: verified.reason,
        proposal,
      };
    }
  } catch (err) {
    restoreFromSnapshotObject(snapshot, proposal.id, env);
    return {
      promoted: false,
      blocked: true,
      gate,
      error: `Promotion write failed and rolled back: ${err && err.message ? err.message : String(err)}`,
      proposal,
    };
  }

  const promotedProposal = saveProposal(
    {
      ...proposal,
      scope,
      targetProjectHash: targetProjectHash || 'global',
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
 * Roll back a previously promoted proposal losslessly, restoring any pre-replacement override entries.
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
  const restored = restoreFromSnapshotObject(snap, proposal.id, env);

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
 * Unified review workflow: show diff + live Eval-Gate verification, and optionally approve or reject.
 */
function reviewProposal(
  id = '',
  { cwd = process.cwd(), repoRoot, action = 'inspect', reason = 'Rejected during review', env = process.env } = {}
) {
  let proposal = id ? getProposal(id, { env }) : null;
  if (!id) {
    const identity = resolveProjectIdentity(cwd);
    const pending = listProposals({ status: 'pending', env });
    proposal =
      pending.find((p) => p.targetProjectHash === identity.projectHash || p.projectHash === identity.projectHash) ||
      pending[0] ||
      null;
    if (!proposal) {
      return { ok: true, pending: 0, proposal: null, diff: '', gate: null, action, result: null };
    }
  }
  if (!proposal) {
    throw new Error(`Proposal not found: ${id}`);
  }

  const diff = formatProposalDiff(proposal, { env });
  const gate = evaluateProposalGate(proposal, { cwd, repoRoot, env, persistTelemetry: true });

  let result = null;
  if (action === 'approve' || action === 'promote') {
    result = promoteProposal(proposal.id, { cwd, repoRoot, env });
  } else if (action === 'reject') {
    result = rejectProposal(proposal.id, { reason, env });
  }

  return {
    ok: action === 'approve' || action === 'promote' ? Boolean(result && result.promoted) : true,
    pending: listProposals({ status: 'pending', env }).length,
    proposal: (result && result.proposal) || proposal,
    diff,
    gate,
    action,
    result,
  };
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
  saveProposal,
  buildProposalDedupeKey,
  validateProposalPayload,
  loadEffectiveOverrides,
  formatProposalDiff,
  consumeNextSessionStartRsiNotice,
  evaluateProposalGate,
  promoteProposal,
  rejectProposal,
  rollbackProposal,
  reviewProposal,
  readOverrides,
  writeOverrides,
  getEvolveSummary,
};
