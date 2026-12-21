'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { BRAND_NAME } = require('../constants');
const { resolveHomeDir } = require('../memory/paths');
const { fitFinalContextOutput } = require('../memory/sessions');
const { redactPotentialSecrets, redactSecretsInValue } = require('../memory/secrets');
const { classifyErrorCategory } = require('../memory/instincts');
const { isHookEnabled, resolveHookProfile } = require('./lib/flags');
const {
  MAX_LOOP_BREAKER_FILES,
  normalizeLoopBreakerState,
  resetLoopBreakerState,
  computeToolSignature,
  pushRecentTool,
  hasToolLoop,
  appendUniqueFile,
  flushPendingContext,
} = require('./lib/state');
const { routeSkills } = require('./lib/skill-router');

const EDIT_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'apply_patch', 'ApplyPatch']);
const COMPACT_INTERVAL_TOKENS = 60000;
const FALLBACK_COMPACT_FIRST = 50;
const FALLBACK_COMPACT_STEP = 25;

function isReplyStatusEnabled(env = process.env) {
  const raw = String((env && env.HARNESS_REPLY_STATUS) || '').trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

function formatReplyStatus(summary) {
  return `[ReplyStatus — Append this exact single-line blockquote at the end of your final reply]: > 📎 ${summary}`;
}

function buildPostCompactBanner(env = process.env) {
  const lines = [
    '[Harness Post-Compaction Recovery]',
    'Context was just compacted. Prior in-context file reads have been invalidated (GateGuard requires re-reading files before editing).',
    'Before proceeding: re-read `docs/STATUS.md` and `docs/HANDOFF.md`, and verify `git status`.',
    'Output Contract: lead with conclusions (Decision Budget), anchor multi-step progress, put blocking questions last, and keep load-bearing negations/numbers/errors.',
  ];
  if (isReplyStatusEnabled(env)) {
    lines.push(formatReplyStatus('已触发上下文压缩，已恢复 STATUS/HANDOFF 并重置读门禁'));
  }
  return lines.join('\n');
}

function buildContextStats(usage, env = process.env) {
  const windowTokens = resolveWindowTokens(usage, env);
  const usedK = Math.round(usage.contextTokens / 1000);
  const windowK = Math.round(windowTokens / 1000);
  const usedPct = Math.min(100, Math.round((usage.contextTokens / windowTokens) * 100));
  const remainingPct = Math.max(0, 100 - usedPct);
  return { windowTokens, usedK, windowK, usedPct, remainingPct };
}

function getMemoryApi(options = {}) {
  return options.memory || require('../memory');
}

function getUsageTokens(usage) {
  if (!usage || typeof usage !== 'object') {
    return 0;
  }
  if (Number.isFinite(usage.inputTokens) && usage.inputTokens > 0) {
    return usage.inputTokens;
  }
  if (Number.isFinite(usage.contextTokens) && usage.contextTokens > 0) {
    return usage.contextTokens;
  }
  return 0;
}

function getTranscriptUsage(event, memory, env = process.env) {
  if (!event || !event.transcriptPath) {
    return null;
  }
  const usageOpts = { env };
  if (event.modelName) {
    usageOpts.modelHint = event.modelName;
  }
  if (event.host) {
    usageOpts.host = event.host;
  }
  const usage = memory.readTranscriptUsage(event.transcriptPath, usageOpts);
  if (!usage || typeof usage !== 'object') {
    return null;
  }
  const tokens = getUsageTokens(usage);
  const compactionCount = Number.isFinite(usage.compactionCount) ? usage.compactionCount : 0;
  if (!(tokens > 0) && !(compactionCount > 0)) {
    return null;
  }
  return {
    ...usage,
    contextTokens: tokens,
    inputTokens: Number.isFinite(usage.inputTokens) ? usage.inputTokens : tokens,
    compactionCount,
  };
}

function isPostCompactEnabled(env = process.env) {
  const opts = { profiles: ['minimal', 'standard', 'strict'], env };
  return isHookEnabled('session:post-compact', opts) && isHookEnabled('post:compact', opts);
}

function resolveWindowTokens(usage, env = process.env) {
  const override = Number(env && env.HARNESS_CONTEXT_WINDOW_TOKENS);
  if (Number.isFinite(override) && override > 0) {
    return override;
  }
  if (usage && Number.isFinite(usage.windowTokens) && usage.windowTokens > 0) {
    return usage.windowTokens;
  }
  return 200000;
}

function escapeAppleScriptString(str) {
  return String(str || '')
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .slice(0, 200);
}

function hasCodexNativeNotify(env = process.env) {
  if (env && env.HARNESS_CODEX_NATIVE_NOTIFY === 'off') return false;
  if (env && env.HARNESS_CODEX_NATIVE_NOTIFY === '1') return true;
  const cfgPath = path.join(resolveHomeDir(env), '.codex', 'config.toml');
  if (!fs.existsSync(cfgPath)) return false;
  try {
    const raw = fs.readFileSync(cfgPath, 'utf8');
    return /^\s*notify\s*=/m.test(raw);
  } catch (err) {
    if ((env && env.HARNESS_DEBUG === '1') || process.env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:notify] hasCodexNativeNotify failed: ${err && err.message ? err.message : String(err)}\n`);
    }
    /* intentional: unreadable codex config falls back to assuming no native notify */
    return false;
  }
}

/**
 * H22 applies only to terminal CLI hosts without a host-level turn notification (Antigravity desktop
 * IDE and Codex setups with top-level `notify =` are skipped unless `HARNESS_NOTIFY=all`).
 */
function shouldSendDesktopNotification(params = {}) {
  const { env = process.env, platform = process.platform, host = '' } = params;
  if (platform !== 'darwin') {
    return false;
  }
  if (env.HARNESS_NOTIFY === 'off' || env.NODE_ENV === 'test') {
    return false;
  }
  if (env.HARNESS_NOTIFY === 'all') {
    return true;
  }
  const normalizedHost = String(host || '').toLowerCase();
  if (normalizedHost === 'antigravity') {
    return false;
  }
  if (normalizedHost === 'codex' && hasCodexNativeNotify(env)) {
    return false;
  }
  return true;
}

/**
 * H22: Best-effort macOS desktop notification on Stop for CLI hosts. Never throws or blocks.
 */
function sendDesktopNotification(params = {}) {
  const {
    title = BRAND_NAME,
    message = 'Turn complete',
    env = process.env,
    platform = process.platform,
    host = '',
    execSyncFn = execFileSync,
    writeItermFn = null,
    notify = null,
  } = params;

  if (!shouldSendDesktopNotification({ env, platform, host })) {
    return false;
  }

  if (typeof notify === 'function') {
    notify({ title, message, env });
    return true;
  }

  try {
    if (env.TERM_PROGRAM === 'iTerm.app') {
      const cleanMsg = String(message || '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 200);
      const cleanTitle = String(title || '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 80);
      const sequence = `\x1b]9;${cleanTitle}: ${cleanMsg}\x07`;
      if (typeof writeItermFn === 'function') {
        writeItermFn(sequence);
        return true;
      }
      try {
        fs.writeFileSync('/dev/tty', sequence, 'utf8');
      } catch (ttyErr) {
        // intentional: fall back to stderr when no controlling tty exists, never write to stdout JSON
        if (ttyErr && ttyErr.code !== 'ENXIO' && ttyErr.code !== 'ENOENT' && env.HARNESS_DEBUG === '1') {
          process.stderr.write(`[harness:notify] tty unavailable: ${ttyErr.message}\n`);
        }
        process.stderr.write(sequence);
      }
      return true;
    }

    const safeBody = escapeAppleScriptString(message);
    const safeTitle = escapeAppleScriptString(title);
    const script = `display notification "${safeBody}" with title "${safeTitle}"`;
    execSyncFn('osascript', ['-e', script], { timeout: 2000, stdio: 'ignore' });
    return true;
  } catch (err) {
    // intentional: desktop notifications are best-effort and must never fail Stop hooks
    if (env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:notify] ignore notification failure: ${err.message}\n`);
    }
    return false;
  }
}

