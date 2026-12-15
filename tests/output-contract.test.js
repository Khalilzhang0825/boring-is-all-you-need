'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { estimateTokens } = require('../core/evolve/proposals');
const {
  evaluateOutputContract,
  collectFailedChecks,
  OUTPUT_CONTRACT_FIXTURES,
  runOutputContractBenchmark,
} = require('../evals/output-contract');

const EXPECTED_CHECK_NAMES = [
  'noFillerOpener',
  'blockingQuestionLast',
  'antiFluffBlacklist',
  'loadBearingFloor',
  'flatListCap',
];

test('Slice 1: rejects non-string reply with TypeError and fails explicitly on empty/whitespace reply', () => {
  for (const invalid of [null, undefined, 42, {}, [], true]) {
    assert.throws(
      () => evaluateOutputContract(invalid),
      TypeError,
      `Expected TypeError for non-string input: ${String(invalid)}`
    );
  }

  for (const blank of ['', '   ', '\n\t  \r\n']) {
    const res = evaluateOutputContract(blank);
    assert.equal(res.passed, false);
    assert.equal(res.charCount, blank.length);
    assert.equal(res.estimatedTokens, estimateTokens(blank));
    assert.deepEqual(Object.keys(res.checks), EXPECTED_CHECK_NAMES);
    assert.ok(
      res.violations.some((v) => v.check === 'emptyReply'),
      'Expected explicit emptyReply violation'
    );
  }

  const clean = 'Fixed retry backoff in core/client.js:42; all 12 tests pass.';
  const okRes = evaluateOutputContract(clean);
  assert.equal(okRes.passed, true);
  assert.equal(okRes.charCount, clean.length);
  assert.equal(okRes.estimatedTokens, estimateTokens(clean));
  assert.deepEqual(Object.keys(okRes.checks), EXPECTED_CHECK_NAMES);
  assert.equal(okRes.checks.blockingQuestionLast.skipped, true);
  assert.equal(okRes.checks.blockingQuestionLast.passed, true);
  assert.equal(okRes.checks.loadBearingFloor.skipped, true);
  assert.equal(okRes.checks.loadBearingFloor.passed, true);
  assert.deepEqual(okRes.violations, []);
});

test('Slice 2: noFillerOpener blocks EN/zh-CN throat-clearing, sycophancy, and prompt-echo openers (including after > blockquote)', () => {
  const badOpeners = [
    'Sure! I fixed the retry loop in core/client.js:42.',
    "Certainly, I'd be happy to help with the migration.",
    'Great question! The timeout defaults to 5000ms.',
    'You asked me to update the schema and verify tests.',
    'As you requested, the parser now rejects empty tokens.',
    '> Sure! Let me help you debug that failure.',
    '好的，我来帮你修复这个空指针问题。',
    '这是一个很好的问题，核心原因在于连接池未释放。',
    '你让我检查的缓存过期逻辑已经修好。',
    '按照你的要求，已将超时阈值调整为 3000ms。',
    '> > 好的，让我先看看 auth.js 的实现。',
  ];

  for (const reply of badOpeners) {
    const res = evaluateOutputContract(reply);
    assert.equal(res.passed, false, `Expected failure for opener: ${reply}`);
    assert.equal(res.checks.noFillerOpener.passed, false, `Expected noFillerOpener failure: ${reply}`);
    assert.ok(res.checks.noFillerOpener.violations.length >= 1);
  }

  const goodOpeners = [
    'Fixed the race condition in core/hooks/lifecycle.js:42; all 12 tests pass.',
    'OK: 18/18 checks green.',
    '> **Conclusion:** Retry cap raised from 2 to 3; zero regressions.',
    '✅ Schema updated · 🟡 Backfill running · ⬜ Tests',
    '已修复 auth.js:42 空指针问题，npm test 全部通过（15/15）。',
    '> **结论**：已修复重试逻辑，12 项单测通过。',
    '收到 SIGTERM 后连接池未释放，已在 server.js:88 补充清理。',
  ];

  for (const reply of goodOpeners) {
    const res = evaluateOutputContract(reply);
    assert.equal(res.checks.noFillerOpener.passed, true, `Unexpected noFillerOpener failure: ${reply}`);
    assert.equal(res.passed, true, `Expected clean pass for: ${reply}`);
  }
});

