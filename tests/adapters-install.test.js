'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const HARNESS_BIN = path.join(REPO_ROOT, 'bin', 'harness.js');
const CLAUDE_HOOK_ENTRY = path.join(REPO_ROOT, 'adapters', 'claude', 'hook-entry.js');
const ANTIGRAVITY_HOOK_ENTRY = path.join(REPO_ROOT, 'adapters', 'antigravity', 'hook-entry.js');
const CODEX_HOOK_ENTRY = path.join(REPO_ROOT, 'adapters', 'codex', 'hook-entry.js');
const CODEX_PRE_COMMIT = path.join(REPO_ROOT, 'adapters', 'codex', 'git-pre-commit.sh');
const CODEX_PRE_COMMIT_CMD = path.join(REPO_ROOT, 'adapters', 'codex', 'git-pre-commit.cmd');

const { handleClaudePayload } = require('../adapters/claude/hook-entry');
const {
  handleAntigravityPayload,
  mapAntigravityToolCall,
  normalizeAntigravityEvent,
  resolveBrainTranscriptPath,
} = require('../adapters/antigravity/hook-entry');
const {
  handleCodexPayload,
  mapCodexToolCall,
  normalizeCodexEvent,
} = require('../adapters/codex/hook-entry');
const { CODEX_EVENTS, CODEX_MATCHER_EVENTS } = require('../adapters/codex/manifest');

function withTempDir(t, prefix = 'harness-adapters-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function runCli(args, { cwd = REPO_ROOT, input = '', env = {} } = {}) {
  return spawnSync(process.execPath, [HARNESS_BIN, ...args], {
    cwd,
    input,
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HARNESS_NOTIFY: 'off',
      ...env,
    },
  });
}

function runHookScript(scriptPath, eventName, payload, env = {}) {
  return spawnSync(process.execPath, [scriptPath, eventName], {
    cwd: REPO_ROOT,
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...process.env,
      NODE_ENV: 'test',
      HARNESS_NOTIFY: 'off',
      ...env,
    },
  });
}

test('Claude hook-entry strict Zod schema contract across all 7 events', async () => {
  const preBlock = await handleClaudePayload(
    'PreToolUse',
    {
      session_id: 's1',
      cwd: REPO_ROOT,
      model: 'claude-sonnet-4-6',
      tool_name: 'Bash',
      tool_input: { command: 'rm -rf /' },
    },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.host, 'claude');
        assert.equal(ev.toolName, 'Bash');
        assert.equal(ev.toolInput.command, 'rm -rf /');
        assert.equal(ev.modelName, 'claude-sonnet-4-6');
        assert.equal(ev.rawPayload.model, 'claude-sonnet-4-6');
        return { decision: 'block', reason: 'Destructive command blocked', additionalContext: '', warnings: [] };
      },
    }
  );
  assert.equal(preBlock.exitCode, 0);
  assert.equal(preBlock.stderr, '');
  assert.deepEqual(JSON.parse(preBlock.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Destructive command blocked',
    },
  });

  const preAdvise = await handleClaudePayload(
    'PreToolUse',
    { session_id: 's1', cwd: REPO_ROOT, tool_name: 'Edit', tool_input: { file_path: 'a.js' } },
    {
      dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '[SuggestCompact]', warnings: [] }),
    }
  );
  assert.deepEqual(JSON.parse(preAdvise.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: '[SuggestCompact]',
    },
  });

  const postBlock = await handleClaudePayload(
    'PostToolUse',
    { session_id: 's1', tool_name: 'Edit', tool_input: { file_path: 'a.js' } },
    {
      dispatchEvent: () => ({ decision: 'block', reason: 'PostToolUse guard failed', additionalContext: '', warnings: [] }),
    }
  );
  assert.deepEqual(JSON.parse(postBlock.stdout), {
    decision: 'block',
    reason: 'PostToolUse guard failed',
  });

  const postWarn = await handleClaudePayload(
    'PostToolUse',
    { session_id: 's1', tool_name: 'Edit', tool_input: { file_path: 'a.js' } },
    {
      dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: ['SF01 at a.js:3'] }),
    }
  );
  assert.deepEqual(JSON.parse(postWarn.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: 'SF01 at a.js:3',
    },
  });

  const sessionStartCompact = await handleClaudePayload(
    'SessionStart',
    { session_id: 's1', source: 'compact', model: 'claude-opus-4-6[1m]' },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.source, 'compact');
        assert.equal(ev.rawPayload.source, 'compact');
        assert.equal(ev.modelName, 'claude-opus-4-6[1m]');
        return { decision: 'allow', reason: '', additionalContext: 'Recovered STATUS.md', warnings: [] };
      },
    }
  );
  assert.deepEqual(JSON.parse(sessionStartCompact.stdout), {
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: 'Recovered STATUS.md',
    },
  });

  const stopBlock = await handleClaudePayload(
    'Stop',
    { session_id: 's1', stop_hook_active: false },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.stopIteration, 1);
        return { decision: 'block', reason: 'Silent failure detected at a.js:10', additionalContext: '', warnings: [] };
      },
    }
  );
  assert.equal(stopBlock.exitCode, 0);
  assert.deepEqual(JSON.parse(stopBlock.stdout), {
    decision: 'block',
    reason: 'Silent failure detected at a.js:10',
  });

  // Non-blocking Stop with warning MUST emit systemMessage and NEVER hookSpecificOutput
  const stopRetryWithWarn = await handleClaudePayload(
    'Stop',
    { session_id: 's1', stop_hook_active: true },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.stopIteration, 2);
        return { decision: 'allow', reason: '', additionalContext: '', warnings: ['[Stop Warning] leftover SF01'] };
      },
    }
  );
  const stopRetryParsed = JSON.parse(stopRetryWithWarn.stdout);
  assert.equal('hookSpecificOutput' in stopRetryParsed, false);
  assert.deepEqual(stopRetryParsed, { systemMessage: '[Stop Warning] leftover SF01' });

  const stopEmpty = await handleClaudePayload(
    'Stop',
    { session_id: 's1', stop_hook_active: true },
    {
      dispatchEvent: () => ({ decision: 'block', reason: 'Should not re-block', additionalContext: '', warnings: [] }),
    }
  );
  assert.equal(stopEmpty.exitCode, 0);
  assert.deepEqual(JSON.parse(stopEmpty.stdout), {});

  // PreCompact MUST emit systemMessage (or {}) and NEVER hookSpecificOutput
  const preCompactOut = await handleClaudePayload(
    'PreCompact',
    { session_id: 's1' },
    {
      dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: 'Snapshot saved', warnings: ['Sync STATUS'] }),
    }
  );
  const preCompactParsed = JSON.parse(preCompactOut.stdout);
  assert.equal('hookSpecificOutput' in preCompactParsed, false);
  assert.deepEqual(preCompactParsed, { systemMessage: 'Snapshot saved\n\nSync STATUS' });

  const preCompactEmpty = await handleClaudePayload(
    'PreCompact',
    { session_id: 's1' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: [] }) }
  );
  assert.deepEqual(JSON.parse(preCompactEmpty.stdout), {});

  // SessionEnd MUST ALWAYS emit {} and NEVER hookSpecificOutput
  const sessionEndOut = await handleClaudePayload(
    'SessionEnd',
    { session_id: 's1' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: 'ignored', warnings: ['ignored'] }) }
  );
  assert.deepEqual(JSON.parse(sessionEndOut.stdout), {});

  const nonBlocking = await handleClaudePayload(
    'UserPromptSubmit',
    { session_id: 's1', prompt: 'help' },
    {
      dispatchEvent: () => ({
        decision: 'allow',
        reason: '',
        additionalContext: '[SkillHint] sepia',
        warnings: ['Low context warning'],
      }),
    }
  );
  assert.equal(nonBlocking.exitCode, 0);
  assert.deepEqual(JSON.parse(nonBlocking.stdout), {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: '[SkillHint] sepia\n\nLow context warning',
    },
  });

  const empty = await handleClaudePayload(
    'PostToolUse',
    { session_id: 's1', tool_name: 'Read', tool_input: { file_path: 'a.js' } },
    {
      dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: [] }),
    }
  );
  assert.equal(empty.exitCode, 0);
  assert.deepEqual(JSON.parse(empty.stdout), {});
  assert.equal(empty.stderr, '');
});