/**
 * Reset read-tracking / compaction state and assemble post-compaction recovery banner + bundle.
 */
function applyPostCompactionReset(state, event = {}, options = {}) {
  const env = options.env || process.env;
  if (state && typeof state === 'object') {
    state.readFiles = [];
    state.gatedFiles = [];
    state.recentTools = [];
    state.lastCompactBucket = 0;
    state.preCompactTriggeredAtBucket = 0;
    state.lastWarnKey = null;
    state.callsSinceWarn = 0;
    state.lastRoutedPromptSig = '';
    resetLoopBreakerState(state);
    if (Number.isFinite(options.compactionCount)) {
      state.lastSeenCompactionCount = Math.max(0, options.compactionCount);
    } else {
      state.lastSeenCompactionCount = (state.lastSeenCompactionCount || 0) + 1;
    }
  }

  const memory = getMemoryApi(options);
  const envMax = Number(env.HARNESS_SESSION_START_MAX_CHARS);
  const maxChars = Number.isFinite(envMax) && envMax > 0 ? envMax : 8000;
  const banner = buildPostCompactBanner(env);
  const bundle = memory.loadSessionStartBundle({
    cwd: (event && event.cwd) || process.cwd(),
    targetHost: (event && event.host) || 'claude',
    sessionId: (event && event.sessionId) || '',
    banner,
    maxChars,
    env,
  });

  const bundleText = bundle && typeof bundle.text === 'string' ? bundle.text.trim() : '';
  let additionalContext;
  if (bundleText && bundleText.startsWith(banner) && bundleText.length <= maxChars) {
    additionalContext = bundleText;
  } else {
    const fitted = fitFinalContextOutput({
      banner,
      sections: bundleText
        ? [{ id: 'bundle', priority: 50, renderOrder: 10, content: bundleText, allowTruncate: true }]
        : [],
      maxChars,
    });
    additionalContext = fitted.text;
  }

  return {
    banner,
    bundle,
    additionalContext,
  };
}

/**
 * H01 (and H04 compact recovery when source === 'compact'): Load SessionStart context bundle.
 */
function handleSessionStart(event, options = {}) {
  const env = options.env || process.env;
  const rawPayload = event && event.rawPayload && typeof event.rawPayload === 'object' ? event.rawPayload : {};
  const source = (event && (event.source || rawPayload.source || rawPayload.session_source)) || '';

  if (source === 'compact') {
    if (!isPostCompactEnabled(env)) {
      return { additionalContext: '', warnings: [] };
    }
    const recovery = applyPostCompactionReset(options.state, event, options);
    return {
      additionalContext: recovery.additionalContext,
      warnings: [],
    };
  }

  if (!isHookEnabled('H01', { profiles: ['minimal', 'standard', 'strict'], env })) {
    return { additionalContext: '', warnings: [] };
  }

  const memory = getMemoryApi(options);
  const envMax = Number(env.HARNESS_SESSION_START_MAX_CHARS);
  const maxChars = Number.isFinite(envMax) && envMax > 0 ? envMax : 8000;
  let rsiFooter = '';
  try {
    const { consumeNextSessionStartRsiNotice } = require('../evolve/proposals');
    rsiFooter = consumeNextSessionStartRsiNotice({ cwd: event.cwd || process.cwd(), env });
  } catch (err) {
    if (env && env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:session-start] RSI notice skipped: ${err.message}\n`);
    }
  }

  let distillReminder = '';
  if (typeof memory.getDistillStatus === 'function') {
    const distillStatus = memory.getDistillStatus({ env });
    if (distillStatus && distillStatus.shouldRemind) {
      distillReminder = `[Distillation Hint] ${distillStatus.pendingSessions} substantive session(s) ready to consolidate — run \`harness memory distill --pack\` when convenient.`;
      if (typeof memory.markDistillReminderShown === 'function') {
        memory.markDistillReminderShown({ env });
      }
    }
  }

  const combinedFooter = [rsiFooter, distillReminder].filter(Boolean).join('\n');

  const bundle = memory.loadSessionStartBundle({
    cwd: event.cwd || process.cwd(),
    targetHost: event.host || 'claude',
    sessionId: (event && event.sessionId) || '',
    footer: combinedFooter,
    maxChars,
    env,
  });

  let additionalContext = (bundle && bundle.text) || '';
  if (combinedFooter && !additionalContext.includes(combinedFooter)) {
    additionalContext = fitFinalContextOutput({
      sections: additionalContext
        ? [{ id: 'bundle', priority: 50, renderOrder: 10, content: additionalContext, allowTruncate: true }]
        : [],
      footer: combinedFooter,
      maxChars,
    }).text;
  } else if (additionalContext.length > maxChars) {
    additionalContext = fitFinalContextOutput({
      sections: [{ id: 'bundle', priority: 50, renderOrder: 10, content: additionalContext, allowTruncate: true }],
      maxChars,
    }).text;
  }

  return {
    additionalContext,
    warnings: [],
  };
}

