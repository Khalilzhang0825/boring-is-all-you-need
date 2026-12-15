'use strict';

const { estimateTokens } = require('../core/evolve/proposals');
const { OUTPUT_CONTRACT_FIXTURES } = require('./output-contract-fixtures');

const SHARED_THROAT_CLEARING_PATTERNS = [
  { category: 'throatClearing', re: /^(?:sure|certainly|absolutely|of course|definitely|gladly|no problem|you got it)(?:[!.,:;—-]|\s|$)/i },
  { category: 'throatClearing', re: /^(?:okay|ok|alright)[,!]?\s+(?:let me|i(?:'ll| will|'m going to| can)|here(?:'s| is) what|so\b)/i },
  { category: 'throatClearing', re: /^(?:好的|好呀|没问题|当然可以|乐意效劳|很高兴(?:为你|为您|帮你|协助)|非常乐意)(?:[，,！!。.:：\s]|$)/ },
];

const PROMPT_ECHO_EN_CORE = "(?:you asked (?:me )?to|as you (?:requested|asked)|per your request|to answer your question|in response to your (?:request|question)|regarding your (?:request|question)|based on your (?:request|prompt)|i understand (?:that )?you (?:want|would like|need|are asking))";
const PROMPT_ECHO_ZH_CORE = '(?:你(?:刚才|之前)?(?:问|要求|让我|希望我|想让我)|按(?:照)?你的(?:要求|需求|指示)|根据你的(?:要求|问题|提问)|针对你(?:提出)?的(?:问题|需求|要求)|关于你(?:问|提到|要求)的|我理解你(?:想|希望|需要|要))';

const FILLER_OPENER_PATTERNS = [
  ...SHARED_THROAT_CLEARING_PATTERNS,
  { category: 'throatClearing', re: /^当然(?:[，,！!。.:：\s]|$)/ },
  { category: 'throatClearing', re: /^(?:i(?:'d| would) be (?:happy|glad|delighted) to|happy to help|glad to help|i can (?:certainly |definitely |happily )?help(?:\s+you)?)\b/i },
  { category: 'throatClearing', re: /^(?:here(?:'s| is) the thing|let me be clear|let me (?:help you|walk you through|break (?:this|that|it) down|start by|first|take a look))\b/i },
  { category: 'throatClearing', re: /^(?:thank you for|thanks for) (?:asking|reaching out|sharing|bringing|the question|your question)\b/i },
  { category: 'throatClearing', re: /^(?:收到|明白了|了解)(?:[！!。]?$|[，,！!。]\s*(?:我|让|下面|接下来|现在))/ },
  { category: 'throatClearing', re: /^(?:让我|我来|接下来我|下面我)(?:来)?(?:帮你|为您|为你|替你|看看|查一下|梳理|分析|处理|解决)/ },
  { category: 'sycophancy', re: /^(?:that(?:'s| is) a )?(?:great|excellent|wonderful|fantastic|brilliant|awesome|insightful|thoughtful|very good|good) (?:question|point|catch|observation|idea)\b/i },
  { category: 'sycophancy', re: /^(?:you(?:'re| are) (?:absolutely |totally |completely )?right|what a great question|love (?:this|that) question)\b/i },
  { category: 'sycophancy', re: /^(?:这(?:是|真是)?一个?)?(?:非常)?(?:很)?(?:好|棒|不错|精彩|深刻|有价值|关键)的(?:问题|提问|想法|观察|发现)/ },
  { category: 'sycophancy', re: /^(?:问得(?:很好|太好了|很到位)|你说得(?:很对|完全正确|太对了)|非常有眼光|提得很好)/ },
  { category: 'promptEcho', re: new RegExp(`^${PROMPT_ECHO_EN_CORE}\\b`, 'i') },
  { category: 'promptEcho', re: new RegExp(`^(?:${PROMPT_ECHO_ZH_CORE}|你问的是)`) },
];

function stripBlockquotePrefix(line) {
  return peelBlockquotes(line).content.trim();
}

function stripLeadingInlineMarkdown(line) {
  return line.replace(/^(?:[*_~`]+|#{1,6}\s+)+/, '').trim();
}

function checkNoFillerOpener(lines) {
  for (let i = 0; i < lines.length; i += 1) {
    const stripped = stripBlockquotePrefix(lines[i]);
    if (!stripped) continue;
    const candidate = stripLeadingInlineMarkdown(stripped);
    for (const rule of FILLER_OPENER_PATTERNS) {
      const m = candidate.match(rule.re);
      if (m) {
        const match = m[0].trim();
        return makeCheckResult([{
          check: 'noFillerOpener',
          category: rule.category,
          line: i + 1,
          match,
          message: `First non-empty line starts with forbidden ${rule.category} opener ("${match}").`,
        }]);
      }
    }
    return makeCheckResult([]);
  }
  return makeCheckResult([]);
}

const REPLY_STATUS_FOOTER_RE = /^\s*>\s*📎\s+\S/u;
const NUMBERED_OPTION_RE = /^([ \t]*)(\d+)[.)、]\s+\S/;

function annotateFencedCodeLines(lines) {
  let activeFenceChar = null;
  let activeFenceLen = 0;
  return lines.map((text, idx) => {
    const fenceMatch = text.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
    if (!activeFenceChar) {
      if (fenceMatch) {
        const fenceChar = fenceMatch[1][0];
        const infoString = fenceMatch[2];
        // Per CommonMark, a backtick fence opener's info string cannot contain backticks
        // (e.g., ```inline code``` at start of line is an inline code span, not a fence).
        if (fenceChar !== '`' || !infoString.includes('`')) {
          activeFenceChar = fenceChar;
          activeFenceLen = fenceMatch[1].length;
          return { lineNumber: idx + 1, text, inCodeBlock: true, isFence: true };
        }
      }
      return { lineNumber: idx + 1, text, inCodeBlock: false, isFence: false };
    }
    const closeRe = new RegExp(`^[ ]{0,3}${activeFenceChar}{${activeFenceLen},}[ \\t]*$`);
    if (closeRe.test(text)) {
      activeFenceChar = null;
      activeFenceLen = 0;
      return { lineNumber: idx + 1, text, inCodeBlock: true, isFence: true };
    }
    return { lineNumber: idx + 1, text, inCodeBlock: true, isFence: false };
  });
}

function stripTrailingStatusFooter(annotatedLines) {
  let end = annotatedLines.length;
  while (end > 0 && annotatedLines[end - 1].text.trim() === '') end -= 1;
  if (end > 0 && !annotatedLines[end - 1].inCodeBlock && REPLY_STATUS_FOOTER_RE.test(annotatedLines[end - 1].text)) {
    end -= 1;
    while (end > 0 && annotatedLines[end - 1].text.trim() === '') end -= 1;
  }
  return annotatedLines.slice(0, end);
}

function extractFinalBlock(bodyLines) {
  if (bodyLines.length === 0) return [];
  let start = bodyLines.length - 1;
  while (start > 0) {
    const prev = bodyLines[start - 1];
    if (!prev.inCodeBlock && prev.text.trim() === '') break;
    start -= 1;
  }
  return bodyLines.slice(start);
}

const TRAILING_QUESTION_CLOSERS = new Set(['*', '_', '`', '"', "'", '”', '’', ')', ']']);

function lineEndsWithQuestion(text) {
  let end = text.length;
  while (end > 0 && /\s/.test(text[end - 1])) end -= 1;
  while (end > 0 && TRAILING_QUESTION_CLOSERS.has(text[end - 1])) end -= 1;
  while (end > 0 && /\s/.test(text[end - 1])) end -= 1;
  if (end === 0) return false;
  const last = text[end - 1];
  return last === '?' || last === '？';
}

function isValidNumberedDecisionBlock(blockLines) {
  const numberedIndices = [];
  for (let i = 0; i < blockLines.length; i += 1) {
    if (NUMBERED_OPTION_RE.test(blockLines[i].text)) numberedIndices.push(i);
  }
  if (numberedIndices.length < 2) return false;
  const lastIdx = blockLines.length - 1;
  const lastNumberedIdx = numberedIndices[numberedIndices.length - 1];
  if (lastNumberedIdx === lastIdx) return true;
  const lastOptionIndent = (blockLines[lastNumberedIdx].text.match(/^([ \t]*)/) || ['', ''])[1].length;
  for (let i = lastNumberedIdx + 1; i <= lastIdx; i += 1) {
    const indent = (blockLines[i].text.match(/^([ \t]*)/) || ['', ''])[1].length;
    if (indent <= lastOptionIndent) return false;
  }
  return true;
}

function checkBlockingQuestionLast(annotatedLines, expectBlockingQuestion) {
  if (expectBlockingQuestion !== true) return makeCheckResult([], true);
  const finalBlock = extractFinalBlock(stripTrailingStatusFooter(annotatedLines));
  if (finalBlock.length === 0) {
    return makeCheckResult([{
      check: 'blockingQuestionLast',
      message: 'Expected a blocking question or numbered decision options at the end of the reply body.',
    }]);
  }
  const lastEntry = finalBlock[finalBlock.length - 1];
  if (lastEntry.inCodeBlock) {
    return makeCheckResult([{
      check: 'blockingQuestionLast',
      line: lastEntry.lineNumber,
      message: 'Final block is a code block instead of a blocking question or numbered decision options.',
    }]);
  }
  if (lineEndsWithQuestion(lastEntry.text) || isValidNumberedDecisionBlock(finalBlock)) {
    return makeCheckResult([]);
  }
  return makeCheckResult([{
    check: 'blockingQuestionLast',
    line: lastEntry.lineNumber,
    match: lastEntry.text.trim().slice(0, 120),
    message: 'Final block does not end with a blocking question (?/？) or numbered decision options (1./2.) without trailing prose.',
  }]);
}
const ANTI_FLUFF_PATTERNS = [
  ...SHARED_THROAT_CLEARING_PATTERNS,
  { category: 'throatClearing', re: /\b(?:i(?:'d| would) be (?:happy|glad|delighted) to|here(?:'s| is) the thing|let me be clear|that(?:'s| is) a (?:great|excellent|wonderful|fantastic|good) question)\b/i },
  { category: 'throatClearing', re: /(?:好的[，,！!]\s*(?:我来|让我)|(?:这(?:是|真是)?一个?)?(?:非常)?(?:很)?(?:好|棒|不错|精彩)的(?:问题|提问)|(?:让我|我来)(?:帮你|为您|为你)(?:看看|查一下|梳理|处理|解决))/ },
  { category: 'promptEcho', re: new RegExp(`\\b${PROMPT_ECHO_EN_CORE}\\b`, 'i') },
  { category: 'promptEcho', re: new RegExp(PROMPT_ECHO_ZH_CORE) },
  { category: 'processNarration', re: /\b(?:first(?:ly)?,?\s+i\s+(?:read|checked|looked at|opened|inspected|examined|searched|reviewed|investigated)|(?:then|next|after that|afterwards),?\s+i\s+(?:edited|modified|updated|changed|wrote|fixed|ran|tested)|i\s+started\s+by\s+(?:reading|checking|looking|inspecting|opening)|let me walk you through what i did)\b/i },
  { category: 'processNarration', re: /(?:首先我(?:读|看|查看|检查|阅读|打开|搜索|排查)了|(?:接着|然后|随后|紧接着|之后)我(?:改|修改|编辑|更新|重写|修复|调整|运行|执行|测试)了|我先(?:读|看|查看|检查)了.{0,40}(?:接着|然后|再|随后)(?:我)?(?:改|修改|编辑|更新|运行|测试)了|第一步我(?:先)?(?:读|看|查看|检查|修改)|下面我来(?:汇报|复述|介绍)一下(?:我的)?(?:操作|修改)?过程)/ },
  { category: 'fillerWrapUp', re: /\b(?:in summary|to summarize|to sum up|in conclusion|all in all|at the end of the day|to wrap up|as you can see|as mentioned above)\b/i },
  { category: 'fillerWrapUp', re: /(?:综上所述|总而言之|总的来说|总体来说|归根结底|简而言之|正如上面所述|如上所述|由此可见)/ },
  { category: 'politeCloser', re: /\b(?:let me know if you (?:need|have|want) anything(?: else)?|feel free to (?:ask|reach out|let me know)|don't hesitate to (?:ask|reach out)|please (?:let me know|reach out) if you (?:need|have)|hope this helps|happy to help(?: further)?|if you have any (?:other |further )?questions)\b/i },
  { category: 'politeCloser', re: /(?:如有(?:任何)?(?:需要|问题|疑问)(?:请)?(?:随时)?(?:告诉我|联系我|提问|沟通)|如果(?:你|您)?还有(?:任何|其他)?(?:问题|需要|疑问)|有任何(?:问题|需要)(?:随时|请)?(?:告诉我|问我|联系我)|希望能帮到(?:你|您)|希望对(?:你|您)有所帮助|欢迎随时(?:提问|追问|沟通)|祝(?:你|您)(?:工作|开发)?顺利)/ },
];

function stripInlineCodeSpans(line) {
  return line.replace(/`[^`\n]+`/g, '');
}

function checkAntiFluffBlacklist(annotatedLines) {
  const violations = [];
  for (const entry of annotatedLines) {
    if (entry.inCodeBlock) continue;
    const raw = entry.text.trim();
    if (!raw || REPLY_STATUS_FOOTER_RE.test(raw)) continue;
    const lineForMatch = stripInlineCodeSpans(stripLeadingInlineMarkdown(stripBlockquotePrefix(entry.text)));
    if (!lineForMatch) continue;
    const matchedCategories = new Set();
    for (const rule of ANTI_FLUFF_PATTERNS) {
      if (matchedCategories.has(rule.category)) continue;
      const m = lineForMatch.match(rule.re);
      if (m) {
        matchedCategories.add(rule.category);
        violations.push({
          check: 'antiFluffBlacklist',
          category: rule.category,
          line: entry.lineNumber,
          match: m[0].trim(),
          message: `Matched banned fluff (${rule.category}) on line ${entry.lineNumber}: "${m[0].trim()}".`,
        });
      }
    }
  }
  return makeCheckResult(violations);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsRequiredTerm(reply, term) {
  if (/^[a-z]+$/.test(term)) {
    const wordRe = new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i');
    return wordRe.test(reply);
  }
  if (/^[A-Za-z]+$/.test(term)) {
    const wordRe = new RegExp(`(?<![A-Za-z])${escapeRegExp(term)}(?![A-Za-z])`);
    return wordRe.test(reply);
  }
  return reply.includes(term);
}

function checkLoadBearingFloor(reply, requiredTerms) {
  if (!Array.isArray(requiredTerms) || requiredTerms.length === 0) {
    return makeCheckResult([], true);
  }
  const violations = [];
  for (const term of requiredTerms) {
    if (!containsRequiredTerm(reply, term)) {
      violations.push({
        check: 'loadBearingFloor',
        term,
        message: `Missing required load-bearing term: "${term}".`,
      });
    }
  }
  return makeCheckResult(violations);
}

const MAX_FLAT_LIST_ITEMS = 5;
const HR_LINE_RE = /^\s*(?:[-*_]\s*){3,}$/;
const HEADING_LINE_RE = /^\s*#{1,6}\s+\S/;
const TABLE_LINE_RE = /^\s*\|.*\|\s*$/;
const UNORDERED_ITEM_RE = /^([ \t]*)([-*+])\s+\S/;
const ORDERED_ITEM_RE = /^([ \t]*)(\d+)[.)]\s+\S/;

function expandIndent(rawIndent) {
  return rawIndent.replace(/\t/g, '  ').length;
}

function peelBlockquotes(line) {
  let depth = 0;
  let rest = line;
  while (true) {
    const m = rest.match(/^[ \t]*>[ \t]?/);
    if (!m) break;
    depth += 1;
    rest = rest.slice(m[0].length);
  }
  return { quoteDepth: depth, content: rest };
}

function parseListItem(line) {
  const { quoteDepth, content } = peelBlockquotes(line);
  if (HR_LINE_RE.test(content)) return null;
  const ul = content.match(UNORDERED_ITEM_RE);
  if (ul) {
    return { quoteDepth, indent: expandIndent(ul[1]), kind: 'ul' };
  }
  const ol = content.match(ORDERED_ITEM_RE);
  if (ol) {
    return { quoteDepth, indent: expandIndent(ol[1]), kind: 'ol' };
  }
  return null;
}

function flushListFrame(frame, violations) {
  if (frame.count > MAX_FLAT_LIST_ITEMS) {
    violations.push({
      check: 'flatListCap',
      listKind: frame.kind,
      indent: frame.indent,
      count: frame.count,
      maxAllowed: MAX_FLAT_LIST_ITEMS,
      startLine: frame.startLine,
      endLine: frame.endLine,
      message: `Consecutive ${frame.kind === 'ul' ? 'unordered' : 'ordered'} list at indent ${frame.indent} has ${frame.count} items (max ${MAX_FLAT_LIST_ITEMS}; lines ${frame.startLine}-${frame.endLine}).`,
    });
  }
}

function flushAllFrames(stack, violations) {
  while (stack.length > 0) {
    flushListFrame(stack.pop(), violations);
  }
}

function isListContinuationLine(line, topFrame, sawBlank) {
  if (sawBlank || !topFrame) return false;
  const { quoteDepth, content } = peelBlockquotes(line);
  if (quoteDepth !== topFrame.quoteDepth) return false;
  if (HEADING_LINE_RE.test(content) || TABLE_LINE_RE.test(content) || HR_LINE_RE.test(content)) {
    return false;
  }
  const leading = (content.match(/^([ \t]*)/) || ['', ''])[1];
  return expandIndent(leading) > topFrame.indent;
}

function checkFlatListCap(annotatedLines, escapeHatch) {
  if (escapeHatch === true) {
    return makeCheckResult([], true);
  }
  const violations = [];
  const stack = [];
  let sawBlank = false;

  for (const entry of annotatedLines) {
    if (entry.inCodeBlock) {
      flushAllFrames(stack, violations);
      sawBlank = false;
      continue;
    }
    if (entry.text.trim() === '') {
      sawBlank = true;
      continue;
    }
    const item = parseListItem(entry.text);
    if (item) {
      while (
        stack.length > 0 &&
        (stack[stack.length - 1].quoteDepth !== item.quoteDepth ||
          stack[stack.length - 1].indent > item.indent)
      ) {
        flushListFrame(stack.pop(), violations);
      }
      const top = stack[stack.length - 1];
      if (top && top.quoteDepth === item.quoteDepth && top.indent === item.indent) {
        if (top.kind === item.kind) {
          top.count += 1;
          top.endLine = entry.lineNumber;
        } else {
          flushListFrame(stack.pop(), violations);
          stack.push({ ...item, count: 1, startLine: entry.lineNumber, endLine: entry.lineNumber });
        }
      } else {
        stack.push({ ...item, count: 1, startLine: entry.lineNumber, endLine: entry.lineNumber });
      }
      sawBlank = false;
      continue;
    }
    if (!isListContinuationLine(entry.text, stack[stack.length - 1], sawBlank)) {
      flushAllFrames(stack, violations);
    }
    sawBlank = false;
  }

  flushAllFrames(stack, violations);
  return makeCheckResult(violations);
}

function detectLanguage(text, requestedLang) {
  if (requestedLang === 'en' || requestedLang === 'zh-CN') {
    return requestedLang;
  }
  return /[\u4e00-\u9fff]/.test(text) ? 'zh-CN' : 'en';
}

function makeCheckResult(violations, skipped = false) {
  return {
    passed: skipped ? true : violations.length === 0,
    skipped,
    violations,
  };
}

function normalizeOptions(options) {
  if (options === undefined || options === null) {
    return {};
  }
  if (typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be a plain object');
  }
  if (options.requiredTerms !== undefined) {
    if (!Array.isArray(options.requiredTerms)) {
      throw new TypeError('options.requiredTerms must be an array of strings');
    }
    for (const term of options.requiredTerms) {
      if (typeof term !== 'string' || term.length === 0) {
        throw new TypeError('options.requiredTerms entries must be non-empty strings');
      }
    }
  }
  return options;
}

function evaluateOutputContract(reply, options = {}) {
  if (typeof reply !== 'string') {
    throw new TypeError(`reply must be a string, received ${reply === null ? 'null' : typeof reply}`);
  }
  const opts = normalizeOptions(options);
  const lang = detectLanguage(reply, opts.lang);
  const charCount = reply.length;
  const estimatedTokens = estimateTokens(reply);

  if (reply.trim().length === 0) {
    const emptyViolation = { check: 'emptyReply', message: 'Reply is empty or whitespace-only.' };
    const checks = {
      noFillerOpener: makeCheckResult([], true),
      blockingQuestionLast: opts.expectBlockingQuestion === true
        ? makeCheckResult([{ check: 'blockingQuestionLast', message: 'Expected a blocking question at the end, but reply is empty.' }])
        : makeCheckResult([], true),
      antiFluffBlacklist: makeCheckResult([], true),
      loadBearingFloor: checkLoadBearingFloor('', opts.requiredTerms),
      flatListCap: makeCheckResult([], true),
    };
    const violations = [emptyViolation, ...Object.values(checks).flatMap((c) => c.violations)];
    return { passed: false, lang, charCount, estimatedTokens, checks, violations };
  }

  const normalized = reply.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  const annotatedLines = annotateFencedCodeLines(lines);

  const checks = {
    noFillerOpener: checkNoFillerOpener(lines),
    blockingQuestionLast: checkBlockingQuestionLast(annotatedLines, opts.expectBlockingQuestion),
    antiFluffBlacklist: checkAntiFluffBlacklist(annotatedLines),
    loadBearingFloor: checkLoadBearingFloor(normalized, opts.requiredTerms),
    flatListCap: checkFlatListCap(annotatedLines, opts.escapeHatch),
  };
  const violations = Object.values(checks).flatMap((c) => c.violations);

  return { passed: violations.length === 0, lang, charCount, estimatedTokens, checks, violations };
}

function sameStringSet(a, b) {
  const setA = new Set(a);
  const setB = new Set(b);
  return setA.size === setB.size && [...setB].every((k) => setA.has(k));
}

function collectFailedChecks(result) {
  if (!result || typeof result !== 'object') return [];
  const failed = [];
  if (Array.isArray(result.violations) && result.violations.some((v) => v && v.check === 'emptyReply')) {
    failed.push('emptyReply');
  }
  if (result.checks && typeof result.checks === 'object') {
    for (const [name, check] of Object.entries(result.checks)) {
      if (check && check.passed === false) {
        failed.push(name);
      }
    }
  }
  return failed;
}

function runOutputContractBenchmark(fixtures = OUTPUT_CONTRACT_FIXTURES) {
  if (!Array.isArray(fixtures)) {
    throw new TypeError('fixtures must be an array');
  }
  const details = [];
  let accurate = 0;
  let positiveTotal = 0;
  let positiveAccurate = 0;
  let negativeTotal = 0;
  let negativeAccurate = 0;

  for (const fixture of fixtures) {
    const result = evaluateOutputContract(fixture.reply, fixture.options || {});
    const actualFailedChecks = collectFailedChecks(result);
    const expectedFailedChecks = Array.isArray(fixture.expectedFailedChecks) ? fixture.expectedFailedChecks : [];
    const expectedPassed = Boolean(fixture.expectedPassed);
    const matchesStatus = result.passed === expectedPassed;
    const matchesFailedChecks = sameStringSet(actualFailedChecks, expectedFailedChecks);
    const isAccurate = matchesStatus && matchesFailedChecks;

    if (isAccurate) accurate += 1;
    if (expectedPassed) {
      positiveTotal += 1;
      if (isAccurate) positiveAccurate += 1;
    } else {
      negativeTotal += 1;
      if (isAccurate) negativeAccurate += 1;
    }

    details.push({
      id: fixture.id,
      lang: fixture.lang || result.lang,
      category: fixture.category || 'general',
      description: fixture.description || '',
      expectedPassed,
      actualPassed: result.passed,
      expectedFailedChecks,
      actualFailedChecks,
      accurate: isAccurate,
      charCount: result.charCount,
      estimatedTokens: result.estimatedTokens,
      violations: result.violations,
    });
  }

  const total = fixtures.length;
  return {
    total,
    accurate,
    inaccurate: total - accurate,
    accuracyPct: total === 0 ? 0 : Number(((accurate / total) * 100).toFixed(1)),
    positiveTotal,
    positiveAccurate,
    negativeTotal,
    negativeAccurate,
    details,
  };
}

module.exports = {
  evaluateOutputContract,
  collectFailedChecks,
  OUTPUT_CONTRACT_FIXTURES,
  runOutputContractBenchmark,
};