test('Claude hook-entry subprocess outputs {} and does not echo stdin on empty result', (t) => {
  const tmpData = withTempDir(t, 'harness-claude-sub-');
  const res = runHookScript(
    CLAUDE_HOOK_ENTRY,
    'SessionEnd',
    { session_id: 's-sub', cwd: REPO_ROOT, secretMarker: 'DO_NOT_ECHO_ME' },
    { HARNESS_DATA_DIR: tmpData, HARNESS_HOOK_PROFILE: 'off' }
  );
  assert.equal(res.status, 0);
  assert.equal(res.stdout.includes('DO_NOT_ECHO_ME'), false);
  assert.deepEqual(JSON.parse(res.stdout), {});
  assert.equal(res.stderr, '');
});

test('Antigravity toolCall mapping covers run_command, edit/replace variants, write_file, read/view, grep/find', () => {
  assert.deepEqual(
    mapAntigravityToolCall({ name: 'run_command', args: { CommandLine: 'npm test' } }).toolName,
    'Bash'
  );
  assert.equal(
    mapAntigravityToolCall({ name: 'run_command', args: { CommandLine: 'npm test' } }).toolInput.command,
    'npm test'
  );

  for (const editTool of ['edit_file', 'multi_edit', 'replace_file_content', 'multi_replace_file_content']) {
    const mapped = mapAntigravityToolCall({
      name: editTool,
      args: { TargetFile: '/tmp/foo.js', Target: 'old()', Replacement: 'new()' },
    });
    assert.equal(mapped.toolName, 'Edit');
    assert.equal(mapped.toolInput.filePath, '/tmp/foo.js');
    assert.equal(mapped.toolInput.oldString, 'old()');
    assert.equal(mapped.toolInput.newString, 'new()');
  }

  const writeMapped = mapAntigravityToolCall({
    name: 'write_file',
    args: { TargetFile: '/tmp/new.js', Content: 'console.log(1);' },
  });
  assert.equal(writeMapped.toolName, 'Write');
  assert.equal(writeMapped.toolInput.filePath, '/tmp/new.js');
  assert.equal(writeMapped.toolInput.content, 'console.log(1);');

  const viewMapped = mapAntigravityToolCall({
    name: 'view_file',
    args: { AbsolutePath: '/tmp/read.js' },
  });
  assert.equal(viewMapped.toolName, 'Read');
  assert.equal(viewMapped.toolInput.filePath, '/tmp/read.js');

  const grepMapped = mapAntigravityToolCall({
    name: 'grep_search',
    args: { SearchPath: '/tmp/src' },
  });
  assert.equal(grepMapped.toolName, 'Grep');
  assert.equal(grepMapped.toolInput.filePath, '/tmp/src');

  const normalized = normalizeAntigravityEvent('PreToolUse', {
    conversationId: 'conv-1',
    workspacePaths: ['/workspace/demo'],
    lastUserInput: 'run tests',
    executionNum: 1,
  });
  assert.equal(normalized.host, 'antigravity');
  assert.equal(normalized.cwd, '/workspace/demo');
  assert.equal(normalized.prompt, 'run tests');
  assert.equal(normalized.sessionId, 'conv-1');
});

test('Antigravity hook-entry contract: PreToolUse deny/allow, PostToolUse always {}, PreInvocation/SessionStart injectSteps, Stop loop prevention', async () => {
  const denyRes = await handleAntigravityPayload(
    'PreToolUse',
    { conversationId: 'ag-1', toolCall: { name: 'run_command', args: { CommandLine: 'git reset --hard' } } },
    { dispatchEvent: () => ({ decision: 'block', reason: 'Unsafe reset blocked', additionalContext: '', warnings: [] }) }
  );
  assert.equal(denyRes.exitCode, 0);
  assert.deepEqual(JSON.parse(denyRes.stdout), { decision: 'deny', reason: 'Unsafe reset blocked' });

  const allowRes = await handleAntigravityPayload(
    'PreToolUse',
    { conversationId: 'ag-1', toolCall: { name: 'view_file', args: { AbsolutePath: 'a.js' } } },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: [] }) }
  );
  assert.equal(allowRes.exitCode, 0);
  assert.deepEqual(JSON.parse(allowRes.stdout), { decision: 'allow' });

  // PostToolUse MUST ALWAYS return {} even if dispatcher returned warnings/context
  const postRes = await handleAntigravityPayload(
    'PostToolUse',
    { conversationId: 'ag-1', toolCall: { name: 'edit_file', args: { Path: 'a.js' } } },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: 'ignored here', warnings: ['buffered'] }) }
  );
  assert.equal(postRes.exitCode, 0);
  assert.deepEqual(JSON.parse(postRes.stdout), {});

  const preInvNonEmpty = await handleAntigravityPayload(
    'PreInvocation',
    { conversationId: 'ag-1', lastUserInput: 'prose de-ai' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '[SkillHint] sepia', warnings: ['Buffered warn'] }) }
  );
  assert.equal(preInvNonEmpty.exitCode, 0);
  assert.deepEqual(JSON.parse(preInvNonEmpty.stdout), {
    injectSteps: [{ systemMessage: { systemMessage: '[SkillHint] sepia\n\nBuffered warn' } }],
  });

  const preInvEmpty = await handleAntigravityPayload(
    'SessionStart',
    { conversationId: 'ag-1' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '', warnings: [] }) }
  );
  assert.equal(preInvEmpty.exitCode, 0);
  assert.deepEqual(JSON.parse(preInvEmpty.stdout), {});

  // Stop: executionNum 1 + NO_TOOL_CALL + block -> continue
  const stopFirst = await handleAntigravityPayload(
    'Stop',
    { conversationId: 'ag-1', executionNum: 1, terminationReason: 'NO_TOOL_CALL' },
    { dispatchEvent: () => ({ decision: 'block', reason: 'Fix empty catch first', additionalContext: '', warnings: [] }) }
  );
  assert.equal(stopFirst.exitCode, 0);
  assert.deepEqual(JSON.parse(stopFirst.stdout), { decision: 'continue', reason: 'Fix empty catch first' });

  // Stop: executionNum 2 MUST return allow (loop prevention)
  const stopSecond = await handleAntigravityPayload(
    'Stop',
    { conversationId: 'ag-1', executionNum: 2, terminationReason: 'NO_TOOL_CALL' },
    { dispatchEvent: () => ({ decision: 'block', reason: 'Should allow on executionNum 2', additionalContext: '', warnings: [] }) }
  );
  assert.equal(stopSecond.exitCode, 0);
  assert.deepEqual(JSON.parse(stopSecond.stdout), { decision: 'allow' });

  // Stop: non-NO_TOOL_CALL terminationReason -> allow
  const stopCanceled = await handleAntigravityPayload(
    'Stop',
    { conversationId: 'ag-1', executionNum: 1, terminationReason: 'USER_CANCELED' },
    { dispatchEvent: () => ({ decision: 'block', reason: 'Should allow on cancel', additionalContext: '', warnings: [] }) }
  );
  assert.equal(stopCanceled.exitCode, 0);
  assert.deepEqual(JSON.parse(stopCanceled.stdout), { decision: 'allow' });
});

test('Antigravity subprocess PostToolUse always outputs {} and flushes buffered context on PreInvocation via real dispatcher', (t) => {
  const tmpData = withTempDir(t, 'harness-ag-sub-');
  const tmpProj = withTempDir(t, 'harness-ag-proj-');
  const badFile = path.join(tmpProj, 'app.js');
  fs.writeFileSync(badFile, 'try { work(); } catch (e) {}\n', 'utf8');

  const postSub = runHookScript(
    ANTIGRAVITY_HOOK_ENTRY,
    'PostToolUse',
    {
      conversationId: 'ag-flush-1',
      workspacePaths: [tmpProj],
      toolCall: {
        name: 'write_file',
        args: { TargetFile: badFile, Content: 'try { work(); } catch (e) {}\n' },
      },
    },
    { HARNESS_DATA_DIR: tmpData }
  );
  assert.equal(postSub.status, 0);
  assert.deepEqual(JSON.parse(postSub.stdout), {});

  const preInvSub = runHookScript(
    ANTIGRAVITY_HOOK_ENTRY,
    'PreInvocation',
    {
      conversationId: 'ag-flush-1',
      workspacePaths: [tmpProj],
      lastUserInput: 'check status',
    },
    { HARNESS_DATA_DIR: tmpData }
  );
  assert.equal(preInvSub.status, 0);
  const parsed = JSON.parse(preInvSub.stdout);
  assert.ok(Array.isArray(parsed.injectSteps), 'PreInvocation should flush buffered warnings via injectSteps');
  assert.match(parsed.injectSteps[0].systemMessage.systemMessage, /SF01|empty catch|silent/i);
});