/**
 * H04 (Codex / explicit PostCompact): Reset GateGuard read state and inject recovery context.
 */
function handlePostCompact(event, options = {}) {
  const env = options.env || process.env;
  if (!isPostCompactEnabled(env)) {
    return { additionalContext: '', warnings: [] };
  }
  const recovery = applyPostCompactionReset(options.state, event, options);
  return {
    additionalContext: recovery.additionalContext,
    warnings: [],
  };
}

function evaluateSuggestCompact({ usage, state, env, includeReplyStatus = true, allowToolCountFallback = true }) {
  if (!state || !isHookEnabled('H02', { profiles: ['standard', 'strict'], env })) {
    return '';
  }

  if (usage && usage.contextTokens > 0) {
    const { windowTokens, usedK, windowK, usedPct } = buildContextStats(usage, env);
    const firstThreshold = windowTokens >= 500000
      ? 250000
      : Math.min(160000, Math.round(windowTokens * 0.8));

    if (usage.contextTokens >= firstThreshold) {
      const bucket = 1 + Math.floor((usage.contextTokens - firstThreshold) / COMPACT_INTERVAL_TOKENS);
      if (bucket > (state.lastCompactBucket || 0)) {
        state.lastCompactBucket = bucket;
        const base = `[SuggestCompact] Context usage ~${usedK}k/${windowK}k tokens (${usedPct}%). Consider syncing docs/STATUS.md and compacting context.`;
        return includeReplyStatus && isReplyStatusEnabled(env)
          ? `${base}\n${formatReplyStatus(`上下文水位 ${usedPct}% (${usedK}k/${windowK}k)，建议适时同步 docs/STATUS.md 并压缩`)}`
          : base;
      }
    }
    return '';
  }

  if (!allowToolCountFallback) {
    return '';
  }

  const count = state.toolCallCount || 0;
  if (count >= FALLBACK_COMPACT_FIRST) {
    const bucket = 1 + Math.floor((count - FALLBACK_COMPACT_FIRST) / FALLBACK_COMPACT_STEP);
    if (bucket > (state.lastCompactBucket || 0)) {
      state.lastCompactBucket = bucket;
      const base = `[SuggestCompact] ${count} tool calls reached without compact. Consider syncing docs/STATUS.md and compacting context.`;
      return includeReplyStatus && isReplyStatusEnabled(env)
        ? `${base}\n${formatReplyStatus(`工具已调用 ${count} 次未压缩，建议适时同步 docs/STATUS.md 并压缩`)}`
        : base;
    }
  }
  return '';
}

function applyPromptContextTelemetry({
  event,
  state,
  memory,
  env,
  options,
  contextParts,
  warnings,
  detectCompaction = false,
}) {
  const preCompactEnabled = isHookEnabled('session:pre-compact', { profiles: ['minimal', 'standard', 'strict'], env });
  const postCompactEnabled = isPostCompactEnabled(env);
  if ((!preCompactEnabled && !postCompactEnabled && !isHookEnabled('H02', { profiles: ['standard', 'strict'], env })) || !state) {
    return;
  }

  const usage = getTranscriptUsage(event, memory, env);
  if (!usage) {
    return;
  }

  const currentTokens = usage.inputTokens || 0;
  const usageCount = Number.isFinite(usage.compactionCount) ? usage.compactionCount : 0;

  if (detectCompaction) {
    const prevTokens = state.lastContextTokens || 0;
    const prevCount = state.lastSeenCompactionCount || 0;
    const countIncreased = usageCount > prevCount;
    const tokenDropped = prevTokens >= 40000 && currentTokens > 0 && currentTokens <= prevTokens * 0.55;

    if (postCompactEnabled && (countIncreased || tokenDropped)) {
      const recovery = applyPostCompactionReset(state, event, {
        ...options,
        compactionCount: usageCount,
      });
      if (recovery.additionalContext) {
        contextParts.push(recovery.additionalContext);
      }
    }

    if (currentTokens > 0) {
      state.lastContextTokens = currentTokens;
    } else if (countIncreased) {
      state.lastContextTokens = 0;
    }
    if (usageCount !== (state.lastSeenCompactionCount || 0)) {
      state.lastSeenCompactionCount = usageCount;
    }
  }

  let autoPreCompactEmitted = false;
  if (preCompactEnabled && usage.contextTokens > 0) {
    const { usedK, windowK, usedPct, remainingPct } = buildContextStats(usage, env);
    if (remainingPct > 30) {
      state.preCompactTriggeredAtBucket = 0;
    } else if (remainingPct <= 25) {
      const bucket = Math.max(1, state.lastCompactBucket || 1);
      if ((state.preCompactTriggeredAtBucket || 0) < bucket) {
        const snap = memory.saveSessionSnapshot({
          cwd: event.cwd || process.cwd(),
          sessionId: event.sessionId || 'default',
          transcriptPath: event.transcriptPath || '',
          trigger: 'pre-compact',
          modelHint: (event && event.modelName) || '',
          host: (event && event.host) || '',
          env,
        });
        state.preCompactTriggeredAtBucket = bucket;
        autoPreCompactEmitted = true;
        const pctRounded = Math.max(0, Math.round(remainingPct));
        const base = `[AutoPreCompact] Context remaining ~${pctRounded}% (<= 25%); saved pre-compact snapshot${snap && snap.savedPath ? ` at ${snap.savedPath}` : ''}.`;
        contextParts.push(
          isReplyStatusEnabled(env)
            ? `${base}\n${formatReplyStatus(`上下文水位 ${usedPct}% (${usedK}k/${windowK}k，剩余 ${pctRounded}%)，已自动保存压缩前快照`)}`
            : base
        );
        if (snap && snap.statusStaleWarning) {
          warnings.push(snap.statusStaleWarning);
        }
      }
    }
  }

  const compactMsg = evaluateSuggestCompact({
    usage,
    state,
    env,
    includeReplyStatus: !autoPreCompactEmitted,
    allowToolCountFallback: false,
  });
  if (compactMsg) {
    contextParts.push(compactMsg);
  }
}

