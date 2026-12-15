'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'bin', 'harness.js');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function snapshotTree(rootDir) {
  const entries = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    const names = fs.readdirSync(dir).sort();
    for (const name of names) {
      const full = path.join(dir, name);
      const st = fs.lstatSync(full);
      const rel = path.relative(rootDir, full);
      if (st.isDirectory()) {
        entries.push({ rel, type: 'dir', mtimeMs: st.mtimeMs });
        walk(full);
      } else {
        const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        entries.push({ rel, type: 'file', size: st.size, mtimeMs: st.mtimeMs, hash });
      }
    }
  }
  walk(rootDir);
  return entries;
}

function createFakeCodexDir(baseDir, options = {}) {
  const memDir = path.join(baseDir, '.codex', 'memories_v2');
  fs.mkdirSync(path.join(memDir, 'rollout_summaries'), { recursive: true });
  fs.mkdirSync(path.join(memDir, 'extensions', 'ad_hoc'), { recursive: true });
  fs.mkdirSync(path.join(memDir, '.git'), { recursive: true });
  fs.mkdirSync(path.join(memDir, '.codex-baseline'), { recursive: true });

  // Internal Codex DB & lock files that must NEVER be read/written/locked
  fs.writeFileSync(path.join(baseDir, '.codex', 'memories_v2_1.sqlite'), 'SQLite format 3\0fake', 'utf8');
  fs.writeFileSync(path.join(baseDir, '.codex', 'memories_v2.lock'), '', 'utf8');
  fs.writeFileSync(path.join(memDir, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(memDir, '.codex-baseline', 'baseline.md'), '# Baseline\n- internal only\n', 'utf8');

  if (options.summary !== false) {
    const summaryContent = options.summary || [
      '## User Profile',
      '- Senior backend engineer working primarily in TypeScript and Node.js.',
      '',
      '## User preferences',
      '- Prefer concise Chinese replies and pnpm over npm.',
      '- Always run unit tests before committing.',
      '',
      '## General Tips',
      '- Use atomic temp-file writes to avoid partial JSON corruption.',
      '',
      "## What's in Memory",
      '- Checkout service migration notes in rollout_summaries/2026-12-01-checkout.md',
    ].join('\n');
    fs.writeFileSync(path.join(memDir, 'memory_summary.md'), summaryContent, 'utf8');
  }

  if (options.rollout !== false) {
    const rolloutContent = options.rollout || [
      '# Checkout Service Migration',
      '- In repo checkout-api, src/payments/stripe.ts uses idempotency keys on retries.',
      '- Run `npm run test:integration` after editing src/payments/stripe.ts.',
    ].join('\n');
    fs.writeFileSync(path.join(memDir, 'rollout_summaries', '2026-12-01-checkout.md'), rolloutContent, 'utf8');
  }

  if (options.extensionNote) {
    fs.writeFileSync(path.join(memDir, 'extensions', 'ad_hoc', 'user-notes.md'), options.extensionNote, 'utf8');
  }
  // Standard Codex ad_hoc instructions boilerplate should be skipped or not duplicated as user memory
  fs.writeFileSync(
    path.join(memDir, 'extensions', 'ad_hoc', 'instructions.md'),
    '# Ad-hoc notes\n\n## Instructions\nStore ad-hoc notes here.\n\n## Warning\nInternal Codex instructions.\n',
    'utf8'
  );

  return memDir;
}

test('Codex import: parses default & explicit memories_v2 read-only with zero source writes and graceful empty/missing fallback', () => {
  const { importCodexMemory } = require(path.join(REPO_ROOT, 'core', 'memory', 'codex-import'));
  const tmpHome = makeTempDir('harness-codex-home-');
  const tmpProject = makeTempDir('harness-codex-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: tmpDataDir };

  try {
    // 1. Missing directory degrades gracefully with zero added
    const missingRes = importCodexMemory({ cwd: tmpProject, env });
    assert.equal(missingRes.ok, true);
    assert.equal(missingRes.added, 0);
    assert.equal(missingRes.skipped, 0);
    assert.equal(missingRes.redacted, 0);
    assert.equal(missingRes.missingSource, true);

    // 2. Empty directory degrades gracefully
    const emptyDir = path.join(tmpHome, 'empty-codex');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyRes = importCodexMemory({ sourceDir: emptyDir, cwd: tmpProject, env });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.added, 0);
    assert.equal(emptyRes.skipped, 0);

    // 3. Populated default ~/.codex/memories_v2/ directory
    const codexRoot = path.join(tmpHome, '.codex');
    createFakeCodexDir(tmpHome, {
      extensionNote: '# Debugging Tip\n- Always prefer structured logs with correlation IDs across projects.\n',
    });
    const beforeSnapshot = snapshotTree(codexRoot);

    const res = importCodexMemory({ cwd: tmpProject, env });
    assert.equal(res.ok, true);
    assert.ok(res.added >= 4, `expected at least 4 imported entries, got ${res.added}`);
    assert.equal(res.skipped, 0);
    assert.equal(res.redacted, 0);
    assert.ok(res.filesScanned >= 2);
    assert.ok(res.snapshotId, 'should create a pre-write rolling snapshot');

    // Source directory MUST have ZERO changes (files, contents, mtimes)
    const afterSnapshot = snapshotTree(codexRoot);
    assert.deepEqual(afterSnapshot, beforeSnapshot);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Codex import: redacts single-line and multi-line PEM secrets, adds readonly boundary, classifies scope, and protects Pinned Memory', () => {
  const { importCodexMemory } = require(path.join(REPO_ROOT, 'core', 'memory', 'codex-import'));
  const {
    writeVaultEntryAtomic,
    READONLY_BOUNDARY_BEGIN,
    READONLY_BOUNDARY_END,
  } = require(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge'));

  const tmpHome = makeTempDir('harness-codex-sec-home-');
  const tmpProject = makeTempDir('harness-codex-sec-proj-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: tmpDataDir };

  try {
    // Seed an existing Pinned Memory entry that collides with an imported title
    const pinnedTitle = 'User preferences: Prefer concise Chinese replies and pnpm over npm.';
    const pinnedEntry = writeVaultEntryAtomic(
      {
        id: 'pinned-user-pref',
        title: pinnedTitle,
        body: 'HAND-EDITED PINNED PREFERENCE: always use bun in personal projects.',
        scope: 'user',
        pinned: true,
        tags: ['pinned'],
        sourceHost: 'claude',
      },
      { cwd: tmpProject, env }
    );
    const pinnedBeforeRaw = fs.readFileSync(pinnedEntry.filePath, 'utf8');

    const fakeOpenAiKey = ['sk', 'proj', 'TestSyntheticKey1234567890ABCDEF'].join('-');
    const fakePemBody = 'MIIEpAIBAAKCAQEASyntheticPrivateKeyLineOne1234567890';
    const fakePem = [
      ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' '),
      fakePemBody,
      'SyntheticPrivateKeyLineTwoABCDEF0123456789==',
      ['-----END', 'RSA PRIVATE KEY-----'].join(' '),
    ].join('\n');

    createFakeCodexDir(tmpHome, {
      summary: [
        '## User preferences',
        '- Prefer concise Chinese replies and pnpm over npm.',
        `- Never commit API token ${fakeOpenAiKey} in shell history.`,
        '',
        '## General Tips',
        '- Prefer small vertical slices when doing TDD.',
      ].join('\n'),
      rollout: [
        '# Deploy Key Incident',
        'In repo checkout-api, src/deploy/ssh.js accidentally logged a key:',
        fakePem,
      ].join('\n'),
    });

    const res = importCodexMemory({ cwd: tmpProject, env });
    assert.equal(res.ok, true);
    assert.equal(res.pinnedPreserved, 1);
    assert.equal(res.redacted, 2, 'should count both single-line API key item and multi-line PEM item');

    // Pinned Memory must remain byte-for-byte unchanged
    assert.equal(fs.readFileSync(pinnedEntry.filePath, 'utf8'), pinnedBeforeRaw);

    // Scope classification: preferences/tips -> user, rollout -> project
    const userItems = res.items.filter((i) => i.scope === 'user');
    const projectItems = res.items.filter((i) => i.scope === 'project');
    assert.ok(userItems.length >= 2, 'developer preferences/tips should classify to user scope');
    assert.ok(projectItems.length >= 1, 'repo rollout summary should classify to project scope');

    // Verify ZERO raw secret bytes anywhere on disk + readonly boundary present on all imported files
    for (const item of res.items) {
      const content = fs.readFileSync(item.filePath, 'utf8');
      assert.equal(content.includes(fakeOpenAiKey), false, 'raw OpenAI key must never appear on disk');
      assert.equal(content.includes(fakePemBody), false, 'raw multi-line PEM body must never appear on disk');
      assert.ok(content.includes(READONLY_BOUNDARY_BEGIN), 'imported entry must carry read-only boundary begin');
      assert.ok(content.includes(READONLY_BOUNDARY_END), 'imported entry must carry read-only boundary end');
      assert.ok(content.includes('readOnlyRef: true'), 'frontmatter must mark readOnlyRef: true');
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
  }
});

test('Codex import: idempotent deduplication and pre-write snapshot rollback without touching unrelated projects', () => {
  const { importCodexMemory } = require(path.join(REPO_ROOT, 'core', 'memory', 'codex-import'));
  const {
    rollbackPreWriteSnapshot,
    writeVaultEntryAtomic,
  } = require(path.join(REPO_ROOT, 'core', 'memory', 'phase2-bridge'));

  const tmpHome = makeTempDir('harness-codex-idem-home-');
  const projectA = makeTempDir('harness-codex-projA-');
  const projectB = makeTempDir('harness-codex-projB-');
  const tmpDataDir = path.join(tmpHome, '.local', 'share', 'boring-harness');
  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome, HARNESS_DATA_DIR: tmpDataDir };

  try {
    // Seed existing note in Project A and unrelated Project B
    const existingA = writeVaultEntryAtomic(
      { id: 'orig-proj-a', title: 'Existing Project A Note', body: 'Keep me on rollback.', scope: 'project' },
      { cwd: projectA, env }
    );
    const existingB = writeVaultEntryAtomic(
      { id: 'orig-proj-b', title: 'Unrelated Project B Note', body: 'Must never be touched.', scope: 'project' },
      { cwd: projectB, env }
    );
    const beforeB = fs.readFileSync(existingB.filePath, 'utf8');

    createFakeCodexDir(tmpHome);

    // First import adds entries
    const first = importCodexMemory({ cwd: projectA, env });
    assert.equal(first.ok, true);
    assert.ok(first.added >= 4);
    assert.equal(first.skipped, 0);
    assert.ok(first.snapshotId);

    // Second import is idempotent
    const second = importCodexMemory({ cwd: projectA, env });
    assert.equal(second.ok, true);
    assert.equal(second.added, 0);
    assert.equal(second.skipped, first.added);
    assert.equal(second.snapshotId, null, 'no snapshot needed when nothing was written');

    // Rollback to pre-import snapshot removes imported entries and preserves pre-existing A and unrelated B
    const rb = rollbackPreWriteSnapshot(first.snapshotId, { cwd: projectA, env });
    assert.equal(rb.ok, true);
    assert.ok(rb.removedFiles >= first.added);
    assert.equal(fs.existsSync(existingA.filePath), true);
    for (const item of first.items) {
      assert.equal(fs.existsSync(item.filePath), false, `imported file ${item.filePath} should be removed by rollback`);
    }
    assert.equal(fs.readFileSync(existingB.filePath, 'utf8'), beforeB);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(projectA, { recursive: true, force: true });
    fs.rmSync(projectB, { recursive: true, force: true });
  }
});

test('CLI: harness memory import --from codex (text & JSON) and harness memory rollback in isolated sandbox', () => {
  const tmpHome = makeTempDir('harness-codex-cli-home-');
  const tmpProject = makeTempDir('harness-codex-cli-proj-');
  const customCodexParent = makeTempDir('harness-codex-custom-');
  const customSource = createFakeCodexDir(customCodexParent, {
    summary: [
      '## User preferences',
      '- Use 2-space indentation and strict TypeScript.',
      `- Redact token ${['ghp', '1234567890abcdef1234567890abcdef1234'].join('_')} before saving.`,
    ].join('\n'),
    rollout: false,
  });

  const beforeCustom = snapshotTree(customSource);
  const env = { ...process.env, HOME: tmpHome, USERPROFILE: tmpHome };

  try {
    // 1. JSON mode with explicit --source
    const jsonOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'memory', 'import', '--from', 'codex', '--source', customSource, '--home', tmpHome, '--json'],
      { cwd: tmpProject, env, encoding: 'utf8' }
    );
    const firstJson = JSON.parse(jsonOut);
    assert.equal(firstJson.ok, true);
    assert.equal(firstJson.added, 2);
    assert.equal(firstJson.skipped, 0);
    assert.equal(firstJson.redacted, 1);
    assert.ok(firstJson.snapshotId);

    // 2. Second run in human text mode reports added=0, skipped=2
    const textOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'memory', 'import', '--from', 'codex', '--source', customSource, '--home', tmpHome],
      { cwd: tmpProject, env, encoding: 'utf8' }
    );
    assert.match(textOut, /added=0/);
    assert.match(textOut, /skipped=2/);
    assert.match(textOut, /redacted=1/);

    // Source dir untouched
    assert.deepEqual(snapshotTree(customSource), beforeCustom);

    // 3. CLI rollback restores pre-import state
    const rbOut = execFileSync(
      process.execPath,
      [CLI_PATH, 'memory', 'rollback', firstJson.snapshotId, '--home', tmpHome, '--json'],
      { cwd: tmpProject, env, encoding: 'utf8' }
    );
    const rbJson = JSON.parse(rbOut);
    assert.equal(rbJson.ok, true);
    assert.equal(rbJson.snapshotId, firstJson.snapshotId);
    assert.equal(rbJson.removedFiles, 2);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    fs.rmSync(tmpProject, { recursive: true, force: true });
    fs.rmSync(customCodexParent, { recursive: true, force: true });
  }
});