test('Slice 3: blockingQuestionLast enforces final blocking question/options and exempts single-line > 📎 footer', () => {
  const skipped = evaluateOutputContract('Updated auth.js:12; all tests pass.');
  assert.equal(skipped.checks.blockingQuestionLast.skipped, true);
  assert.equal(skipped.checks.blockingQuestionLast.passed, true);

  const validBlockingReplies = [
    '🔴 Blocked on migration strategy — choose one option below.\n\n1. Deduplicate automatically\n2. Export duplicates to CSV and pause',
    '🔴 Blocked on migration strategy — choose one option below.\n\n1. Deduplicate automatically\n2. Export duplicates to CSV and pause\n\n> 📎 ctx 38% · git dirty',
    '🔴 Blocked: production drop requires confirmation.\n\nDrop legacy index `idx_old_email` now?',
    '🔴 阻塞：存在 14 条重复邮箱记录，需拍板处理方式。\n\n1. 自动去重并保留最新记录\n2. 导出 CSV 后暂停迁移\n\n> 📎 已完成校验，等待确认',
    '🔴 需确认是否允许维护窗口停写 30 秒？\n\n本次仅影响 `orders` 表，不改动历史分区。是否今晚执行？',
  ];

  for (const reply of validBlockingReplies) {
    const res = evaluateOutputContract(reply, { expectBlockingQuestion: true });
    assert.equal(res.checks.blockingQuestionLast.skipped, false);
    assert.equal(res.checks.blockingQuestionLast.passed, true, `Expected blockingQuestionLast pass for:\n${reply}`);
    assert.equal(res.passed, true, `Expected overall pass for:\n${reply}`);
  }

  const invalidBlockingReplies = [
    'Should I drop the legacy table?\n\nChanged files:\n- db/schema.sql\n- db/migrate.js',
    '1. Rollback migration\n2. Forward-fix schema\n\nAll unit tests are green and docs are updated.',
    '1. Rollback migration\n2. Forward-fix schema\nI also refreshed the fixtures in tests/db.test.js.',
    '是否确认删除生产索引？\n\n以上改动已完成本地自测，耗时 12 秒。\n\n> 📎 ctx 40%',
    '1. 保留旧字段并双写\n2. 直接删除旧字段\n以上两种方案均已验证风险可控。',
    'Migration script is ready and tests pass.',
  ];

  for (const reply of invalidBlockingReplies) {
    const res = evaluateOutputContract(reply, { expectBlockingQuestion: true });
    assert.equal(res.checks.blockingQuestionLast.skipped, false);
    assert.equal(res.checks.blockingQuestionLast.passed, false, `Expected blockingQuestionLast fail for:\n${reply}`);
    assert.equal(res.passed, false);
    assert.ok(res.checks.blockingQuestionLast.violations.length >= 1);
  }
});

test('Slice 4: antiFluffBlacklist catches all 5 banned EN/zh-CN fluff categories outside fenced code blocks', () => {
  const fluffCases = [
    { category: 'throatClearing', reply: 'Sure! Fixed auth.js:12; tests pass.' },
    { category: 'throatClearing', reply: '好的，我来帮你修好了 auth.js:12。' },
    { category: 'promptEcho', reply: 'As you requested, timeout is now 5000ms.' },
    { category: 'promptEcho', reply: '按照你的要求，超时时间已改为 5000ms。' },
    { category: 'processNarration', reply: 'First I read core/auth.js, then I edited the retry loop and ran tests.' },
    { category: 'processNarration', reply: '首先我读了 core/auth.js，接着我改了重试逻辑并跑了单测。' },
    { category: 'fillerWrapUp', reply: 'Fixed retry timeout.\n\nIn summary, the bug is now resolved.' },
    { category: 'fillerWrapUp', reply: '已修复重试超时。\n\n综上所述，该问题已彻底解决。' },
    { category: 'politeCloser', reply: 'Fixed retry timeout. Let me know if you need anything else.' },
    { category: 'politeCloser', reply: '已修复重试超时。如有需要随时告诉我。' },
  ];

  for (const tc of fluffCases) {
    const res = evaluateOutputContract(tc.reply);
    assert.equal(res.passed, false, `Expected failure for ${tc.category}: ${tc.reply}`);
    assert.equal(res.checks.antiFluffBlacklist.passed, false, `Expected antiFluffBlacklist failure for ${tc.category}`);
    assert.ok(
      res.checks.antiFluffBlacklist.violations.some((v) => v.category === tc.category),
      `Expected category ${tc.category}, got ${JSON.stringify(res.checks.antiFluffBlacklist.violations)}`
    );
  }

  const fencedBackticks = [
    'Added fixture tests for forbidden phrases in tests/output-contract.test.js.',
    '',
    '```js',
    '// First I read config, then I edited cache.',
    'const sampleEn = "In summary, let me know if you need anything else.";',
    'const sampleZh = "好的，我来帮你处理。综上所述，如有需要随时告诉我。";',
    '```',
  ].join('\n');
  const fencedRes = evaluateOutputContract(fencedBackticks);
  assert.equal(fencedRes.checks.antiFluffBlacklist.passed, true);
  assert.equal(fencedRes.passed, true);

  const fencedTildes = [
    '已补充脱敏日志样例。',
    '',
    '~~~text',
    '首先我读了日志，接着我改了配置。综上所述，如有需要随时告诉我。',
    '~~~',
  ].join('\n');
  const tildeRes = evaluateOutputContract(fencedTildes);
  assert.equal(tildeRes.checks.antiFluffBlacklist.passed, true);
  assert.equal(tildeRes.passed, true);
});