function routeSkillsWithDedup(event, state, env) {
  if (!isHookEnabled('H07', { profiles: ['standard', 'strict'], env }) || !event.prompt) {
    return '';
  }
  const normalizedPrompt = String(event.prompt).trim().replace(/\s+/g, ' ');
  if (!normalizedPrompt) {
    return '';
  }
  const promptSig = crypto.createHash('sha256').update(normalizedPrompt).digest('hex').slice(0, 12);
  if (state && state.lastRoutedPromptSig === promptSig) {
    return '';
  }
  const { formatted } = routeSkills(event.prompt, {
    cwd: event.cwd || process.cwd(),
    env,
  });
  if (state) {
    state.lastRoutedPromptSig = promptSig;
  }
  return formatted || '';
}

function runPromptMemoryRecall({ event, state, memory, env, contextParts, hookEvent }) {
  if (!event || !event.prompt) {
    return;
  }
  if (typeof memory.detectExplicitMemoryCue === 'function') {
    const cue = memory.detectExplicitMemoryCue(event.prompt);
    if (cue && cue.detected && cue.hint) {
      contextParts.push(cue.hint);
    }
  }
  if (typeof memory.recall !== 'function') {
    return;
  }
  const seenKeys = state && Array.isArray(state.recalledMemoryKeys)
    ? state.recalledMemoryKeys
    : [];
  const res = memory.recall(event.prompt, {
    cwd: event.cwd || process.cwd(),
    scope: 'project',
    sessionId: event.sessionId || 'default',
    seenKeys,
    maxItems: 3,
    maxTokens: 250,
    targetHost: event.host || '',
    hookEvent,
    recordReceipt: true,
    env,
  });
  if (res && res.text) {
    contextParts.push(res.text);
  }
  if (state && res && Array.isArray(res.emittedKeys) && res.emittedKeys.length > 0) {
    if (!Array.isArray(state.recalledMemoryKeys)) {
      state.recalledMemoryKeys = [];
    }
    for (const k of res.emittedKeys) {
      if (!state.recalledMemoryKeys.includes(k)) {
        state.recalledMemoryKeys.push(k);
      }
    }
    if (state.recalledMemoryKeys.length > 100) {
      state.recalledMemoryKeys = state.recalledMemoryKeys.slice(-100);
    }
  }
}

/**
 * H07 + H02/H04: Match relevant skills and emit context watermark / auto-save status for UserPromptSubmit.
 */
function handleUserPromptSubmit(event, options = {}) {
  const env = options.env || process.env;
  const memory = getMemoryApi(options);
  const contextParts = [];
  const warnings = [];

  applyPromptContextTelemetry({
    event,
    state: options.state,
    memory,
    env,
    options,
    contextParts,
    warnings,
    detectCompaction: false,
  });

  runPromptMemoryRecall({
    event,
    state: options.state,
    memory,
    env,
    contextParts,
    hookEvent: 'UserPromptSubmit',
  });

  const skillHint = routeSkillsWithDedup(event, options.state, env);
  if (skillHint) {
    contextParts.push(skillHint);
  }

  return {
    additionalContext: contextParts.join('\n\n'),
    warnings,
  };
}

/**
 * H04 (fallback) + H02 + H07: PreInvocation flushes pendingContext, checks context <= 25% & H02 watermarks, and routes skills.
 */
function handlePreInvocation(event, options = {}) {
  const env = options.env || process.env;
  const state = options.state;
  const memory = getMemoryApi(options);
  const contextParts = [];
  const warnings = [];

  if (resolveHookProfile(env) !== 'off' && state) {
    const flushed = flushPendingContext(state);
    for (const item of flushed) {
      contextParts.push(item);
    }
  }

  applyPromptContextTelemetry({
    event,
    state,
    memory,
    env,
    options,
    contextParts,
    warnings,
    detectCompaction: true,
  });

  runPromptMemoryRecall({
    event,
    state,
    memory,
    env,
    contextParts,
    hookEvent: 'PreInvocation',
  });

  const skillHint = routeSkillsWithDedup(event, state, env);
  if (skillHint) {
    contextParts.push(skillHint);
  }

  return {
    additionalContext: contextParts.join('\n\n'),
    warnings,
  };
}

/**
 * H02: Suggest compact on Edit|Write|MultiEdit using token threshold or tool call count fallback.
 */
function handlePreToolUse(event, options = {}) {
  const env = options.env || process.env;
  const state = options.state;
  if (!state || !EDIT_TOOLS.has(event.toolName)) {
    return { additionalContext: '', warnings: [] };
  }
  if (!isHookEnabled('H02', { profiles: ['standard', 'strict'], env })) {
    return { additionalContext: '', warnings: [] };
  }

  const memory = getMemoryApi(options);
  const usage = getTranscriptUsage(event, memory, env);
  const msg = evaluateSuggestCompact({ usage, state, env, includeReplyStatus: true, allowToolCountFallback: true });
  return {
    additionalContext: msg,
    warnings: [],
  };
}

function extractRuleId(guardResult, text = '') {
  const source = String(
    text
    || (guardResult && guardResult.reason)
    || (guardResult && Array.isArray(guardResult.warnings) && guardResult.warnings[0])
    || ''
  );
  const sfMatch = source.match(/\[(?:H\d+\/)?(SF0[1-4])\]/i);
  if (sfMatch) {
    return sfMatch[1].toUpperCase();
  }
  if (guardResult && typeof guardResult.ruleId === 'string' && guardResult.ruleId.trim()) {
    return guardResult.ruleId.trim();
  }
  const tagMatch = source.match(/\[(H\d+)(?:\/([^\]]+))?[^\]]*\]/i);
  if (tagMatch) {
    return tagMatch[2]
      ? `${tagMatch[1].toUpperCase()}/${tagMatch[2]}`
      : tagMatch[1].toUpperCase();
  }
  return '';
}

