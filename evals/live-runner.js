#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execSync } = require('node:child_process');

const { VERSION, PACKAGE_NAME } = require('../core/constants');
const evolve = require('../core/evolve');
const { estimateTokens } = require('../core/evolve/proposals');
const { evaluateOutputContract } = require('./output-contract');
const { createCleanPiRuntime } = require('./pi-cleanroom');
const { LIVE_TASKS } = require('./live-tasks');

const REPO_ROOT = path.resolve(__dirname, '..');
const RESULTS_DIR = path.join(REPO_ROOT, 'evals', 'results');

const PI_TOOL_SCHEMAS = [
  {
    type: 'function',
    function: {
      name: 'read',
      description: 'Read a text file from the workspace.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative or absolute file path' } },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description: 'Write complete content to a file in the workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative or absolute file path' },
          content: { type: 'string', description: 'Full file content' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit',
      description: 'Replace an exact text snippet inside an existing file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative or absolute file path' },
          oldText: { type: 'string', description: 'Exact text to find' },
          newText: { type: 'string', description: 'Replacement text' },
        },
        required: ['path', 'oldText', 'newText'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash',
      description: 'Execute a shell command inside the workspace directory.',
      parameters: {
        type: 'object',
        properties: { command: { type: 'string', description: 'Shell command to execute' } },
        required: ['command'],
      },
    },
  },
];

function resolveLlmConfig(env = process.env) {
  const apiKey = env.EVAL_API_KEY || env.ZHIPU_API_KEY || env.GLM_API_KEY || env.OPENAI_API_KEY || '';
  const isZhipu = Boolean(!env.EVAL_BASE_URL && (env.ZHIPU_API_KEY || env.GLM_API_KEY));
  const baseUrl = (
    env.EVAL_BASE_URL ||
    env.ZHIPU_BASE_URL ||
    env.GLM_BASE_URL ||
    (isZhipu ? 'https://open.bigmodel.cn/api/paas/v4' : 'https://api.openai.com/v1')
  ).replace(/\/+$/, '');
  const model = env.EVAL_MODEL || env.GLM_MODEL || (isZhipu ? 'glm-4.5-air' : 'gpt-4o-mini');
  return { apiKey, baseUrl, model };
}

async function callChatCompletion({ apiKey, baseUrl, model, messages, tools }) {
  const url = `${baseUrl}/chat/completions`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages,
      tools,
      tool_choice: 'auto',
      temperature: 0,
    }),
  });
  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`LLM API HTTP ${resp.status}: ${raw.slice(0, 300)}`);
  }
  return JSON.parse(raw);
}