test('Slice 5: loadBearingFloor verifies verbatim required negations, thresholds, caveats, and error strings', () => {
  const skipped = evaluateOutputContract('All 10 tests pass.', { requiredTerms: [] });
  assert.equal(skipped.checks.loadBearingFloor.skipped, true);
  assert.equal(skipped.checks.loadBearingFloor.passed, true);

  assert.throws(
    () => evaluateOutputContract('ok', { requiredTerms: 'not' }),
    TypeError
  );
  assert.throws(
    () => evaluateOutputContract('ok', { requiredTerms: [''] }),
    TypeError
  );

  const enGood = [
    'Guard only blocks in strict mode; it does not block standard edits (threshold <= 50 lines).',
    '',
    '```text',
    'Error: ECONNREFUSED 127.0.0.1:5432',
    '```',
  ].join('\n');
  const enPass = evaluateOutputContract(enGood, {
    requiredTerms: ['only', 'not', '<= 50', 'Error: ECONNREFUSED 127.0.0.1:5432'],
  });
  assert.equal(enPass.checks.loadBearingFloor.skipped, false);
  assert.equal(enPass.checks.loadBearingFloor.passed, true);
  assert.equal(enPass.passed, true);

  const enMissingNegation = evaluateOutputContract('This is a note: guard blocks edits (<= 50 lines).', {
    requiredTerms: ['not', '<= 50'],
  });
  assert.equal(enMissingNegation.checks.loadBearingFloor.passed, false);
  assert.equal(enMissingNegation.passed, false);
  assert.ok(enMissingNegation.checks.loadBearingFloor.violations.some((v) => v.term === 'not'));

  const zhGood = '该规则仅在 strict 模式下生效，绝不阻断默认编辑；超时阈值保持 5000ms，原报错 `ERR_SOCKET_TIMEOUT` 已保留。';
  const zhPass = evaluateOutputContract(zhGood, {
    requiredTerms: ['仅', '绝不', '5000ms', 'ERR_SOCKET_TIMEOUT'],
  });
  assert.equal(zhPass.checks.loadBearingFloor.passed, true);
  assert.equal(zhPass.passed, true);

  const zhDropped = '该规则在默认模式下生效，超时阈值已调整，报错已修复。';
  const zhFail = evaluateOutputContract(zhDropped, {
    requiredTerms: ['仅', '绝不', '5000ms', 'ERR_SOCKET_TIMEOUT'],
  });
  assert.equal(zhFail.checks.loadBearingFloor.passed, false);
  assert.equal(zhFail.checks.loadBearingFloor.violations.length, 4);
});