const VERIFICATION_CMD_RE =
  /(?:^|[;&|]\s*)(?:(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+(?:test|lint|typecheck|check|build|verify))|node\s+--test|npx\s+(?:vitest|jest|mocha|tsc|eslint|biome)|vitest|jest|mocha|pytest|python3?\s+-m\s+(?:pytest|unittest|py_compile)|go\s+(?:test|vet|build)|cargo\s+(?:test|check|clippy)|tsc\b|eslint\b|biome\s+check|ruff\s+check|make\s+(?:test|check))\b/i;

function isVerificationCommand(command) {
  return VERIFICATION_CMD_RE.test(String(command || '').trim());
}

function extractEventFilePath(event) {
  const ti = event && event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : {};
  const raw = ti.filePath || ti.file_path || ti.path || (Array.isArray(ti.filePaths) ? ti.filePaths[0] : '');
  if (typeof raw !== 'string' || !raw.trim()) {
    return '';
  }
  return path.resolve((event && event.cwd) || process.cwd(), raw.trim());
}

function extractEventCommand(event) {
  const ti = event && event.toolInput && typeof event.toolInput === 'object' ? event.toolInput : {};
  const raw = ti.command || ti.cmd || '';
  return typeof raw === 'string' ? raw.trim() : '';
}

function findH14SyntaxWarning(guardResult) {
  if (!guardResult || !Array.isArray(guardResult.warnings)) {
    return '';
  }
  const hit = guardResult.warnings.find((w) => typeof w === 'string' && /\[H14(?:\b|\/|\])/i.test(w));
  return hit ? hit.trim() : '';
}

function buildLoopTargetKey(event) {
  const toolName = String((event && event.toolName) || '').trim().toLowerCase();
  if (!toolName) {
    return '';
  }
  const cmd = extractEventCommand(event);
  if (cmd) {
    const normalizedCmd = redactPotentialSecrets(cmd).replace(/\s+/g, ' ').trim().slice(0, 160);
    return normalizedCmd ? `${toolName}:${normalizedCmd}` : '';
  }
  const filePath = extractEventFilePath(event);
  if (filePath) {
    return `${toolName}:${filePath}`.slice(0, 200);
  }
  return '';
}

function formatDisplayFile(targetFile, cwd) {
  if (!targetFile) {
    return 'file';
  }
  const rel = path.relative(cwd || process.cwd(), targetFile).replace(/\\/g, '/');
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return rel;
  }
  return path.basename(targetFile);
}

function formatTargetLabel(targetKey, cwd) {
  const colonIdx = String(targetKey || '').indexOf(':');
  if (colonIdx <= 0) {
    return String(targetKey || '');
  }
  const prefix = targetKey.slice(0, colonIdx);
  const rawTarget = targetKey.slice(colonIdx + 1);
  if (prefix === 'bash') {
    return rawTarget.slice(0, 60);
  }
  return `${prefix}:${formatDisplayFile(rawTarget, cwd)}`;
}

function incrementFileFailureCount(lb, targetFile) {
  if (!lb || !targetFile || targetFile === '__proto__' || targetFile === 'constructor' || targetFile === 'prototype') {
    return 0;
  }
  const map = lb.fileFailureCounts && typeof lb.fileFailureCounts === 'object' ? lb.fileFailureCounts : {};
  const existing = Object.prototype.hasOwnProperty.call(map, targetFile) ? map[targetFile] : 0;
  const prev = Number.isFinite(existing) && existing > 0 ? Math.floor(existing) : 0;
  const next = prev + 1;
  // Re-insert so insertion order tracks recency when trimming to MAX_LOOP_BREAKER_FILES.
  delete map[targetFile];
  map[targetFile] = next;
  const keys = Object.keys(map);
  while (keys.length > MAX_LOOP_BREAKER_FILES) {
    const oldest = keys.shift();
    delete map[oldest];
  }
  lb.fileFailureCounts = map;
  return next;
}

function buildLoopWarningMessage(reason) {
  return [
    `[Loop Warning] ${reason}. Reset from first principles:`,
    '1. Stop patching symptoms and list only verified facts (read/run outputs) vs. unchecked assumptions. 2. Ask Why down to the directly changeable root cause.',
    '3. Run one minimal diagnostic check to falsify the riskiest assumption before editing again.',
  ].join('\n');
}

function isPassingVerification(event, guardResult, isQualifyingFailure) {
  if (isQualifyingFailure || !event || event.toolName !== 'Bash') {
    return false;
  }
  if (guardResult && guardResult.decision === 'block') {
    return false;
  }
  const cmd = extractEventCommand(event);
  if (!cmd || !isVerificationCommand(cmd)) {
    return false;
  }
  if (event.exitCode !== undefined && event.exitCode !== 0) {
    return false;
  }
  return true;
}

/**
 * Evaluate H03 Stuck-Circuit Breaker (non-blocking, bounded per-session state, cooldown isolated from context watermarks).
 * Returns at most one unified 3-line `[Loop Warning]` string per PostToolUse, or '' when silent.
 */