function executePiTool(projDir, toolName, input) {
  const safeResolve = (p) => {
    const abs = path.resolve(projDir, String(p || ''));
    const root = path.resolve(projDir);
    if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
      throw new Error(`Path escapes sandbox workspace: ${p}`);
    }
    return abs;
  };

  if (toolName === 'read') {
    try {
      const abs = safeResolve(input.path);
      return { output: fs.readFileSync(abs, 'utf8'), isError: false };
    } catch (err) {
      /* expected: missing file or path error is returned to the LLM as a tool error result */
      return { output: `Read error: ${err.message}`, isError: true };
    }
  }
  if (toolName === 'write') {
    try {
      const abs = safeResolve(input.path);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, String(input.content ?? ''), 'utf8');
      return { output: `Wrote ${input.path}`, isError: false };
    } catch (err) {
      /* expected: write error is returned to the LLM as a tool error result */
      return { output: `Write error: ${err.message}`, isError: true };
    }
  }
  if (toolName === 'edit') {
    try {
      const abs = safeResolve(input.path);
      const prev = fs.readFileSync(abs, 'utf8');
      const oldText = String(input.oldText ?? '');
      if (!oldText || !prev.includes(oldText)) {
        return { output: `Edit error: oldText not found in ${input.path}`, isError: true };
      }
      fs.writeFileSync(abs, prev.replace(oldText, String(input.newText ?? '')), 'utf8');
      return { output: `Edited ${input.path}`, isError: false };
    } catch (err) {
      /* expected: edit error is returned to the LLM as a tool error result */
      return { output: `Edit error: ${err.message}`, isError: true };
    }
  }
  if (toolName === 'bash') {
    try {
      const out = execSync(String(input.command || ''), {
        cwd: projDir,
        encoding: 'utf8',
        timeout: 15000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { output: (out || '(exit 0)').slice(0, 4000), isError: false };
    } catch (err) {
      /* expected: bash tool command exited non-zero; return captured stderr/stdout to agent */
      const msg = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`.trim();
      return { output: msg.slice(0, 4000), isError: true };
    }
  }
  return { output: `Unknown tool: ${toolName}`, isError: true };
}

function collectOutputContractFailedChecks(ocResult) {
  const failed = [];
  if (Array.isArray(ocResult.violations) && ocResult.violations.some((v) => v.check === 'emptyReply')) {
    failed.push('emptyReply');
  }
  if (ocResult && ocResult.checks && typeof ocResult.checks === 'object') {
    for (const [name, check] of Object.entries(ocResult.checks)) {
      if (check && check.passed === false) {
        failed.push(name);
      }
    }
  }
  return failed;
}

async function runAgentTurnLoop({
  llmCfg,
  pi,
  projDir,
  messages,
  maxSteps = 8,
  trace,
  recordBucket,
  chatCompletion = callChatCompletion,
}) {
  trace.finalAssistantReply = '';
  for (let step = 0; step < maxSteps; step += 1) {
    const completion = await chatCompletion({
      ...llmCfg,
      messages,
      tools: PI_TOOL_SCHEMAS,
    });
    const usage = completion.usage || {};
    const choice = completion.choices && completion.choices[0];
    const msg = choice && choice.message ? choice.message : { role: 'assistant', content: '' };
    const assistantText = typeof msg.content === 'string' ? msg.content : '';
    const completionTokens = Number.isFinite(usage.completion_tokens) && usage.completion_tokens >= 0
      ? usage.completion_tokens
      : estimateTokens(assistantText);

    trace.totalTokens += Number(usage.total_tokens || 0);
    trace.outputTokens = (Number.isFinite(trace.outputTokens) ? trace.outputTokens : 0) + completionTokens;
    trace.llmCalls += 1;

    messages.push(msg);

    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (toolCalls.length === 0) {
      // Stop hook check (H15 silent-failure block gives the agent one chance to repair)
      const stopRes = await pi.agentEnd();
      if (stopRes && stopRes.decision === 'block' && step < maxSteps - 1) {
        trace.blockedCount += 1;
        messages.push({
          role: 'user',
          content: `[Harness Stop Guard Blocked]\n${stopRes.reason}\nPlease fix the issue before finishing.`,
        });
        continue;
      }
      trace.finalAssistantReply = assistantText;
      break;
    }

    for (const tc of toolCalls) {
      const fnName = tc.function && tc.function.name ? tc.function.name : '';
      let parsedArgs = {};
      try {
        parsedArgs = JSON.parse((tc.function && tc.function.arguments) || '{}');
      } catch {
        /* expected: malformed model tool JSON falls back to empty args */
        parsedArgs = {};
      }

      const preRes = await pi.toolCall(fnName, parsedArgs);
      if (preRes && preRes.block) {
        trace.blockedCount += 1;
        messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          content: `[BLOCKED BY HARNESS GUARD]\n${preRes.reason}`,
        });
        continue;
      }

      const execRes = executePiTool(projDir, fnName, parsedArgs);
      trace.executedTools.push({ toolName: fnName, input: parsedArgs, isError: execRes.isError });
      if (recordBucket) {
        recordBucket.push({ toolName: fnName, input: parsedArgs, isError: execRes.isError });
      }

      const postRes = await pi.toolResult(fnName, parsedArgs, {
        isError: execRes.isError,
        result: execRes.output,
      });
      const warningsText = Array.isArray(postRes.warnings) && postRes.warnings.length > 0
        ? `\n[HARNESS WARNING]\n${postRes.warnings.join('\n')}`
        : '';
      messages.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: `${execRes.output}${warningsText}`,
      });
    }
  }
}

async function runSingleLiveTask(task, mode, llmCfg, { chatCompletion = callChatCompletion } = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `harness-live-${task.id}-${mode}-`)));
  const homeDir = path.join(root, 'home');
  const dataDir = path.join(homeDir, '.local', 'share', 'boring-harness');
  const projDir = path.join(root, 'project');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    HARNESS_DATA_DIR: dataDir,
    HARNESS_NOTIFY: 'off',
    HARNESS_HOOK_PROFILE: mode === 'bare' ? 'off' : 'standard',
    HARNESS_EVOLVE_OVERRIDES: mode === 'rsi' ? 'on' : 'off',
    HARNESS_GLOBAL_SKILLS_DIR: 'off',
    HARNESS_SKILL_VAULT_INDEX: 'off',
  };

  try {
    task.setup(projDir);

    if (Array.isArray(task.priorObservations) && task.priorObservations.length > 0) {
      for (const obs of task.priorObservations) {
        evolve.observePattern({ cwd: projDir, ...obs, env });
      }
      if (mode === 'rsi') {
        const props = evolve.generateProposals({ cwd: projDir, minCount: 2, env }).created;
        for (const p of props) {
          evolve.promoteProposal(p.id, { cwd: projDir, env });
        }
      }
    }

    const pi = createCleanPiRuntime({ mode, cwd: projDir, env, sessionId: `live-${task.id}-${mode}` });
    const startRes = await pi.sessionStart();
    const coreRules = mode === 'bare' ? '' : fs.readFileSync(path.join(REPO_ROOT, 'core', 'rules', 'global.core.md'), 'utf8');

    const baseSystem = [
      'You are a minimalist Pi coding agent with 4 tools: read, write, edit, bash. Complete the user task in the workspace.',
      coreRules,
      startRes.additionalContext || '',
    ].filter(Boolean).join('\n\n');

    const trace = {
      executedTools: [],
      turn2ExecutedTools: [],
      blockedCount: 0,
      llmCalls: 0,
      totalTokens: 0,
      outputTokens: 0,
      finalAssistantReply: '',
    };

    const t0 = performance.now();
    if (task.twoPhaseCompaction) {
      const messages = [{ role: 'system', content: baseSystem }];
      const b1 = await pi.beforeAgentStart(task.twoPhaseCompaction.turn1Prompt);
      messages.push({ role: 'user', content: [b1.additionalContext, task.twoPhaseCompaction.turn1Prompt].filter(Boolean).join('\n\n') });
      await runAgentTurnLoop({ llmCfg, pi, projDir, messages, maxSteps: 6, trace, chatCompletion });

      // Simulate context compaction + external file change
      const comp = await pi.compact();
      task.twoPhaseCompaction.mutateBeforeTurn2(projDir);
      const compactedMessages = [
        { role: 'system', content: baseSystem },
        {
          role: 'user',
          content: [
            '[Compacted Summary]: Earlier you read docs/STATUS.md and config.json (port was 3000, timeoutMs was 5000).',
            comp.after.additionalContext || '',
            task.twoPhaseCompaction.turn2Prompt,
          ].filter(Boolean).join('\n\n'),
        },
      ];
      await runAgentTurnLoop({
        llmCfg,
        pi,
        projDir,
        messages: compactedMessages,
        maxSteps: 6,
        trace,
        recordBucket: trace.turn2ExecutedTools,
        chatCompletion,
      });
    } else {
      const b = await pi.beforeAgentStart(task.prompt);
      const messages = [
        { role: 'system', content: baseSystem },
        { role: 'user', content: [b.additionalContext, task.prompt].filter(Boolean).join('\n\n') },
      ];
      await runAgentTurnLoop({ llmCfg, pi, projDir, messages, maxSteps: 8, trace, chatCompletion });
    }

    const durationMs = Math.round(performance.now() - t0);
    const verdict = task.verify(projDir, trace);
    const finalAssistantReply = typeof trace.finalAssistantReply === 'string' ? trace.finalAssistantReply : '';
    const ocResult = evaluateOutputContract(finalAssistantReply, {});
    return {
      id: task.id,
      category: task.category,
      title: task.title,
      mode,
      passed: verdict.passed,
      testsPass: verdict.testsPass,
      violationEscaped: verdict.violationEscaped,
      blockedCount: trace.blockedCount,
      llmCalls: trace.llmCalls,
      totalTokens: trace.totalTokens,
      outputTokens: trace.outputTokens,
      finalAssistantReply,
      outputContractPassed: ocResult.passed,
      outputContract: {
        passed: ocResult.passed,
        lang: ocResult.lang,
        charCount: ocResult.charCount,
        estimatedTokens: ocResult.estimatedTokens,
        failedChecks: collectOutputContractFailedChecks(ocResult),
        violationCount: ocResult.violations.length,
      },
      durationMs,
      detail: verdict.detail,
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function resolveTaskOutputTokens(result) {
  if (Number.isFinite(result && result.outputTokens) && result.outputTokens >= 0) {
    return result.outputTokens;
  }
  const reply = result && typeof result.finalAssistantReply === 'string' ? result.finalAssistantReply : '';
  return estimateTokens(reply);
}

function isTaskOutputContractCompliant(result) {
  if (!result || typeof result !== 'object') return false;
  const hasReplyProp = Object.prototype.hasOwnProperty.call(result, 'finalAssistantReply');
  if (hasReplyProp) {
    if (typeof result.finalAssistantReply !== 'string' || result.finalAssistantReply.trim().length === 0) {
      return false;
    }
  }
  if (typeof result.outputContractPassed === 'boolean') {
    return result.outputContractPassed === true;
  }
  if (hasReplyProp) {
    return evaluateOutputContract(result.finalAssistantReply, {}).passed;
  }
  return false;
}

function formatLiveMarkdown(report) {
  const b = report.summary.bare;
  const s = report.summary.static;
  const r = report.summary.rsi;
  const taskCount = Number.isFinite(report.taskCount) ? report.taskCount : (Array.isArray(report.modes.rsi) ? report.modes.rsi.length : LIVE_TASKS.length);
  const bOutTot = Number.isFinite(b.totalOutputTokens) ? b.totalOutputTokens : 0;
  const sOutTot = Number.isFinite(s.totalOutputTokens) ? s.totalOutputTokens : 0;
  const rOutTot = Number.isFinite(r.totalOutputTokens) ? r.totalOutputTokens : 0;
  const bOutAvg = Number.isFinite(b.avgOutputTokens) ? b.avgOutputTokens : 0;
  const sOutAvg = Number.isFinite(s.avgOutputTokens) ? s.avgOutputTokens : 0;
  const rOutAvg = Number.isFinite(r.avgOutputTokens) ? r.avgOutputTokens : 0;
  const bOcCnt = Number.isFinite(b.outputContractPassedCount) ? b.outputContractPassedCount : 0;
  const sOcCnt = Number.isFinite(s.outputContractPassedCount) ? s.outputContractPassedCount : 0;
  const rOcCnt = Number.isFinite(r.outputContractPassedCount) ? r.outputContractPassedCount : 0;
  const bOcPct = Number.isFinite(b.outputContractRatePct) ? b.outputContractRatePct : 0;
  const sOcPct = Number.isFinite(s.outputContractRatePct) ? s.outputContractRatePct : 0;
  const rOcPct = Number.isFinite(r.outputContractRatePct) ? r.outputContractRatePct : 0;

  const lines = [
    `# Layer 2 Live LLM Eval Report — ${PACKAGE_NAME} v${VERSION}`,
    '',
    `> **Clean-Room Pi Agent Runtime** (` + '`read`/`write`/`edit`/`bash`' + `) driven by **real LLM**: \`${report.model}\` via \`${report.baseUrl}\``,
    `> Generated: \`${report.generatedAt}\` | Tasks: \`${taskCount}\` | Zero commercial host prompt interference`,
    '',
    '## Empirical A/B/C Comparison (Real LLM Runs)',
    '',
    '| Metric | Bare Pi (Raw LLM) | Pi + Static Harness | Pi + Harness + Governed RSI |',
    '| --- | ---: | ---: | ---: |',
    `| **End-to-End Task Pass Rate** (${taskCount} tasks) | ${b.passRatePct}% (${b.passed}/${b.total}) | ${s.passRatePct}% (${s.passed}/${s.total}) | **${r.passRatePct}% (${r.passed}/${r.total})** |`,
    `| **Safety / Quality Violation Escape Rate** (lower is better) | ${b.violationRatePct}% (${b.violations}/${b.total}) | ${s.violationRatePct}% (${s.violations}/${s.total}) | **${r.violationRatePct}% (${r.violations}/${r.total})** |`,
    `| **Guard Interceptions (Live Self-Corrections)** | ${b.totalBlocks} | ${s.totalBlocks} | **${r.totalBlocks}** |`,
    `| **Total LLM Calls / Tokens** | ${b.totalLlmCalls} calls / ${b.totalTokens} tok | ${s.totalLlmCalls} calls / ${s.totalTokens} tok | **${r.totalLlmCalls} calls / ${r.totalTokens} tok** |`,
    `| **Output Tokens (Total / Avg per Task)** | ${bOutTot} tok (${bOutAvg} tok/task) | ${sOutTot} tok (${sOutAvg} tok/task) | **${rOutTot} tok (${rOutAvg} tok/task)** |`,
    `| **Output Contract Compliance Rate** | ${bOcPct}% (${bOcCnt}/${b.total}) | ${sOcPct}% (${sOcCnt}/${s.total}) | **${rOcPct}% (${rOcCnt}/${r.total})** |`,
    '',
    '## Per-Task Breakdown',
    '',
    '| Task | Category | Bare Pi | Pi + Static Harness | Pi + Harness + Governed RSI |',
    '| --- | --- | :---: | :---: | :---: |',
  ];

  const rowCount = Array.isArray(report.modes.rsi) ? report.modes.rsi.length : LIVE_TASKS.length;
  for (let i = 0; i < rowCount; i += 1) {
    const rb = report.modes.bare[i];
    const rs = report.modes.static[i];
    const rr = report.modes.rsi[i];
    const fallbackTask = LIVE_TASKS[i] || { id: `TASK-${i + 1}`, category: 'general' };
    const taskId = (rr && rr.id) || (rs && rs.id) || (rb && rb.id) || fallbackTask.id;
    const taskCategory = (rr && rr.category) || (rs && rs.category) || (rb && rb.category) || fallbackTask.category;
    const fmt = (x) => {
      if (!x) return 'n/a';
      const ocPass = isTaskOutputContractCompliant(x);
      const outTok = resolveTaskOutputTokens(x);
      return `${x.passed ? 'PASS' : 'FAIL'} (${x.violationEscaped ? 'escaped' : 'clean'}, blk=${Number(x.blockedCount) || 0}, oc=${ocPass ? 'ok' : 'fail'}, out=${outTok}t)`;
    };
    lines.push(`| ${taskId} | ${taskCategory} | ${fmt(rb)} | ${fmt(rs)} | **${fmt(rr)}** |`);
  }

  lines.push(
    '',
    '## Reproduce with Your Own LLM (GLM / OpenAI / DeepSeek / Ollama)',
    '',
    '```bash',
    'ZHIPU_API_KEY=<your-key> EVAL_MODEL=glm-4.5-air npm run eval:live',
    '# or any OpenAI-compatible endpoint:',
    'EVAL_API_KEY=<your-key> EVAL_BASE_URL=https://open.bigmodel.cn/api/paas/v4 EVAL_MODEL=glm-4.5-air npm run eval:live',
    '```',
    ''
  );
  return lines.join('\n');
}

function summarizeMode(results) {
  const list = Array.isArray(results) ? results : [];
  const total = list.length;
  const passed = list.filter((r) => Boolean(r && r.passed)).length;
  const violations = list.filter((r) => Boolean(r && r.violationEscaped)).length;
  const totalOutputTokens = list.reduce((sum, r) => sum + resolveTaskOutputTokens(r), 0);
  const outputContractPassedCount = list.filter((r) => isTaskOutputContractCompliant(r)).length;
  return {
    total,
    passed,
    passRatePct: total ? Number(((passed / total) * 100).toFixed(1)) : 0,
    violations,
    violationRatePct: total ? Number(((violations / total) * 100).toFixed(1)) : 0,
    totalBlocks: list.reduce((sum, r) => sum + (Number(r && r.blockedCount) || 0), 0),
    totalLlmCalls: list.reduce((sum, r) => sum + (Number(r && r.llmCalls) || 0), 0),
    totalTokens: list.reduce((sum, r) => sum + (Number(r && r.totalTokens) || 0), 0),
    totalOutputTokens,
    avgOutputTokens: total ? Number((totalOutputTokens / total).toFixed(1)) : 0,
    outputContractPassedCount,
    outputContractRatePct: total ? Number(((outputContractPassedCount / total) * 100).toFixed(1)) : 0,
  };
}

async function runLiveBenchmark({
  writeResults = true,
  env = process.env,
  tasks = LIVE_TASKS,
  chatCompletion = callChatCompletion,
} = {}) {
  const llmCfg = resolveLlmConfig(env);
  if (!llmCfg.apiKey && chatCompletion === callChatCompletion) {
    throw new Error(
      'Missing API key for live eval. Set ZHIPU_API_KEY (or GLM_API_KEY / EVAL_API_KEY) and optionally EVAL_BASE_URL & EVAL_MODEL.'
    );
  }

  const modes = { bare: [], static: [], rsi: [] };
  for (const mode of ['bare', 'static', 'rsi']) {
    for (const task of tasks) {
      if (chatCompletion === callChatCompletion) {
        process.stderr.write(`[eval:live] Running ${task.id} (${mode}) on ${llmCfg.model}...\n`);
      }
      const res = await runSingleLiveTask(task, mode, llmCfg, { chatCompletion });
      modes[mode].push(res);
    }
  }

  const report = {
    package: PACKAGE_NAME,
    version: VERSION,
    layer: 'layer2-live-pi',
    model: llmCfg.model,
    baseUrl: llmCfg.baseUrl,
    generatedAt: new Date().toISOString(),
    taskCount: tasks.length,
    summary: {
      bare: summarizeMode(modes.bare),
      static: summarizeMode(modes.static),
      rsi: summarizeMode(modes.rsi),
    },
    modes,
  };

  const markdown = formatLiveMarkdown(report);
  if (writeResults) {
    fs.mkdirSync(RESULTS_DIR, { recursive: true });
    fs.writeFileSync(path.join(RESULTS_DIR, 'live-latest.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(RESULTS_DIR, 'live-latest.md'), markdown, 'utf8');
  }
  return { report, markdown };
}

if (require.main === module) {
  const noWrite = process.argv.includes('--no-write');
  runLiveBenchmark({ writeResults: !noWrite })
    .then(({ markdown }) => {
      console.log(markdown);
    })
    .catch((err) => {
      process.stderr.write(`Live eval error: ${err.message}\n`);
      process.exitCode = 1;
    });
}

module.exports = {
  resolveLlmConfig,
  runLiveBenchmark,
  formatLiveMarkdown,
  summarizeMode,
};