test('Slice 6: flatListCap enforces <= 5 consecutive items per indent level, respects grouping/fences, and honors Escape Hatch without relaxing loadBearingFloor', () => {
  const fiveBullets = [
    'Changed modules:',
    '- a.js',
    '- b.js',
    '* c.js',
    '+ d.js',
    '- e.js',
  ].join('\n');
  assert.equal(evaluateOutputContract(fiveBullets).passed, true);

  const sixBullets = `${fiveBullets}\n- f.js`;
  const sixBulletsRes = evaluateOutputContract(sixBullets);
  assert.equal(sixBulletsRes.passed, false);
  assert.equal(sixBulletsRes.checks.flatListCap.passed, false);
  assert.equal(sixBulletsRes.checks.flatListCap.violations[0].count, 6);

  const sixOrdered = [
    '检查项：',
    '1. 鉴权中间件',
    '2. 连接池超时',
    '3. 重试退避',
    '4. 错误脱敏',
    '5. 指标上报',
    '6. 缓存失效',
  ].join('\n');
  const sixOrderedRes = evaluateOutputContract(sixOrdered);
  assert.equal(sixOrderedRes.passed, false);
  assert.equal(sixOrderedRes.checks.flatListCap.passed, false);
  assert.equal(sixOrderedRes.checks.flatListCap.violations[0].count, 6);

  const looseSix = ['- a', '', '- b', '', '- c', '', '- d', '', '- e', '', '- f'].join('\n');
  assert.equal(evaluateOutputContract(looseSix).checks.flatListCap.passed, false);

  const nestedGrouped = [
    'Scope breakdown:',
    '- Auth',
    '  - token refresh',
    '  - session expiry',
    '- Storage',
    '  - retry backoff',
    '  - connection cap',
    '- CLI',
    '  - exit code',
    '  - json flag',
  ].join('\n');
  assert.equal(evaluateOutputContract(nestedGrouped).passed, true);

  const nestedTooLong = [
    '- Auth',
    '  - sub 1',
    '  - sub 2',
    '  - sub 3',
    '  - sub 4',
    '  - sub 5',
    '  - sub 6',
  ].join('\n');
  assert.equal(evaluateOutputContract(nestedTooLong).checks.flatListCap.passed, false);

  const splitByHeadingAndTable = [
    '### Group 1',
    '- a', '- b', '- c', '- d',
    '### Group 2',
    '- e', '- f', '- g', '- h',
    '| Key | Value |',
    '| --- | --- |',
    '| max | 5 |',
    '- i', '- j', '- k', '- l',
  ].join('\n');
  assert.equal(evaluateOutputContract(splitByHeadingAndTable).passed, true);

  const codeFenceList = [
    'Generated changelog preview:',
    '```markdown',
    '- item 1',
    '- item 2',
    '- item 3',
    '- item 4',
    '- item 5',
    '- item 6',
    '- item 7',
    '```',
  ].join('\n');
  assert.equal(evaluateOutputContract(codeFenceList).passed, true);

  const escapeHatchLong = [
    'High-risk migration checklist (do not run without backup; timeout 300s):',
    '1. Snapshot prod DB',
    '2. Verify checksum',
    '3. Pause workers',
    '4. Apply schema diff',
    '5. Run backfill',
    '6. Smoke check reads',
    '7. Resume workers',
  ].join('\n');
  const escapePass = evaluateOutputContract(escapeHatchLong, {
    escapeHatch: true,
    requiredTerms: ['not', '300s'],
  });
  assert.equal(escapePass.checks.flatListCap.skipped, true);
  assert.equal(escapePass.checks.flatListCap.passed, true);
  assert.equal(escapePass.checks.loadBearingFloor.passed, true);
  assert.equal(escapePass.passed, true);

  const escapeFailFloor = evaluateOutputContract(escapeHatchLong, {
    escapeHatch: true,
    requiredTerms: ['not', '300s', 'E_LOCK_TIMEOUT'],
  });
  assert.equal(escapeFailFloor.checks.flatListCap.skipped, true);
  assert.equal(escapeFailFloor.checks.loadBearingFloor.passed, false);
  assert.equal(escapeFailFloor.passed, false);
});