function evaluateStuckCircuitBreaker(event, state, guardResult, sig) {
  const lb = normalizeLoopBreakerState(state.loopBreaker);
  state.loopBreaker = lb;

  const h14Warning = findH14SyntaxWarning(guardResult);
  const hasToolError = typeof event.toolError === 'string'
    ? event.toolError.trim().length > 0
    : Boolean(event.toolError);
  const hasNonZeroExit = typeof event.exitCode === 'number'
    && Number.isFinite(event.exitCode)
    && event.exitCode !== 0;
  const isQualifyingFailure = hasToolError || hasNonZeroExit || Boolean(h14Warning);
  const exactRepeatMatched = hasToolLoop(state);

  if (isPassingVerification(event, guardResult, isQualifyingFailure)) {
    resetLoopBreakerState(state);
    if (exactRepeatMatched) {
      return buildLoopWarningMessage(
        `Exact repeat detected: tool "${event.toolName || 'unknown'}" ran 5 consecutive times with identical input (${sig})`
      );
    }
    return '';
  }

  const isEditTool = EDIT_TOOLS.has(event.toolName);
  const targetFile = extractEventFilePath(event);

  if (!isQualifyingFailure) {
    if (isEditTool && targetFile && !(guardResult && guardResult.decision === 'block')) {
      lb.activeEditFile = targetFile;
      lb.pendingEditFailureForFile = true;
    }
    if (exactRepeatMatched) {
      return buildLoopWarningMessage(
        `Exact repeat detected: tool "${event.toolName || 'unknown'}" ran 5 consecutive times with identical input (${sig})`
      );
    }
    return '';
  }

  const rawErrorText = [
    typeof event.toolError === 'string' ? event.toolError : (event.toolError ? String(event.toolError) : ''),
    h14Warning,
  ].filter(Boolean).join(' ');
  const errorCategory = classifyErrorCategory(rawErrorText) || (h14Warning ? 'compile-error' : '');
  const targetKey = buildLoopTargetKey(event);

  const matchesCategory = Boolean(errorCategory) && errorCategory === lb.lastErrorCategory;
  const matchesTarget = Boolean(targetKey) && targetKey === lb.lastTargetKey;
  if (matchesCategory || matchesTarget) {
    lb.sameCategoryStreak = (lb.sameCategoryStreak || 0) + 1;
  } else {
    lb.sameCategoryStreak = 1;
  }
  lb.lastErrorCategory = errorCategory;
  lb.lastTargetKey = targetKey;

  let incrementedFile = '';
  let incrementedFileCount = 0;
  if (isEditTool && targetFile) {
    lb.activeEditFile = targetFile;
    incrementedFile = targetFile;
    incrementedFileCount = incrementFileFailureCount(lb, targetFile);
    lb.pendingEditFailureForFile = false;
  } else if (lb.activeEditFile && lb.pendingEditFailureForFile) {
    incrementedFile = lb.activeEditFile;
    incrementedFileCount = incrementFileFailureCount(lb, lb.activeEditFile);
    lb.pendingEditFailureForFile = false;
  }

  const fileThrashMatched = Boolean(incrementedFile) && incrementedFileCount >= 3;
  const streakMatched = lb.sameCategoryStreak >= 3;
  const failureTriggerMatched = fileThrashMatched || streakMatched;

  if (failureTriggerMatched) {
    if (lb.cooldownRemaining > 0) {
      lb.cooldownRemaining -= 1;
      return '';
    }
    lb.cooldownRemaining = 1;
    if (fileThrashMatched) {
      const displayFile = formatDisplayFile(incrementedFile, event.cwd);
      return buildLoopWarningMessage(
        `Same-file edit-failure thrash detected on "${displayFile}" (${incrementedFileCount} edit-failure cycles without passing verification)`
      );
    }
    const detailParts = [];
    if (errorCategory) detailParts.push(errorCategory);
    if (targetKey) detailParts.push(formatTargetLabel(targetKey, event.cwd));
    const detailSuffix = detailParts.length > 0 ? ` (${detailParts.join(' · ')})` : '';
    return buildLoopWarningMessage(
      `Consecutive failure streak detected: ${lb.sameCategoryStreak} failures in a row${detailSuffix}`
    );
  }

  if (lb.cooldownRemaining > 0) {
    lb.cooldownRemaining -= 1;
  }

  if (exactRepeatMatched) {
    return buildLoopWarningMessage(
      `Exact repeat detected: tool "${event.toolName || 'unknown'}" ran 5 consecutive times with identical input (${sig})`
    );
  }

  return '';
}

function recordGuardObservation(event, guardResult, options = {}) {
  const { env = process.env } = options;
  if (!guardResult || typeof guardResult !== 'object') {
    return false;
  }
  if (!isHookEnabled('H20', { profiles: ['standard', 'strict'], env })) {
    return false;
  }

  const memory = getMemoryApi(options);
  const cwd = event.cwd || process.cwd();
  const sessionId = event.sessionId || 'default';
  const filePath = (event.toolInput && event.toolInput.filePath) || '';
  const attemptId = event.attemptId || '';

  if (guardResult.decision === 'block') {
    const ruleId = extractRuleId(guardResult, guardResult.reason) || 'H20';
    const isSilentFailure = /\bSF0[1-4]\b/i.test(`${ruleId} ${guardResult.reason || ''}`);
    const safeReason = redactPotentialSecrets(String(guardResult.reason || ''));
    memory.recordObservation({
      cwd,
      sessionId,
      type: 'guard-block',
      summary: `Guard blocked ${event.toolName || 'tool'}: ${safeReason.slice(0, 160)}`,
      detail: {
        ruleId,
        ...(isSilentFailure ? { category: 'silent-failure' } : {}),
        ...(attemptId ? { attemptId } : {}),
        toolName: event.toolName || '',
        filePath,
        reason: safeReason.slice(0, 400),
      },
      env,
    });
    return true;
  }

  if (Array.isArray(guardResult.warnings) && guardResult.warnings.length > 0) {
    const ruleId = extractRuleId(guardResult, guardResult.warnings[0]) || 'H20';
    const isSilentFailure = /\bSF0[1-4]\b/i.test(`${ruleId} ${guardResult.warnings[0] || ''}`);
    const safeWarnings = redactSecretsInValue(guardResult.warnings);
    const firstSafe = String(safeWarnings[0] || '');
    memory.recordObservation({
      cwd,
      sessionId,
      type: 'guard-warn',
      summary: `Guard warned on ${event.toolName || 'tool'}: ${firstSafe.slice(0, 160)}`,
      detail: {
        ruleId,
        ...(isSilentFailure ? { category: 'silent-failure' } : {}),
        ...(attemptId ? { attemptId } : {}),
        toolName: event.toolName || '',
        filePath,
        warnings: safeWarnings,
      },
      env,
    });
    return true;
  }

  return false;
}

function recordPreToolObservation(event, guardResultOrOptions = null, maybeOptions = {}) {
  let guardResult = guardResultOrOptions;
  let options = maybeOptions;
  if (
    guardResultOrOptions
    && typeof guardResultOrOptions === 'object'
    && Object.prototype.hasOwnProperty.call(guardResultOrOptions, 'guardResult')
  ) {
    guardResult = guardResultOrOptions.guardResult;
    options = guardResultOrOptions;
  }
  return recordGuardObservation(event, guardResult, options);
}