test('Antigravity modelName forwarding & sandboxed HARNESS_AGY_BRAIN_DIR transcript fallback with traversal rejection', (t) => {
  const tmpBrain = withTempDir(t, 'harness-ag-brain-');
  const convId = 'conv-uuid-1234';
  const transcriptPath = path.join(tmpBrain, convId, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, '{"usage":{"input_tokens":42000}}\n', 'utf8');

  const outsideFile = path.join(tmpBrain, '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(outsideFile), { recursive: true });
  fs.writeFileSync(outsideFile, '{"usage":{"input_tokens":99999}}\n', 'utf8');

  const env = { ...process.env, HARNESS_AGY_BRAIN_DIR: tmpBrain };

  const normalized = normalizeAntigravityEvent(
    'PreInvocation',
    { conversationId: convId, modelName: 'claude-opus-4-6-thinking', lastUserInput: 'hi' },
    env
  );
  assert.equal(normalized.modelName, 'claude-opus-4-6-thinking');
  assert.equal(normalized.transcriptPath, transcriptPath);

  // Explicit transcriptPath takes precedence over fallback
  const explicit = normalizeAntigravityEvent(
    'PreInvocation',
    { conversationId: convId, transcriptPath: '/custom/t.jsonl', model: 'gemini-3.1-pro' },
    env
  );
  assert.equal(explicit.modelName, 'gemini-3.1-pro');
  assert.equal(explicit.transcriptPath, '/custom/t.jsonl');

  // Path traversal attempts MUST be rejected
  for (const badId of ['..', '../outside', 'a/b', 'a\\b', `${convId}/..`, '.']) {
    assert.equal(resolveBrainTranscriptPath({ conversationId: badId }, env), '');
  }
  assert.equal(resolveBrainTranscriptPath({ conversation_id: 'nonexistent-id' }, env), '');
  assert.equal(
    resolveBrainTranscriptPath({ conversationId: convId }, { ...env, HARNESS_AGY_BRAIN_DIR: 'off' }),
    ''
  );
});

test('Codex hook-entry covers all 8 native 0.167.0 events, tool normalizations, strict schemas & executable git-pre-commit.sh', async (t) => {
  assert.deepEqual(CODEX_EVENTS, [
    'SessionStart',
    'UserPromptSubmit',
    'PreToolUse',
    'PostToolUse',
    'PreCompact',
    'PostCompact',
    'Stop',
    'SessionEnd',
  ]);

  // Tool normalizations: exec_command, shell, read_file, write_file, edit_file, apply_patch
  assert.deepEqual(mapCodexToolCall('exec_command', { cmd: 'git status' }).toolName, 'Bash');
  assert.equal(mapCodexToolCall('exec_command', { cmd: 'git status' }).toolInput.command, 'git status');
  assert.equal(mapCodexToolCall('shell', { command: 'npm test' }).toolInput.command, 'npm test');
  assert.equal(mapCodexToolCall('read_file', { path: 'src/a.js' }).toolName, 'Read');
  assert.equal(mapCodexToolCall('read_file', { path: 'src/a.js' }).toolInput.filePath, 'src/a.js');
  assert.equal(mapCodexToolCall('write_file', { file_path: 'src/b.js', content: 'hi' }).toolName, 'Write');
  assert.equal(mapCodexToolCall('write_file', { file_path: 'src/b.js', content: 'hi' }).toolInput.content, 'hi');
  assert.equal(mapCodexToolCall('edit_file', { path: 'src/c.js', old_string: 'a', new_string: 'b' }).toolName, 'Edit');
  assert.equal(mapCodexToolCall('edit_file', { path: 'src/c.js', old_string: 'a', new_string: 'b' }).toolInput.filePath, 'src/c.js');

  const patchCall = mapCodexToolCall('apply_patch', {
    input: [
      '*** Begin Patch',
      '*** Update File: core/app.js',
      '@@',
      '-oldLine();',
      '+newLine();',
      '*** Add File: core/extra.js',
      '+export const x = 1;',
      '*** Delete File: core/old.js',
      '*** End Patch',
    ].join('\n'),
  });
  assert.equal(patchCall.toolName, 'Edit');
  assert.equal(patchCall.toolInput.filePath, 'core/app.js');
  assert.deepEqual(patchCall.toolInput.filePaths, ['core/app.js', 'core/extra.js', 'core/old.js']);
  assert.match(patchCall.toolInput.newString, /newLine\(\)/);

  // Strict schema outputs per Codex 0.167.0
  const sessionStart = await handleCodexPayload(
    'SessionStart',
    { session_id: 'cx-1', cwd: REPO_ROOT, source: 'compact', model: 'gpt-5.4' },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.source, 'compact');
        assert.equal(ev.modelName, 'gpt-5.4');
        return { decision: 'allow', reason: '', additionalContext: 'STATUS loaded', warnings: [] };
      },
    }
  );
  assert.deepEqual(JSON.parse(sessionStart.stdout), {
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'STATUS loaded' },
  });

  const userPrompt = await handleCodexPayload(
    'UserPromptSubmit',
    { session_id: 'cx-1', prompt: 'prose de-ai' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '[SkillHint] sepia', warnings: [] }) }
  );
  assert.deepEqual(JSON.parse(userPrompt.stdout), {
    hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: '[SkillHint] sepia' },
  });

  const preDeny = await handleCodexPayload(
    'PreToolUse',
    { session_id: 'cx-1', tool_name: 'exec_command', tool_input: { cmd: 'rm -rf /' } },
    { dispatchEvent: () => ({ decision: 'block', reason: 'Destructive rm blocked', additionalContext: '', warnings: [] }) }
  );
  assert.equal(preDeny.exitCode, 0);
  assert.deepEqual(JSON.parse(preDeny.stdout), {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: 'Destructive rm blocked',
    },
  });

  const postBlock = await handleCodexPayload(
    'PostToolUse',
    { session_id: 'cx-1', tool_name: 'apply_patch', tool_input: { input: '*** Update File: a.js\n+x\n' } },
    { dispatchEvent: () => ({ decision: 'block', reason: 'PostToolUse block', additionalContext: '', warnings: [] }) }
  );
  assert.deepEqual(JSON.parse(postBlock.stdout), { decision: 'block', reason: 'PostToolUse block' });

  const preCompact = await handleCodexPayload(
    'PreCompact',
    { session_id: 'cx-1', trigger: 'auto' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: 'Snapshot saved', warnings: [] }) }
  );
  const preCompactObj = JSON.parse(preCompact.stdout);
  assert.equal('hookSpecificOutput' in preCompactObj, false);
  assert.deepEqual(preCompactObj, { systemMessage: 'Snapshot saved' });

  const postCompact = await handleCodexPayload(
    'PostCompact',
    { session_id: 'cx-1', trigger: 'auto' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: '[Harness Post-Compaction Recovery]', warnings: [] }) }
  );
  const postCompactObj = JSON.parse(postCompact.stdout);
  assert.equal('hookSpecificOutput' in postCompactObj, false);
  assert.deepEqual(postCompactObj, { systemMessage: '[Harness Post-Compaction Recovery]' });

  const stopBlock = await handleCodexPayload(
    'Stop',
    { session_id: 'cx-1', stop_hook_active: false },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.stopIteration, 1);
        return { decision: 'block', reason: 'Fix SF01 first', additionalContext: '', warnings: [] };
      },
    }
  );
  assert.deepEqual(JSON.parse(stopBlock.stdout), { decision: 'block', reason: 'Fix SF01 first' });

  const stopRetryWarn = await handleCodexPayload(
    'Stop',
    { session_id: 'cx-1', stop_hook_active: true },
    {
      dispatchEvent: (ev) => {
        assert.equal(ev.stopIteration, 2);
        return { decision: 'allow', reason: '', additionalContext: '', warnings: ['[Stop Warning] SF01'] };
      },
    }
  );
  const stopRetryObj = JSON.parse(stopRetryWarn.stdout);
  assert.equal('hookSpecificOutput' in stopRetryObj, false);
  assert.deepEqual(stopRetryObj, { systemMessage: '[Stop Warning] SF01' });

  const sessionEnd = await handleCodexPayload(
    'SessionEnd',
    { session_id: 'cx-1', reason: 'other' },
    { dispatchEvent: () => ({ decision: 'allow', reason: '', additionalContext: 'ignored', warnings: [] }) }
  );
  assert.deepEqual(JSON.parse(sessionEnd.stdout), {});

  // Subprocess --event flag & off profile
  const tmpData = withTempDir(t, 'harness-codex-sub-');
  const subFlag = spawnSync(process.execPath, [CODEX_HOOK_ENTRY, '--event', 'PostCompact'], {
    cwd: REPO_ROOT,
    input: JSON.stringify({ session_id: 'cx-sub', cwd: REPO_ROOT, trigger: 'auto' }),
    encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'test', HARNESS_NOTIFY: 'off', HARNESS_DATA_DIR: tmpData },
  });
  assert.equal(subFlag.status, 0, subFlag.stderr);
  const postSubObj = JSON.parse(subFlag.stdout);
  assert.equal('hookSpecificOutput' in postSubObj, false);
  assert.match(postSubObj.systemMessage, /Post-Compaction Recovery/i);

  const subOff = runHookScript(
    CODEX_HOOK_ENTRY,
    'SessionStart',
    { session_id: 'cx-sub', cwd: REPO_ROOT },
    { HARNESS_DATA_DIR: tmpData, HARNESS_HOOK_PROFILE: 'off' }
  );
  assert.equal(subOff.status, 0);
  assert.deepEqual(JSON.parse(subOff.stdout), {});

  // Verify git-pre-commit wrapper is executable and blocks staged .env in an isolated temp git repo
  if (process.platform === 'win32') {
    assert.equal(fs.existsSync(CODEX_PRE_COMMIT_CMD), true);
  } else {
    fs.accessSync(CODEX_PRE_COMMIT, fs.constants.X_OK);
    fs.accessSync(HARNESS_BIN, fs.constants.X_OK);
  }

  const tmpRepo = withTempDir(t, 'harness-git-hook-');
  execFileSync('git', ['init'], { cwd: tmpRepo, stdio: 'ignore' });
  fs.writeFileSync(path.join(tmpRepo, '.env'), 'API_KEY=plain_value\n', 'utf8');
  execFileSync('git', ['add', '.env'], { cwd: tmpRepo, stdio: 'ignore' });

  const hookRun = process.platform === 'win32'
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', CODEX_PRE_COMMIT_CMD], {
        cwd: tmpRepo,
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'test', HARNESS_NOTIFY: 'off' },
      })
    : spawnSync(CODEX_PRE_COMMIT, [], {
        cwd: tmpRepo,
        encoding: 'utf8',
        env: { ...process.env, NODE_ENV: 'test', HARNESS_NOTIFY: 'off' },
      });
  assert.notEqual(hookRun.status, 0);
  assert.match(hookRun.stderr || '', /\.env/i);
});