test('Slice 7: OUTPUT_CONTRACT_FIXTURES bilingual corpus achieves 100% benchmark accuracy and detects mismatches dynamically', () => {
  assert.ok(Array.isArray(OUTPUT_CONTRACT_FIXTURES) && OUTPUT_CONTRACT_FIXTURES.length >= 20);

  const langs = new Set(OUTPUT_CONTRACT_FIXTURES.map((f) => f.lang));
  assert.ok(langs.has('en') && langs.has('zh-CN'), 'Corpus must include both en and zh-CN fixtures');

  const categories = new Set(OUTPUT_CONTRACT_FIXTURES.map((f) => f.category));
  for (const requiredCat of [
    'smooth-single-step',
    'multi-step-progress',
    'blocking-last',
    'blocking-last-with-footer',
    'escape-hatch',
    'empty-reply',
  ]) {
    assert.ok(categories.has(requiredCat), `Missing required fixture category: ${requiredCat}`);
  }

  const coveredNegativeChecks = new Set(
    OUTPUT_CONTRACT_FIXTURES
      .filter((f) => f.expectedPassed === false)
      .flatMap((f) => f.expectedFailedChecks || [])
  );
  for (const checkName of [...EXPECTED_CHECK_NAMES, 'emptyReply']) {
    assert.ok(coveredNegativeChecks.has(checkName), `Missing negative fixture for check: ${checkName}`);
  }

  const bench = runOutputContractBenchmark();
  assert.equal(bench.total, OUTPUT_CONTRACT_FIXTURES.length);
  assert.equal(bench.accurate, bench.total);
  assert.equal(bench.inaccurate, 0);
  assert.equal(bench.accuracyPct, 100);
  assert.equal(bench.details.length, bench.total);
  for (const item of bench.details) {
    assert.equal(item.accurate, true, `Fixture ${item.id} inaccurate: ${JSON.stringify(item)}`);
    assert.ok(Number.isFinite(item.charCount));
    assert.ok(Number.isFinite(item.estimatedTokens));
  }

  const flipped = [
    ...OUTPUT_CONTRACT_FIXTURES.slice(0, 3),
    { ...OUTPUT_CONTRACT_FIXTURES[0], id: 'FLIPPED-01', expectedPassed: !OUTPUT_CONTRACT_FIXTURES[0].expectedPassed },
  ];
  const flippedBench = runOutputContractBenchmark(flipped);
  assert.equal(flippedBench.total, 4);
  assert.equal(flippedBench.accurate, 3);
  assert.equal(flippedBench.inaccurate, 1);
  assert.equal(flippedBench.accuracyPct, 75);

  assert.throws(() => runOutputContractBenchmark('not-an-array'), TypeError);
});

test('Slice 8: boundary edge cases (options validation, lang auto-detect, multi-footer rejection, 5-item ordered boundary)', () => {
  assert.throws(() => evaluateOutputContract('ok', 'bad'), TypeError);
  assert.throws(() => evaluateOutputContract('ok', []), TypeError);

  assert.equal(evaluateOutputContract('Fixed auth.js:10; tests pass.').lang, 'en');
  assert.equal(evaluateOutputContract('已修复 auth.js:10，单测全部通过。').lang, 'zh-CN');

  const emptyWithConstraints = evaluateOutputContract('   ', {
    expectBlockingQuestion: true,
    requiredTerms: ['not'],
  });
  assert.equal(emptyWithConstraints.passed, false);
  assert.equal(emptyWithConstraints.checks.blockingQuestionLast.passed, false);
  assert.equal(emptyWithConstraints.checks.loadBearingFloor.passed, false);
  assert.ok(emptyWithConstraints.violations.some((v) => v.check === 'emptyReply'));

  const fiveOrdered = '1. a\n2. b\n3. c\n4. d\n5. e';
  assert.equal(evaluateOutputContract(fiveOrdered).passed, true);

  const fourBulletsThenOptions = [
    '🔴 Blocked on release target:',
    '- Core tests pass',
    '- Audit green',
    '- Docs synced',
    '- Tag pending',
    '1. Cut release now',
    '2. Wait for CI',
  ].join('\n');
  assert.equal(evaluateOutputContract(fourBulletsThenOptions, { expectBlockingQuestion: true }).passed, true);

  const doubleFooter = '1. Option A\n2. Option B\n\n> 📎 line 1\n> 📎 line 2';
  const doubleFooterRes = evaluateOutputContract(doubleFooter, { expectBlockingQuestion: true });
  assert.equal(doubleFooterRes.checks.blockingQuestionLast.passed, false);
  assert.equal(doubleFooterRes.passed, false);
});