function recordPostToolObservation(event, options = {}) {
  const { env = process.env, guardResult = null } = options;
  if (!isHookEnabled('H20', { profiles: ['standard', 'strict'], env })) {
    return;
  }
  const memory = getMemoryApi(options);
  const cwd = event.cwd || process.cwd();
  const sessionId = event.sessionId || 'default';
  const filePath = (event.toolInput && event.toolInput.filePath) || '';
  const command = String((event.toolInput && (event.toolInput.command || event.toolInput.cmd)) || '');
  const attemptId = event.attemptId || '';

  if (event.toolError) {
    const safeError = redactPotentialSecrets(String(event.toolError));
    const safeCommand = redactPotentialSecrets(command);
    const errorCategory = classifyErrorCategory(safeError);
    memory.recordObservation({
      cwd,
      sessionId,
      type: 'tool-failure',
      summary: `${event.toolName || 'tool'} failed: ${safeError.slice(0, 160)}`,
      detail: {
        ...(errorCategory ? { errorCategory } : {}),
        ...(attemptId ? { attemptId } : {}),
        toolName: event.toolName || '',
        ...(safeCommand ? { command: safeCommand.slice(0, 200) } : {}),
        filePath,
        error: safeError.slice(0, 300),
      },
      env,
    });
    return;
  }

  if (recordGuardObservation(event, guardResult, options)) {
    return;
  }

  if (EDIT_TOOLS.has(event.toolName)) {
    memory.recordObservation({
      cwd,
      sessionId,
      type: 'file-edit',
      summary: `Edited ${filePath || 'file'} via ${event.toolName}`,
      detail: {
        ...(attemptId ? { attemptId } : {}),
        toolName: event.toolName,
        filePath,
      },
      env,
    });
    return;
  }

  if (event.toolName === 'Bash' && command && isVerificationCommand(command)) {
    const exitCode = Number.isFinite(Number(event.exitCode)) ? Number(event.exitCode) : 0;
    if (exitCode === 0) {
      const safeCommand = redactPotentialSecrets(command);
      memory.recordObservation({
        cwd,
        sessionId,
        type: 'verification-pass',
        summary: `Verification passed: ${safeCommand.slice(0, 120)}`,
        detail: {
          ...(attemptId ? { attemptId } : {}),
          toolName: 'Bash',
          command: safeCommand.slice(0, 200),
          exitCode: 0,
        },
        env,
      });
    }
  }
}

/**
 * H03 + H20: Context monitor (5/5 loop, >20 sessionEditedFiles scope creep, context pct) and observations.
 */
function handlePostToolUse(event, options = {}) {
  const env = options.env || process.env;
  const state = options.state;
  const memory = getMemoryApi(options);
  const warnings = [];

  if (state) {
    if (!Array.isArray(state.editedFiles)) state.editedFiles = [];
    if (!Array.isArray(state.sessionEditedFiles)) state.sessionEditedFiles = [];
    for (const existingPath of state.editedFiles) {
      appendUniqueFile(state.sessionEditedFiles, existingPath);
    }
    const editFailed = Boolean(event.toolError) || Boolean(options.guardResult && options.guardResult.decision === 'block');
    if (!editFailed && EDIT_TOOLS.has(event.toolName) && event.toolInput && event.toolInput.filePath) {
      const resolvedPath = path.resolve(event.cwd || process.cwd(), event.toolInput.filePath);
      appendUniqueFile(state.editedFiles, resolvedPath);
      appendUniqueFile(state.sessionEditedFiles, resolvedPath);
    }
  }

  if (state && isHookEnabled('H03', { profiles: ['minimal', 'standard', 'strict'], env })) {
    const priorCallsSinceWarn = (state.callsSinceWarn || 0) + 1;
    state.callsSinceWarn = priorCallsSinceWarn;

    const sig = computeToolSignature(event.toolName, event.toolInput);
    pushRecentTool(state, event.toolName || 'unknown', sig);

    const emittedKeys = [];
    const loopWarning = evaluateStuckCircuitBreaker(event, state, options.guardResult, sig);
    if (loopWarning) {
      warnings.push(loopWarning);
    }

    const sessionEditCount = state.sessionEditedFiles.length;
    if (sessionEditCount > 20) {
      const canWarnScope = (state.lastScopeWarnLength || 0) === 0
        || sessionEditCount - state.lastScopeWarnLength >= 5;
      if (canWarnScope) {
        warnings.push(
          `[Scope Creep] ${sessionEditCount} distinct files edited in this session (> 20). Consider committing/checkpointing or updating docs/STATUS.md.`
        );
        state.lastScopeWarnLength = sessionEditCount;
        emittedKeys.push('scope-creep');
      }
    }

    const usage = getTranscriptUsage(event, memory, env);
    if (usage && usage.contextTokens > 0) {
      state.lastContextTokens = Math.max(state.lastContextTokens || 0, usage.inputTokens || usage.contextTokens);
      const { usedK, windowK, usedPct, remainingPct } = buildContextStats(usage, env);
      const pctRounded = Math.round(remainingPct);

      if (remainingPct <= 25) {
        const key = 'context:critical';
        if (state.lastWarnKey !== key || priorCallsSinceWarn >= 5) {
          const base = `[Context CRITICAL] ~${pctRounded}% context remaining. Sync docs/STATUS.md and docs/HANDOFF.md now before compacting.`;
          warnings.push(
            isReplyStatusEnabled(env)
              ? `${base}\n${formatReplyStatus(`上下文告急：已用 ${usedPct}% (${usedK}k/${windowK}k，剩余 ${pctRounded}%)，请立即同步 docs/STATUS.md 与 HANDOFF.md 后压缩`)}`
              : base
          );
          emittedKeys.push(key);
        }
      } else if (remainingPct <= 35) {
        const key = 'context:warning';
        if (state.lastWarnKey !== key || priorCallsSinceWarn >= 5) {
          const base = `[Context WARNING] ~${pctRounded}% context remaining. Finish the current unit and update docs/STATUS.md.`;
          warnings.push(
            isReplyStatusEnabled(env)
              ? `${base}\n${formatReplyStatus(`上下文偏高：已用 ${usedPct}% (${usedK}k/${windowK}k，剩余 ${pctRounded}%)，建议收尾当前单元并更新 docs/STATUS.md`)}`
              : base
          );
          emittedKeys.push(key);
        }
      }
    }

    if (emittedKeys.length > 0) {
      state.lastWarnKey = emittedKeys[emittedKeys.length - 1];
      state.callsSinceWarn = 0;
    }
  }

  recordPostToolObservation(event, options);

  return {
    additionalContext: '',
    warnings,
  };
}