test('harness install default & --dry-run make ZERO writes to --home sandbox', (t) => {
  const tmpHome = withTempDir(t, 'harness-dryrun-home-');
  const claudeSettings = path.join(tmpHome, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
  const initialSettings = JSON.stringify({ theme: 'dark' }, null, 2);
  fs.writeFileSync(claudeSettings, initialSettings, 'utf8');

  const defaultInstall = runCli(['install', '--home', tmpHome]);
  assert.equal(defaultInstall.status, 0, defaultInstall.stderr);
  assert.match(defaultInstall.stdout, /Dry-run only/i);
  assert.equal(fs.readFileSync(claudeSettings, 'utf8'), initialSettings);
  assert.equal(fs.existsSync(path.join(tmpHome, '.claude', 'CLAUDE.md')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.gemini', 'config', 'plugins', 'boring-harness')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.codex', 'AGENTS.md')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.local', 'share', 'boring-harness', 'install-state.json')), false);

  const explicitDryRun = runCli(['install', '--dry-run', '--home', tmpHome]);
  assert.equal(explicitDryRun.status, 0, explicitDryRun.stderr);
  assert.equal(fs.readFileSync(claudeSettings, 'utf8'), initialSettings);
  assert.equal(fs.existsSync(path.join(tmpHome, '.local', 'share', 'boring-harness', 'install-state.json')), false);

  const diffRun = runCli(['diff', '--home', tmpHome]);
  assert.equal(diffRun.status, 0, diffRun.stderr);
  assert.match(diffRun.stdout, /\[CREATE\]/);
  assert.match(diffRun.stdout, /\[UPDATE\]/);
});

test('Full sandbox lifecycle in --home <tmp>: install --apply, idempotency, doctor, memory CLI, and rollback', (t) => {
  const tmpHome = withTempDir(t, 'harness-lifecycle-home-');

  // Pre-populate realistic mock user files
  const claudeDir = path.join(tmpHome, '.claude');
  const claudeMdPath = path.join(claudeDir, 'CLAUDE.md');
  const claudeSettingsPath = path.join(claudeDir, 'settings.json');
  fs.mkdirSync(claudeDir, { recursive: true });
  const originalClaudeMd = '# Old Claude Rules\nLegacy v1\n';
  const originalClaudeSettings = `${JSON.stringify({
    theme: 'dark',
    hooks: {
      SessionStart: [
        {
          hooks: [
            {
              type: 'command',
              command: '/home/tester/.claude/harness/ponytail-context.sh',
              timeout: 10,
              statusMessage: 'Loading ponytail defaults...',
            },
            {
              type: 'command',
              command: '/home/tester/.claude/harness/update.sh',
              timeout: 60,
              statusMessage: 'Updating harness skills...',
            },
          ],
        },
      ],
    },
  }, null, 2)}\n`;
  fs.writeFileSync(claudeMdPath, originalClaudeMd, 'utf8');
  fs.writeFileSync(claudeSettingsPath, originalClaudeSettings, 'utf8');

  const migratedDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'migrated-settings');
  const migratedRulePath = path.join(migratedDir, 'rules', 'global.md');
  const migratedSkillPath = path.join(migratedDir, 'skills', 'ponytail', 'SKILL.md');
  const migratedPluginJsonPath = path.join(migratedDir, 'plugin.json');
  fs.mkdirSync(path.dirname(migratedRulePath), { recursive: true });
  fs.mkdirSync(path.dirname(migratedSkillPath), { recursive: true });
  const originalMigratedRule = '---\ntrigger: always_on\n---\nOld global rule\n';
  const originalSkillContent = '# Ponytail Skill\nKeep untouched!\n';
  const originalMigratedPlugin = '{"name":"migrated-settings"}\n';
  fs.writeFileSync(migratedRulePath, originalMigratedRule, 'utf8');
  fs.writeFileSync(migratedSkillPath, originalSkillContent, 'utf8');
  fs.writeFileSync(migratedPluginJsonPath, originalMigratedPlugin, 'utf8');

  const codexDir = path.join(tmpHome, '.codex');
  const codexConfigPath = path.join(codexDir, 'config.toml');
  const codexHooksPath = path.join(codexDir, 'hooks.json');
  fs.mkdirSync(codexDir, { recursive: true });
  const originalCodexToml = '[tui]\nscreen_reader_detection_done = true\n';
  const originalCodexHooks = `${JSON.stringify({
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: '/usr/local/bin/user-codex-guard.sh', timeout: 5 }] },
      ],
    },
  }, null, 2)}\n`;
  fs.writeFileSync(codexConfigPath, originalCodexToml, 'utf8');
  fs.writeFileSync(codexHooksPath, originalCodexHooks, 'utf8');

  // 1. install --apply
  const applyRes = runCli(['install', '--apply', '--home', tmpHome]);
  assert.equal(applyRes.status, 0, applyRes.stderr);

  const coreRules = fs.readFileSync(path.join(REPO_ROOT, 'core', 'rules', 'global.core.md'), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(fs.readFileSync(claudeMdPath, 'utf8'), coreRules);

  const mergedClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(mergedClaude.theme, 'dark');
  const claudeHooksStr = JSON.stringify(mergedClaude.hooks);
  assert.equal(claudeHooksStr.includes('ponytail-context.sh'), false, 'ponytail-context.sh should be removed');
  assert.equal(claudeHooksStr.includes('/home/tester/.claude/harness/update.sh'), true, 'update.sh must be preserved');
  for (const ev of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PreCompact', 'Stop', 'SessionEnd']) {
    assert.ok(Array.isArray(mergedClaude.hooks[ev]) && mergedClaude.hooks[ev].length > 0, `Missing Claude event ${ev}`);
  }

  // Re-run install --apply -> verify idempotency (no duplicate hook groups)
  const applyAgain = runCli(['install', '--apply', '--home', tmpHome]);
  assert.equal(applyAgain.status, 0, applyAgain.stderr);
  const reMergedClaude = JSON.parse(fs.readFileSync(claudeSettingsPath, 'utf8'));
  assert.equal(reMergedClaude.hooks.PreToolUse.length, 1);
  assert.equal(reMergedClaude.hooks.SessionStart.length, 2); // update.sh group + boring-harness group

  // Verify Antigravity plugin & migrated-settings retirement/preservation
  const agPluginDir = path.join(tmpHome, '.gemini', 'config', 'plugins', 'boring-harness');
  assert.equal(JSON.parse(fs.readFileSync(path.join(agPluginDir, 'plugin.json'), 'utf8')).name, 'boring-harness');
  assert.equal(fs.readFileSync(path.join(agPluginDir, 'rules', 'global.md'), 'utf8'), coreRules);
  const agHooks = JSON.parse(fs.readFileSync(path.join(agPluginDir, 'hooks.json'), 'utf8'));
  assert.equal(agHooks['boring-harness'].enabled, true);
  assert.equal(fs.existsSync(migratedRulePath), false, 'migrated-settings/rules/global.md should be retired');
  assert.equal(fs.readFileSync(migratedSkillPath, 'utf8'), originalSkillContent, 'migrated-settings/skills must be preserved');
  assert.equal(fs.readFileSync(migratedPluginJsonPath, 'utf8'), originalMigratedPlugin);

  // Verify Codex AGENTS.md, 8-event hooks.json (user hook preserved, valid matchers, SessionEnd timeout=3), and untouched config.toml
  assert.equal(fs.readFileSync(path.join(codexDir, 'AGENTS.md'), 'utf8'), coreRules);
  const codexHooks = JSON.parse(fs.readFileSync(codexHooksPath, 'utf8'));
  for (const ev of CODEX_EVENTS) {
    assert.ok(Array.isArray(codexHooks.hooks[ev]) && codexHooks.hooks[ev].length >= 1, `Missing Codex event ${ev}`);
    const managedGroup = codexHooks.hooks[ev].find(
      (g) => Array.isArray(g.hooks) && g.hooks.some((h) => String(h.command || '').includes('adapters/codex/hook-entry.js'))
    );
    assert.ok(managedGroup, `Missing managed group for Codex ${ev}`);
    if (CODEX_MATCHER_EVENTS.has(ev)) {
      assert.equal(managedGroup.matcher, '.*');
    } else {
      assert.equal('matcher' in managedGroup, false, `${ev} must not include matcher`);
    }
  }
  assert.equal(codexHooks.hooks.PreToolUse.length, 2); // user-codex-guard.sh + boring-harness
  assert.equal(codexHooks.hooks.PreToolUse[0].hooks[0].command, '/usr/local/bin/user-codex-guard.sh');
  assert.equal(codexHooks.hooks.SessionEnd[0].hooks[0].timeout, 3);
  assert.equal(fs.readFileSync(codexConfigPath, 'utf8'), originalCodexToml);

  // Verify backup & install-state.json inside tmpHome
  const statePath = path.join(tmpHome, '.local', 'share', 'boring-harness', 'install-state.json');
  assert.equal(fs.existsSync(statePath), true);

  // 2. status & doctor
  const statusRes = runCli(['status', '--home', tmpHome, '--json']);
  assert.equal(statusRes.status, 0, statusRes.stderr);
  const statusJson = JSON.parse(statusRes.stdout);
  assert.ok(statusJson.targets.every((target) => target.installed === true));

  const doctorRes = runCli(['doctor', '--home', tmpHome]);
  assert.equal(doctorRes.status, 0, `${doctorRes.stdout}\n${doctorRes.stderr}`);

  // 3. memory CLI wrapper smoke test in sandbox
  const memInit = runCli(['memory', 'init', '--home', tmpHome, '--json']);
  assert.equal(memInit.status, 0, memInit.stderr);
  const memSave = runCli([
    'memory', 'save', '--home', tmpHome,
    '--title', 'Sandbox Note',
    '--body', 'Verify CLI wrapper writes inside tmpHome',
    '--tags', 'sandbox,cli',
  ]);
  assert.equal(memSave.status, 0, memSave.stderr);
  const savedObj = JSON.parse(memSave.stdout);
  const memSearch = runCli(['memory', 'search', 'Sandbox', '--home', tmpHome]);
  assert.equal(memSearch.status, 0, memSearch.stderr);
  assert.ok(JSON.parse(memSearch.stdout).some((item) => item.id === savedObj.id));
  const memRead = runCli(['memory', 'read', savedObj.id, '--home', tmpHome]);
  assert.equal(memRead.status, 0, memRead.stderr);
  assert.equal(JSON.parse(memRead.stdout).title, 'Sandbox Note');
  const memHandoff = runCli([
    'memory', 'handoff', '--home', tmpHome,
    '--from', 'claude', '--to', 'antigravity',
    '--title', 'Continue adapter tests',
    '--body', 'All adapter unit tests verified.',
  ]);
  assert.equal(memHandoff.status, 0, memHandoff.stderr);
  const handoffObj = JSON.parse(memHandoff.stdout);
  assert.equal(handoffObj.kind, 'handoff');

  const memHandoff2 = runCli([
    'memory', 'handoff', '--home', tmpHome,
    '--from', 'codex', '--to', 'claude',
    '--title', 'Second pending handoff',
    '--body', 'Verify ack --all updates remaining pending handoffs.',
  ]);
  assert.equal(memHandoff2.status, 0, memHandoff2.stderr);
  const handoffObj2 = JSON.parse(memHandoff2.stdout);

  // memory ack <id> (--json) + missing target error + memory ack --all (human)
  const memAckOne = runCli(['memory', 'ack', handoffObj.id, '--home', tmpHome, '--json']);
  assert.equal(memAckOne.status, 0, memAckOne.stderr);
  const ackOneJson = JSON.parse(memAckOne.stdout);
  assert.equal(ackOneJson.ok, true);
  assert.equal(ackOneJson.updatedCount, 1);
  assert.deepEqual(ackOneJson.updatedIds, [handoffObj.id]);

  const memAckMissing = runCli(['memory', 'ack', 'nonexistent-handoff-id', '--home', tmpHome]);
  assert.notEqual(memAckMissing.status, 0);
  assert.match(memAckMissing.stderr, /No pending handoff/i);

  const memAckAll = runCli(['memory', 'ack', '--all', '--home', tmpHome]);
  assert.equal(memAckAll.status, 0, memAckAll.stderr);
  assert.match(memAckAll.stdout, new RegExp(handoffObj2.id));

  // Seed an instinct via core/memory so instincts/promote/prune CLI subcommands exercise real data
  const { upsertInstinct } = require('../core/memory');
  const dataEnv = { ...process.env, HARNESS_DATA_DIR: path.join(tmpHome, '.local', 'share', 'boring-harness') };
  const seeded = upsertInstinct(
    { id: 'cli-test-instinct', title: 'CLI test instinct', scope: 'project', confidence: 0.85, action: 'Check JSON' },
    { cwd: REPO_ROOT, env: dataEnv }
  );
  const memInstincts = runCli(['memory', 'instincts', '--home', tmpHome]);
  assert.equal(memInstincts.status, 0, memInstincts.stderr);
  assert.ok(JSON.parse(memInstincts.stdout).some((item) => item.id === seeded.id));

  // Single-project memory promote must be blocked by Eval-Gate with non-zero exit code
  const memPromoteBlocked = runCli(['memory', 'promote', seeded.id, '--home', tmpHome]);
  assert.notEqual(memPromoteBlocked.status, 0);
  assert.equal(JSON.parse(memPromoteBlocked.stdout).promoted, false);

  // With multi-project evidence (>= 2 projects), memory promote passes Eval-Gate cleanly
  upsertInstinct(
    { id: 'cli-test-instinct', title: 'CLI test instinct', scope: 'project', confidence: 0.85, action: 'Check JSON' },
    { cwd: tmpHome, env: dataEnv }
  );
  const memPromote = runCli(['memory', 'promote', seeded.id, '--home', tmpHome]);
  assert.equal(memPromote.status, 0, memPromote.stderr);
  assert.equal(JSON.parse(memPromote.stdout).promoted, true);
  const memPrune = runCli(['memory', 'prune', '--days', '30', '--home', tmpHome]);
  assert.equal(memPrune.status, 0, memPrune.stderr);
  assert.ok('kept' in JSON.parse(memPrune.stdout));

  const memDoc = runCli(['memory', 'doctor', '--home', tmpHome]);
  assert.equal(memDoc.status, 0, memDoc.stderr);

  // Verify doctor catches corrupted JSON when deployed
  const savedSettingsCopy = fs.readFileSync(claudeSettingsPath, 'utf8');
  fs.writeFileSync(claudeSettingsPath, '{ corrupt json', 'utf8');
  const brokenDoctor = runCli(['doctor', '--home', tmpHome]);
  assert.notEqual(brokenDoctor.status, 0);
  assert.match(brokenDoctor.stdout, /FAIL.*claude-settings-json/);
  fs.writeFileSync(claudeSettingsPath, savedSettingsCopy, 'utf8');

  // 4. rollback restores exact pre-install sandbox state
  const rollbackRes = runCli(['rollback', '--home', tmpHome]);
  assert.equal(rollbackRes.status, 0, rollbackRes.stderr);

  assert.equal(fs.readFileSync(claudeMdPath, 'utf8'), originalClaudeMd);
  assert.equal(fs.readFileSync(claudeSettingsPath, 'utf8'), originalClaudeSettings);
  assert.equal(fs.readFileSync(migratedRulePath, 'utf8'), originalMigratedRule);
  assert.equal(fs.readFileSync(migratedSkillPath, 'utf8'), originalSkillContent);
  assert.equal(fs.existsSync(agPluginDir), false, 'boring-harness plugin directory should be removed on rollback');
  assert.equal(fs.existsSync(path.join(codexDir, 'AGENTS.md')), false);
  assert.equal(fs.readFileSync(codexHooksPath, 'utf8'), originalCodexHooks);
  assert.equal(fs.readFileSync(codexConfigPath, 'utf8'), originalCodexToml);
  assert.equal(fs.existsSync(statePath), false);
});

test('harness hud reports hosts, runtime telemetry, memory, observations, and hook inventory in sandbox', (t) => {
  const tmpHome = withTempDir(t, 'harness-hud-home-');
  const dataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const env = { HOME: tmpHome, HARNESS_DATA_DIR: dataDir };

  // 1. Clean empty sandbox: missing runtime/memory files handled without error
  const emptyJsonRes = runCli(['hud', '--home', tmpHome, '--json'], { env });
  assert.equal(emptyJsonRes.status, 0, emptyJsonRes.stderr);
  const emptyHud = JSON.parse(emptyJsonRes.stdout);
  assert.equal(emptyHud.hosts.homeDir, tmpHome);
  assert.equal(emptyHud.hosts.dataDir, dataDir);
  assert.equal(emptyHud.runtime.activeSessionCount, 0);
  assert.equal(emptyHud.runtime.latestSession, null);
  assert.equal(emptyHud.memory.instinctsCount, 0);
  assert.equal(emptyHud.memory.vaultCount, 0);
  assert.equal(emptyHud.memory.observationsCount, 0);
  assert.equal(emptyHud.memory.latestSnapshot.exists, false);
  assert.deepEqual(emptyHud.inventory.guardRuleIds, ['SF01', 'SF02', 'SF03', 'SF04']);
  for (const code of ['H01', 'H08', 'H15', 'H20', 'H22']) {
    assert.ok(emptyHud.inventory.allHookIds.includes(code), `Expected hook ${code} in inventory`);
  }

  // 2. Install targets & seed runtime, vault, instincts, observations, and snapshot inside sandbox
  const installRes = runCli(['install', '--apply', '--home', tmpHome], { env });
  assert.equal(installRes.status, 0, installRes.stderr);

  const runtimeDir = path.join(dataDir, 'runtime');
  fs.mkdirSync(runtimeDir, { recursive: true });
  fs.writeFileSync(
    path.join(runtimeDir, 'sess-ended.json'),
    JSON.stringify({
      sessionId: 'sess-ended',
      toolCallCount: 3,
      lastContextTokens: 1000,
      updatedAt: '2026-11-14T01:00:00.000Z',
      endedAt: '2026-11-14T01:05:00.000Z',
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(runtimeDir, 'sess-active.json'),
    JSON.stringify({
      sessionId: 'sess-active',
      toolCallCount: 12,
      lastContextTokens: 42000,
      lastWindowTokens: 200000,
      lastSeenCompactionCount: 1,
      readFiles: ['/tmp/a.js', '/tmp/b.js'],
      gatedFiles: ['/tmp/a.js'],
      updatedAt: '2026-11-14T02:00:00.000Z',
      endedAt: null,
    }),
    'utf8'
  );

  const memory = require('../core/memory');
  const memEnv = { ...process.env, ...env };
  memory.vaultSave(
    { title: 'HUD Vault Note', body: 'Verified vault count in HUD', kind: 'note', scope: 'project' },
    { cwd: REPO_ROOT, env: memEnv }
  );
  memory.vaultHandoff(
    { fromHost: 'codex', toHost: 'claude', title: 'HUD Handoff', body: 'Pending handoff entry' },
    { cwd: REPO_ROOT, env: memEnv }
  );
  memory.upsertInstinct(
    { id: 'hud-instinct', title: 'HUD Instinct', scope: 'project', confidence: 0.8, action: 'Run tests' },
    { cwd: REPO_ROOT, env: memEnv }
  );
  for (let i = 1; i <= 6; i += 1) {
    memory.recordObservation({
      cwd: REPO_ROOT,
      sessionId: 'sess-active',
      type: i === 6 ? 'guard-block' : 'guard-warn',
      summary: `Observation ${i}`,
      detail: { ruleId: i === 6 ? 'H08' : 'H12', toolName: 'Edit' },
      env: memEnv,
    });
  }
  memory.saveSessionSnapshot({
    cwd: REPO_ROOT,
    sessionId: 'sess-active',
    trigger: 'stop',
    env: memEnv,
  });

  // 3. Query hud --json with --targets filter
  const hudJsonRes = runCli(['hud', '--home', tmpHome, '--targets', 'claude,codex', '--json'], { env });
  assert.equal(hudJsonRes.status, 0, hudJsonRes.stderr);
  const hud = JSON.parse(hudJsonRes.stdout);

  assert.equal(hud.hosts.targets.length, 2);
  assert.ok(hud.hosts.targets.every((target) => target.installed === true));
  assert.equal(hud.hosts.doctor.ok, true);
  assert.ok(hud.hosts.doctor.passed >= 10 && hud.hosts.doctor.passed === hud.hosts.doctor.total);
  assert.ok(hud.hosts.coreRulesLines > 0 && hud.hosts.coreRulesLines <= 75);

  assert.equal(hud.project.root, REPO_ROOT);
  assert.ok(hud.project.id && hud.project.name);

  assert.equal(hud.runtime.totalSessions, 2);
  assert.equal(hud.runtime.activeSessionCount, 1);
  assert.equal(hud.runtime.latestSession.sessionId, 'sess-active');
  assert.equal(hud.runtime.latestSession.lastContextTokens, 42000);
  assert.equal(hud.runtime.latestSession.lastWindowTokens, 200000);
  assert.equal(hud.runtime.latestSession.toolCallCount, 12);
  assert.equal(hud.runtime.latestSession.lastSeenCompactionCount, 1);
  assert.equal(hud.runtime.latestSession.readFilesCount, 2);
  assert.equal(hud.runtime.latestSession.gatedFilesCount, 1);
  assert.equal(hud.runtime.latestSession.updatedAt, '2026-11-14T02:00:00.000Z');

  assert.equal(hud.memory.instinctsCount, 1);
  assert.equal(hud.memory.vaultCount, 2);
  assert.equal(hud.memory.pendingHandoffsCount, 1);
  assert.equal(hud.memory.observationsCount, 6);
  assert.equal(hud.memory.recentObservations.length, 5);
  const lastObs = hud.memory.recentObservations[4];
  assert.equal(lastObs.ruleId, 'H08');
  assert.equal(lastObs.outcome, 'guard-block');
  assert.equal(lastObs.tool, 'Edit');
  assert.ok(lastObs.ts);
  assert.equal(hud.memory.latestSnapshot.exists, true);
  assert.equal(hud.memory.latestSnapshot.sessionId, 'sess-active');

  assert.equal(hud.inventory.totalHooksCount, 17);
  assert.equal(hud.inventory.activeHooksCount, 16);
  assert.equal(hud.inventory.guardRulesCount, 4);

  // 4. Query human-readable hud + minimal profile check
  const hudTextRes = runCli(['hud', '--home', tmpHome], {
    env: { ...env, HARNESS_HOOK_PROFILE: 'minimal' },
  });
  assert.equal(hudTextRes.status, 0, hudTextRes.stderr);
  assert.match(hudTextRes.stdout, /Boring Harness HUD/);
  assert.match(hudTextRes.stdout, /sess-active/);
  assert.match(hudTextRes.stdout, /tokens=42000\/200000/);
  assert.match(hudTextRes.stdout, /Recent Observations:/);
  assert.match(hudTextRes.stdout, /rule=H08 tool=Edit/);
  assert.match(hudTextRes.stdout, /profile=minimal/);
  assert.match(hudTextRes.stdout, /SF01,SF02,SF03,SF04/);
});

test('Windows portability: POSIX forward-slash command normalization, CRLF tolerance, win32 doctor, and sandbox export bundle', (t) => {
  const { toPosixCommandPath, normalizeLineEndings } = require('../adapters/shared');
  const { applyInstall, formatPlanDiff, runDoctor, resolvePaths } = require('../adapters/installer');
  const { exportWindowsBundle } = require('../scripts/export-windows-bundle');

  assert.equal(
    toPosixCommandPath('C:\\Users\\Alice\\harness\\adapters\\claude\\hook-entry.js'),
    'C:/Users/Alice/harness/adapters/claude/hook-entry.js'
  );
  assert.equal(normalizeLineEndings('a\r\nb\r\n'), 'a\nb\n');

  const tmpHome = withTempDir(t, 'harness-win-compat-');
  const paths = resolvePaths({ homeArg: tmpHome, env: {} });
  assert.equal(paths.env.HOME, tmpHome);
  assert.equal(paths.env.USERPROFILE, tmpHome);

  applyInstall({
    homeDir: paths.homeDir,
    dataDir: paths.dataDir,
    backupsRoot: paths.backupsRoot,
    targets: ['claude', 'antigravity', 'codex'],
    repoRoot: REPO_ROOT,
  });

  // CRLF version of global rules in ~/.claude/CLAUDE.md should still report 0 diff changes
  const claudeMdPath = path.join(tmpHome, '.claude', 'CLAUDE.md');
  const lfRules = fs.readFileSync(claudeMdPath, 'utf8');
  fs.writeFileSync(claudeMdPath, lfRules.replace(/\n/g, '\r\n'), 'utf8');
  const diffRes = formatPlanDiff({
    homeDir: tmpHome,
    targets: ['claude', 'antigravity', 'codex'],
    repoRoot: REPO_ROOT,
  });
  assert.equal(diffRes.changedCount, 0);

  // win32 doctor validates bin/harness.js and git-pre-commit.cmd using R_OK
  const winDoctor = runDoctor({
    homeDir: paths.homeDir,
    dataDir: paths.dataDir,
    env: paths.env,
    targets: ['claude', 'antigravity', 'codex'],
    repoRoot: REPO_ROOT,
    platform: 'win32',
  });
  assert.equal(winDoctor.ok, true, JSON.stringify(winDoctor.checks.filter((c) => !c.ok)));
  assert.ok(winDoctor.checks.some((c) => c.name === 'executable:adapters/codex/git-pre-commit.cmd' && c.ok));

  // Sandboxed exportWindowsBundle test: dereferences symlinks, filters secrets, omits runtime/sessions/retired rules
  const srcHome = withTempDir(t, 'harness-export-home-');
  const outRoot = withTempDir(t, 'harness-export-out-');
  const realSkill = path.join(srcHome, '.claude', 'harness', 'repos', 'demo', 'skills', 'demo-skill');
  fs.mkdirSync(realSkill, { recursive: true });
  fs.writeFileSync(path.join(realSkill, 'SKILL.md'), '---\nname: demo-skill\n---\nBody\n', 'utf8');

  const claudeSkillsDir = path.join(srcHome, '.claude', 'skills');
  fs.mkdirSync(claudeSkillsDir, { recursive: true });
  fs.symlinkSync(realSkill, path.join(claudeSkillsDir, 'demo-skill'));
  fs.symlinkSync(path.join(srcHome, 'does-not-exist'), path.join(claudeSkillsDir, 'broken-skill'));

  const vaultSkillsDir = path.join(srcHome, '.agents', 'skill-vault', 'skills', 'demo-skill');
  fs.mkdirSync(vaultSkillsDir, { recursive: true });
  fs.writeFileSync(path.join(srcHome, '.agents', 'skill-vault', 'INDEX.md'), '# Skill Vault Index\n', 'utf8');

  const migratedDir = path.join(srcHome, '.gemini', 'config', 'plugins', 'migrated-settings');
  fs.mkdirSync(path.join(migratedDir, 'skills', 's1'), { recursive: true });
  fs.mkdirSync(path.join(migratedDir, 'rules'), { recursive: true });
  fs.writeFileSync(path.join(migratedDir, 'plugin.json'), '{"name":"migrated-settings"}\n', 'utf8');
  fs.writeFileSync(path.join(migratedDir, 'rules', 'global.md'), '# retired\n', 'utf8');

  const dataDir = path.join(srcHome, '.local', 'share', 'boring-harness');
  fs.mkdirSync(path.join(dataDir, 'instincts'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'runtime'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'instincts', 'i1.json'), '{"id":"i1"}\n', 'utf8');
  fs.writeFileSync(path.join(dataDir, 'runtime', 'mac-sess.json'), '{"sessionId":"mac"}\n', 'utf8');

  fs.writeFileSync(
    path.join(srcHome, '.claude', 'settings.json'),
    JSON.stringify({ theme: 'dark', env: { ANTHROPIC_API_KEY: 'sk-ant-secret' }, hooks: {} }),
    'utf8'
  );
  fs.mkdirSync(path.join(srcHome, '.codex'), { recursive: true });
  fs.writeFileSync(
    path.join(srcHome, '.codex', 'config.toml'),
    '[tui]\nscreen_reader_detection_done = true\nopenai_api_key = "sk-secret"\n',
    'utf8'
  );

  const bundleDir = path.join(outRoot, 'bundle');
  const exportRes = exportWindowsBundle({
    repoRoot: REPO_ROOT,
    homeDir: srcHome,
    outDir: bundleDir,
    zip: false,
  });
  assert.equal(exportRes.ok, true);
  assert.ok(exportRes.warnings.some((w) => w.includes('broken-skill')));
  assert.equal(fs.lstatSync(path.join(bundleDir, 'skills', 'claude', 'demo-skill')).isSymbolicLink(), false);
  assert.ok(fs.existsSync(path.join(bundleDir, 'skills', 'claude', 'demo-skill', 'SKILL.md')));
  assert.equal(fs.existsSync(path.join(bundleDir, 'plugins', 'migrated-settings', 'rules', 'global.md')), false);
  assert.equal(fs.existsSync(path.join(bundleDir, 'memory', 'instincts', 'i1.json')), true);
  assert.equal(fs.existsSync(path.join(bundleDir, 'memory', 'runtime')), false);

  const exportedPrefs = JSON.parse(fs.readFileSync(path.join(bundleDir, 'preferences', 'claude-prefs.json'), 'utf8'));
  assert.equal(exportedPrefs.theme, 'dark');
  assert.equal(exportedPrefs.env, undefined);
  assert.equal(exportedPrefs.hooks, undefined);

  const exportedToml = fs.readFileSync(path.join(bundleDir, 'preferences', 'codex-config.toml'), 'utf8');
  assert.match(exportedToml, /screen_reader_detection_done = true/);
  assert.doesNotMatch(exportedToml, /sk-secret/);

  const psBuf = fs.readFileSync(path.join(bundleDir, 'install-windows.ps1'));
  assert.equal(psBuf[0], 0xef);
  assert.equal(psBuf[1], 0xbb);
  assert.equal(psBuf[2], 0xbf);
  assert.ok(fs.existsSync(path.join(bundleDir, 'install-windows.cmd')));
});

test('Cross-host skill deduplication: detects/removes identical Codex/Cursor/OpenCode duplicates, updates curator config, preserves diverged & .system', (t) => {
  const { runDoctor } = require('../adapters/installer');
  const { exportWindowsBundle } = require('../scripts/export-windows-bundle');
  const tmpHome = withTempDir(t, 'harness-dedupe-');

  const writeSkill = (relRoot, name, body) => {
    const dir = path.join(tmpHome, ...relRoot, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\n---\n${body}\n`, 'utf8');
  };

  // Shared root skills
  writeSkill(['.agents', 'skills'], 'tdd', 'shared-tdd');
  writeSkill(['.agents', 'skills'], 'custom', 'shared-custom');

  // Dual-scanning host copies (identical tdd in codex + cursor + opencode; diverged custom in codex; codex .system & unique)
  writeSkill(['.codex', 'skills'], 'tdd', 'shared-tdd');
  writeSkill(['.cursor', 'skills'], 'tdd', 'shared-tdd');
  writeSkill(['.opencode', 'skills'], 'tdd', 'shared-tdd');
  writeSkill(['.codex', 'skills'], 'custom', 'MODIFIED-custom');
  writeSkill(['.codex', 'skills'], 'codex-only', 'unique-codex');
  writeSkill(['.codex', 'skills', '.system'], 'imagegen', 'system-skill');
  writeSkill(['.claude', 'skills'], 'tdd', 'shared-tdd');

  const curatorCfgPath = path.join(tmpHome, '.config', 'skill-curator', 'config.json');
  fs.mkdirSync(path.dirname(curatorCfgPath), { recursive: true });
  fs.writeFileSync(
    curatorCfgPath,
    JSON.stringify({
      vault_path: path.join(tmpHome, '.agents', 'skill-vault'),
      global_core_dirs: [
        path.join(tmpHome, '.agents', 'skills'),
        path.join(tmpHome, '.claude', 'skills'),
        path.join(tmpHome, '.codex', 'skills'),
        path.join(tmpHome, '.cursor', 'skills'),
      ],
      global_cap: 10,
    }),
    'utf8'
  );

  // Doctor catches duplicates upfront
  const docBefore = runDoctor({
    homeDir: tmpHome,
    dataDir: path.join(tmpHome, '.local', 'share', 'boring-harness'),
    env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
    targets: [],
    repoRoot: REPO_ROOT,
  });
  const dupCheckBefore = docBefore.checks.find((c) => c.name === 'cross-host-skill-duplicates');
  assert.equal(dupCheckBefore.ok, false);

  // Dry-run leaves disk untouched
  const dryRes = runCli(['skills', 'dedupe', '--home', tmpHome, '--json']);
  assert.equal(dryRes.status, 0, dryRes.stderr);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.equal(dryJson.mode, 'dry-run');
  assert.equal(dryJson.identicalDuplicates.length, 3);
  assert.equal(dryJson.divergedDuplicates.length, 1);
  assert.equal(dryJson.redundantCuratorDirs.length, 2);
  assert.equal(fs.existsSync(path.join(tmpHome, '.codex', 'skills', 'tdd')), true);

  // Apply removes identical mirrors + updates curator config, keeps diverged & unique & .system & ~/.claude/skills
  const applyRes = runCli(['skills', 'dedupe', '--home', tmpHome, '--apply', '--json']);
  assert.equal(applyRes.status, 0, applyRes.stderr);
  const applyJson = JSON.parse(applyRes.stdout);
  assert.equal(applyJson.removed.length, 3);
  assert.equal(applyJson.skippedDiverged.length, 1);
  assert.equal(applyJson.updatedCuratorConfig, true);
  assert.equal(fs.existsSync(path.join(tmpHome, '.codex', 'skills', 'tdd')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.cursor', 'skills', 'tdd')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.opencode', 'skills', 'tdd')), false);
  assert.equal(fs.existsSync(path.join(tmpHome, '.codex', 'skills', 'custom')), true);
  assert.equal(fs.existsSync(path.join(tmpHome, '.codex', 'skills', 'codex-only')), true);
  assert.equal(fs.existsSync(path.join(tmpHome, '.codex', 'skills', '.system', 'imagegen')), true);
  assert.equal(fs.existsSync(path.join(tmpHome, '.claude', 'skills', 'tdd')), true);

  const nextCurator = JSON.parse(fs.readFileSync(curatorCfgPath, 'utf8'));
  assert.deepEqual(nextCurator.global_core_dirs, [
    path.join(tmpHome, '.agents', 'skills'),
    path.join(tmpHome, '.claude', 'skills'),
  ]);

  // Windows bundle skips codex skills already exported to agents/
  const outRoot = withTempDir(t, 'harness-dedupe-win-');
  const winRes = exportWindowsBundle({
    repoRoot: REPO_ROOT,
    homeDir: tmpHome,
    outDir: path.join(outRoot, 'bundle'),
    zip: false,
  });
  assert.equal(winRes.ok, true);
  assert.equal(fs.existsSync(path.join(outRoot, 'bundle', 'skills', 'agents', 'tdd')), true);
  assert.equal(fs.existsSync(path.join(outRoot, 'bundle', 'skills', 'codex', 'custom')), false);
  assert.equal(fs.existsSync(path.join(outRoot, 'bundle', 'skills', 'codex', 'codex-only')), true);

  // Force removes remaining diverged duplicate and turns doctor PASS
  const forceRes = runCli(['skills', 'dedupe', '--home', tmpHome, '--apply', '--force', '--json']);
  assert.equal(forceRes.status, 0, forceRes.stderr);
  assert.equal(JSON.parse(forceRes.stdout).ok, true);

  const docAfter = runDoctor({
    homeDir: tmpHome,
    dataDir: path.join(tmpHome, '.local', 'share', 'boring-harness'),
    env: { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome },
    targets: [],
    repoRoot: REPO_ROOT,
  });
  assert.equal(docAfter.checks.find((c) => c.name === 'cross-host-skill-duplicates').ok, true);
});

test('Pi Agent lightweight adapter & --rules zh-CN: extension events, install, doctor, and rollback in sandbox', async (t) => {
  const { createPiExtension, handlePiPayload } = require('../adapters/pi/hook-entry');
  const tmpHome = withTempDir(t, 'harness-pi-home-');
  const tmpProj = withTempDir(t, 'harness-pi-proj-');
  const dataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: dataDir, HARNESS_NOTIFY: 'off' };

  // 1. In-process Pi extension intercepts tool_call (H08 destructive bash & unread edit) and allows after read
  const targetFile = path.join(tmpProj, 'app.js');
  fs.writeFileSync(targetFile, 'const a = 1;\n', 'utf8');

  const handlers = new Map();
  const mockPi = { on(eventName, fn) { handlers.set(eventName, fn); } };
  createPiExtension({ env })(mockPi);
  assert.ok(handlers.has('tool_call') && handlers.has('tool_result') && handlers.has('before_agent_start') && handlers.has('agent_end'));

  const blockedBash = await handlers.get('tool_call')(
    { toolName: 'bash', input: { command: 'rm -rf .git' }, sessionId: 'pi-s1' },
    { cwd: tmpProj }
  );
  assert.equal(blockedBash.block, true);
  assert.match(blockedBash.reason, /H08|destructive|rm/i);

  const blockedEdit = await handlers.get('tool_call')(
    { toolName: 'edit', input: { path: targetFile, oldText: '1', newText: '2' }, sessionId: 'pi-s1' },
    { cwd: tmpProj }
  );
  assert.equal(blockedEdit.block, true);

  await handlers.get('tool_result')(
    { toolName: 'read', input: { path: targetFile }, sessionId: 'pi-s1' },
    { cwd: tmpProj }
  );
  const allowedEdit = await handlers.get('tool_call')(
    { toolName: 'edit', input: { path: targetFile, oldText: '1', newText: '2' }, sessionId: 'pi-s1' },
    { cwd: tmpProj }
  );
  assert.equal(Boolean(allowedEdit.block), false);

  // Subprocess/direct payload check
  const directRes = await handlePiPayload('tool_call', { toolName: 'bash', input: { command: 'git commit --no-verify -m x' }, sessionId: 'pi-s2', cwd: tmpProj }, { env });
  assert.equal(directRes.piResult.block, true);

  // 2. CLI install --targets pi --rules zh-CN -> doctor -> rollback
  const installRes = runCli(['install', '--apply', '--home', tmpHome, '--targets', 'pi', '--rules', 'zh-CN']);
  assert.equal(installRes.status, 0, installRes.stderr);

  const piAgentsMd = path.join(tmpHome, '.pi', 'agent', 'AGENTS.md');
  const piExtPath = path.join(tmpHome, '.pi', 'agent', 'extensions', 'boring-harness.js');
  assert.equal(fs.existsSync(piAgentsMd), true);
  assert.equal(fs.existsSync(piExtPath), true);
  assert.match(fs.readFileSync(piAgentsMd, 'utf8'), /全局行为与工程铁律/);

  const docRes = runCli(['doctor', '--home', tmpHome, '--targets', 'pi']);
  assert.equal(docRes.status, 0, `${docRes.stdout}\n${docRes.stderr}`);
  assert.match(docRes.stdout, /\[PASS\] pi-deployment/);

  const rbRes = runCli(['rollback', '--home', tmpHome]);
  assert.equal(rbRes.status, 0, rbRes.stderr);
  assert.equal(fs.existsSync(piAgentsMd), false);
  assert.equal(fs.existsSync(piExtPath), false);
});