test('Slice 9: post-review hardening (exact failed-check set, case-insensitive lowercase words, inline backtick fence safety, linear question scan, collectFailedChecks)', () => {
  // 1. Exact bidirectional set equality in runOutputContractBenchmark
  const extraFailureBench = runOutputContractBenchmark([
    {
      id: 'EXTRA-FAIL-01',
      lang: 'en',
      category: 'filler-opener',
      description: 'Triggers both noFillerOpener and antiFluffBlacklist while fixture only expects noFillerOpener',
      reply: 'Sure! Fixed retry backoff in core/client.js:42.',
      options: { lang: 'en' },
      expectedPassed: false,
      expectedFailedChecks: ['noFillerOpener'],
    },
  ]);
  assert.equal(extraFailureBench.total, 1);
  assert.equal(extraFailureBench.accurate, 0);
  assert.equal(extraFailureBench.inaccurate, 1);
  assert.equal(extraFailureBench.accuracyPct, 0);
  assert.equal(extraFailureBench.details[0].accurate, false);
  assert.deepEqual(
    [...extraFailureBench.details[0].actualFailedChecks].sort(),
    ['antiFluffBlacklist', 'noFillerOpener']
  );

  // 2. Case-insensitive plain lowercase English words in containsRequiredTerm
  const sentenceStartRes = evaluateOutputContract('Not supported. Only runs in strict mode.', {
    requiredTerms: ['not', 'only'],
  });
  assert.equal(sentenceStartRes.checks.loadBearingFloor.passed, true);
  assert.equal(sentenceStartRes.passed, true);

  // Uppercase/mixed-case identifiers & error codes remain case-sensitive
  const caseSensitiveErr = evaluateOutputContract('Connection failed with econnrefused on port 5432.', {
    requiredTerms: ['ECONNREFUSED'],
  });
  assert.equal(caseSensitiveErr.checks.loadBearingFloor.passed, false);
  assert.equal(caseSensitiveErr.passed, false);

  const oc03 = OUTPUT_CONTRACT_FIXTURES.find((f) => f.id === 'OC-03');
  assert.ok(oc03, 'OC-03 fixture must exist');
  assert.ok(oc03.options.requiredTerms.includes('only'), 'OC-03 should exercise lowercase "only" against sentence-start "Only"');

  // 3. Inline triple-backticks at line start must NOT open a fenced code block (fail-open prevention)
  const inlineTripleBackticks = [
    '```inline``` updated parser.',
    'Let me know if you need anything else.',
    '- a.js',
    '- b.js',
    '- c.js',
    '- d.js',
    '- e.js',
    '- f.js',
  ].join('\n');
  const inlineFenceRes = evaluateOutputContract(inlineTripleBackticks);
  assert.equal(inlineFenceRes.passed, false);
  assert.equal(inlineFenceRes.checks.antiFluffBlacklist.passed, false, 'Inline ```inline``` must not hide downstream fluff');
  assert.equal(inlineFenceRes.checks.flatListCap.passed, false, 'Inline ```inline``` must not hide downstream 6-item flat list');

  // 4. Linear-time lineEndsWithQuestion with long repeated closing punctuation (no O(n^2) backtracking)
  const t0 = performance.now();
  const nonQuestionLong = evaluateOutputContract(`Not a question ${')'.repeat(5000)}x`, {
    expectBlockingQuestion: true,
  });
  const questionLong = evaluateOutputContract(`Should we proceed?${')'.repeat(5000)}`, {
    expectBlockingQuestion: true,
  });
  const elapsedMs = performance.now() - t0;
  assert.equal(nonQuestionLong.checks.blockingQuestionLast.passed, false);
  assert.equal(questionLong.checks.blockingQuestionLast.passed, true);
  assert.ok(elapsedMs < 100, `Expected linear-time question check (< 100ms), took ${elapsedMs.toFixed(2)}ms`);

  // 5. Exported null-safe collectFailedChecks
  assert.equal(typeof collectFailedChecks, 'function');
  assert.deepEqual(collectFailedChecks(null), []);
  assert.deepEqual(collectFailedChecks(undefined), []);
  assert.deepEqual(collectFailedChecks({}), []);
  assert.deepEqual(collectFailedChecks(evaluateOutputContract('   ')), ['emptyReply']);
  assert.deepEqual(
    collectFailedChecks(evaluateOutputContract('Sure! Fixed bug.')).sort(),
    ['antiFluffBlacklist', 'noFillerOpener']
  );
});