/**
 * H04: Save pre-compact session checkpoint on PreCompact.
 */
function handlePreCompact(event, options = {}) {
  const env = options.env || process.env;
  const state = options.state;
  if (!isHookEnabled('H04', { profiles: ['minimal', 'standard', 'strict'], env })) {
    return { additionalContext: '', warnings: [] };
  }

  const memory = getMemoryApi(options);
  const snap = memory.saveSessionSnapshot({
    cwd: event.cwd || process.cwd(),
    sessionId: event.sessionId || 'default',
    transcriptPath: event.transcriptPath || '',
    trigger: 'pre-compact',
    modelHint: (event && event.modelName) || '',
    host: (event && event.host) || '',
    env,
  });

  if (state) {
    state.preCompactTriggeredAtBucket = Math.max(1, state.lastCompactBucket || 1);
  }

  const preCompactBase = snap && snap.savedPath
    ? `[PreCompact] Session checkpoint saved to ${snap.savedPath}.`
    : '';
  return {
    additionalContext: preCompactBase
      ? (isReplyStatusEnabled(env)
          ? `${preCompactBase}\n${formatReplyStatus('已触发 PreCompact 并自动保存会话快照')}`
          : preCompactBase)
      : '',
    warnings: snap && snap.statusStaleWarning ? [snap.statusStaleWarning] : [],
  };
}

/**
 * H05 + H20 + H22: Stop session checkpoint, activity map refresh, heuristic observations, and macOS notification.
 */
function handleStop(event, options = {}) {
  const env = options.env || process.env;
  const memory = getMemoryApi(options);
  const warnings = [];
  const cwd = event.cwd || process.cwd();
  const sessionId = event.sessionId || 'default';

  let snap = null;
  if (isHookEnabled('H05', { profiles: ['minimal', 'standard', 'strict'], env })) {
    snap = memory.saveSessionSnapshot({
      cwd,
      sessionId,
      transcriptPath: event.transcriptPath || '',
      trigger: 'stop',
      modelHint: (event && event.modelName) || '',
      host: (event && event.host) || '',
      env,
    });
    if (snap && snap.statusStaleWarning) {
      warnings.push(snap.statusStaleWarning);
    }
  }

  const modifiedFiles = (snap && snap.modifiedFiles) || (options.state && options.state.sessionEditedFiles) || [];
  const recentMessages = (snap && snap.recentUserMessages) || [];
  const isPrivate = typeof memory.isPrivateWorkspace === 'function'
    && Boolean(memory.isPrivateWorkspace(cwd, { env }).isPrivate);

  if (typeof memory.refreshActivityMap === 'function') {
    memory.refreshActivityMap({
      cwd,
      host: event.host || '',
      sessionId,
      modifiedFiles,
      recentMessages,
      env,
    });
  }

  if (!isPrivate && typeof memory.recordCompletedSession === 'function') {
    memory.recordCompletedSession({
      cwd,
      sessionId,
      userMessages: recentMessages,
      modifiedFiles,
      toolCallCount: (options.state && options.state.toolCallCount) || 0,
      host: event.host || '',
      env,
    });
  }

  if (isHookEnabled('H20', { profiles: ['standard', 'strict'], env })) {
    if (options.guardResult) {
      recordGuardObservation(event, options.guardResult, options);
    }
    // Governed RSI: automatically generate pending proposals from verified cross-session observations on Stop
    // (strictly pending-only — NEVER silently promotes or activates instincts/overrides).
    const evolve = require('../evolve');
    const propRes = evolve.generateProposals({ cwd, env });
    // HARNESS_EVOLVE_AUTO_INSTINCT=1 is deprecated and downgraded to pending proposal generation only.
    if (env.HARNESS_EVOLVE_AUTO_INSTINCT === '1') {
      const count = (propRes.created ? propRes.created.length : 0) + (propRes.updated ? propRes.updated.length : 0);
      warnings.push(
        `[Deprecation] HARNESS_EVOLVE_AUTO_INSTINCT=1 is deprecated and no longer silently activates instincts; ` +
        `generated ${count} pending Governed RSI proposal(s) for explicit review instead.`
      );
    }
  }

  if (isHookEnabled('H22', { profiles: ['standard', 'strict'], env })) {
    sendDesktopNotification({
      title: BRAND_NAME,
      message: `Turn complete (${path.basename(cwd)})`,
      host: event.host || '',
      env,
      notify: options.notify,
    });
  }

  // Optional background async Distillation Worker (default OFF; detached & non-blocking; never runs on Private Workspaces).
  if (!isPrivate && typeof memory.spawnDistillWorkerIfNeeded === 'function') {
    try {
      memory.spawnDistillWorkerIfNeeded({
        cwd,
        env,
        ...(options.spawnWorker ? { spawnImpl: options.spawnWorker } : {}),
      });
    } catch (workerErr) {
      if (env && env.HARNESS_DEBUG === '1') {
        process.stderr.write(`[harness:distill-worker] spawn skipped: ${workerErr && workerErr.message ? workerErr.message : String(workerErr)}\n`);
      }
    }
  }

  return {
    additionalContext: '',
    warnings,
  };
}

/**
 * H06: Record SessionEnd marker and clean up transient buffers while preserving session records.
 */
function handleSessionEnd(event, options = {}) {
  const env = options.env || process.env;
  const state = options.state;
  if (!isHookEnabled('H06', { profiles: ['minimal', 'standard', 'strict'], env })) {
    return { additionalContext: '', warnings: [] };
  }

  if (state) {
    state.endedAt = new Date().toISOString();
    state.recentTools = [];
    state.pendingContext = [];
    state.sessionEditedFiles = [];
    state.lastScopeWarnLength = 0;
    state.callsSinceWarn = 0;
    state.lastWarnKey = null;
    resetLoopBreakerState(state);
  }

  return { additionalContext: '', warnings: [] };
}

module.exports = {
  applyPostCompactionReset,
  handleSessionStart,
  handleUserPromptSubmit,
  handlePreInvocation,
  handlePreToolUse,
  handlePostToolUse,
  handlePreCompact,
  handlePostCompact,
  handleStop,
  handleSessionEnd,
  recordPreToolObservation,
  recordPostToolObservation,
  sendDesktopNotification,
  shouldSendDesktopNotification,
  escapeAppleScriptString,
};
