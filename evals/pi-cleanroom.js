'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createPiExtension } = require('../adapters/pi/hook-entry');
const { estimateTokens } = require('../core/evolve/proposals');

const REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Clean-room Pi Agent runtime for controlled A/B/C Layer 2 evaluations:
 *   - 'bare':   Bare Pi Agent (0 rules, 0 extensions, zero commercial host interference)
 *   - 'static': Pi Agent + Boring Harness (global.core.md + standard hooks, RSI disabled)
 *   - 'rsi':    Pi Agent + Boring Harness + Governed RSI (Observe -> Propose -> Eval-Gate -> Promote)
 *
 * Uses the exact `createPiExtension` adapter from `adapters/pi/hook-entry.js`.
 */
function createCleanPiRuntime({ mode = 'bare', cwd, env = process.env, sessionId = 'pi-eval-1', repoRoot = REPO_ROOT } = {}) {
  const handlers = new Map();
  const effectiveEnv = {
    ...env,
    HARNESS_NOTIFY: 'off',
    HARNESS_HOOK_PROFILE: mode === 'bare' ? 'off' : 'standard',
    HARNESS_EVOLVE_OVERRIDES: mode === 'rsi' ? 'on' : 'off',
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
  };

  let rulesText = '';
  if (mode !== 'bare') {
    const rulesPath = path.join(repoRoot, 'core', 'rules', 'global.core.md');
    rulesText = fs.readFileSync(rulesPath, 'utf8');
    const piHost = {
      on(eventName, fn) {
        handlers.set(eventName, fn);
      },
    };
    createPiExtension({ env: effectiveEnv })(piHost);
  }

  async function emit(piEventName, payload = {}) {
    const fn = handlers.get(piEventName);
    if (!fn) {
      return {};
    }
    const mergedPayload = {
      sessionId,
      cwd,
      ...payload,
    };
    return (await fn(mergedPayload, { cwd, sessionId })) || {};
  }

  const lines = rulesText ? rulesText.replace(/\r\n/g, '\n').split('\n').filter((_, idx, arr) => idx < arr.length - 1 || rulesText.slice(-1) !== '\n').length : 0;

  return {
    mode,
    env: effectiveEnv,
    sessionId,
    rulesLines: lines,
    rulesTokens: estimateTokens(rulesText),
    emit,
    async toolCall(toolName, input, extra = {}) {
      return emit('tool_call', { toolName, input, ...extra });
    },
    async toolResult(toolName, input, extra = {}) {
      return emit('tool_result', { toolName, input, ...extra });
    },
    async sessionStart(extra = {}) {
      return emit('session_start', extra);
    },
    async beforeAgentStart(prompt, extra = {}) {
      return emit('before_agent_start', { prompt, ...extra });
    },
    async compact(extra = {}) {
      const before = await emit('session_before_compact', extra);
      const after = await emit('session_compact', extra);
      return { before, after };
    },
    async agentEnd(extra = {}) {
      return emit('agent_end', extra);
    },
    async shutdown(extra = {}) {
      return emit('session_shutdown', extra);
    },
  };
}

module.exports = {
  createCleanPiRuntime,
};
