'use strict';

const path = require('node:path');
const { getLineNumber } = require('./utils');

const SUPPORTED_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
  '.py', '.go', '.rs',
]);

const JS_TS_EXTENSIONS = new Set([
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs',
]);

const SUPPRESSION_RE = /\b(intentional|expected|ignore)\b/i;

const OP_KEYWORDS = new Set([
  'return', 'throw', 'case', 'typeof', 'void', 'delete',
  'in', 'of', 'new', 'else', 'do',
]);

function isTestFile(filePath) {
  if (!filePath) return false;
  const normalized = String(filePath).replace(/\\/g, '/');
  return /(^|\/)(__tests__|tests)\//i.test(normalized) || /\.(test|spec)\.[^./]+$/i.test(normalized);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasSuppression(text) {
  return Boolean(text && SUPPRESSION_RE.test(text));
}

function getLineSlice(text, lineNum) {
  const lines = text.split('\n');
  return (lines[lineNum - 1] || '').trim().slice(0, 120);
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function scanQuotedLiteral(text, start, quote) {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === '\\') {
      i += 2;
      continue;
    }
    if (text[i] === quote) return i + 1;
    if (text[i] === '\n') return i;
    i += 1;
  }
  return text.length;
}

function scanRegexLiteral(text, start) {
  let i = start + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') return start;
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      i += 1;
      continue;
    }
    if (ch === ']') {
      inClass = false;
      i += 1;
      continue;
    }
    if (ch === '/' && !inClass) {
      i += 1;
      while (i < text.length && /[a-z]/i.test(text[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return start;
}

function consumeTemplateSegment(text, start, stack, onSpan) {
  let i = start;
  const spanStart = start;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '`') {
      if (onSpan) onSpan('template_text', text.slice(spanStart, i), spanStart, i);
      if (onSpan) onSpan('template_close', '`', i, i + 1);
      stack.pop();
      return i + 1;
    }
    if (ch === '$' && text[i + 1] === '{') {
      if (onSpan) onSpan('template_text', text.slice(spanStart, i), spanStart, i);
      if (onSpan) onSpan('template_expr_open', '${', i, i + 2);
      const top = stack[stack.length - 1];
      top.inExpr = true;
      top.depth = 1;
      return i + 2;
    }
    i += 1;
  }
  if (onSpan) onSpan('template_text', text.slice(spanStart), spanStart, text.length);
  stack.pop();
  return text.length;
}

/**
 * Shared lexical walker for brace-delimited languages (JS/TS/Rust/Go).
 * Visitor returns `false` to stop scanning early.
 */
function walkBraceTokens(text, startIndex, visitor) {
  let i = startIndex;
  let lastSigType = 'op';
  const templateStack = [];

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1] || '';

    if (ch === '/' && next === '/') {
      const nl = text.indexOf('\n', i + 2);
      const end = nl === -1 ? text.length : nl + 1;
      if (visitor('line_comment', text.slice(i, end), i, end) === false) return;
      i = end;
      continue;
    }

    if (ch === '/' && next === '*') {
      const close = text.indexOf('*/', i + 2);
      const end = close === -1 ? text.length : close + 2;
      if (visitor('block_comment', text.slice(i, end), i, end) === false) return;
      i = end;
      continue;
    }

    if (ch === "'" || ch === '"') {
      const end = scanQuotedLiteral(text, i, ch);
      if (visitor('string', text.slice(i, end), i, end) === false) return;
      i = end;
      lastSigType = 'expr_end';
      continue;
    }

    if (ch === '`') {
      if (visitor('template_open', '`', i, i + 1) === false) return;
      templateStack.push({ inExpr: false, depth: 0 });
      i = consumeTemplateSegment(text, i + 1, templateStack, visitor);
      lastSigType = 'expr_end';
      continue;
    }

    if (ch === '/' && lastSigType !== 'expr_end' && prevNonWsChar(text, i) !== '<') {
      const end = scanRegexLiteral(text, i);
      if (end > i) {
        if (visitor('regex', text.slice(i, end), i, end) === false) return;
        i = end;
        lastSigType = 'expr_end';
        continue;
      }
    }

    if (templateStack.length > 0 && templateStack[templateStack.length - 1].inExpr && ch === '}') {
      const top = templateStack[templateStack.length - 1];
      top.depth -= 1;
      if (top.depth === 0) {
        if (visitor('template_expr_close', '}', i, i + 1) === false) return;
        i = consumeTemplateSegment(text, i + 1, templateStack, visitor);
        lastSigType = 'expr_end';
        continue;
      }
    } else if (templateStack.length > 0 && templateStack[templateStack.length - 1].inExpr && ch === '{') {
      templateStack[templateStack.length - 1].depth += 1;
    }

    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < text.length && isIdentPart(text[end])) end += 1;
      const word = text.slice(i, end);
      if (visitor('ident', word, i, end) === false) return;
      lastSigType = OP_KEYWORDS.has(word) ? 'op' : 'expr_end';
      i = end;
      continue;
    }

    if (ch >= '0' && ch <= '9') {
      let end = i + 1;
      while (end < text.length && (isIdentPart(text[end]) || text[end] === '.')) end += 1;
      if (visitor('number', text.slice(i, end), i, end) === false) return;
      lastSigType = 'expr_end';
      i = end;
      continue;
    }

    if (ch === ')' || ch === ']') {
      lastSigType = 'expr_end';
    } else if (ch !== ' ' && ch !== '\t' && ch !== '\n' && ch !== '\r') {
      lastSigType = 'op';
    }

    if (visitor('punct', ch, i, i + 1) === false) return;
    i += 1;
  }
}

function transformCodeLiterals(text, { maskStrings = false } = {}) {
  const chunks = [];
  walkBraceTokens(text, 0, (kind, raw) => {
    if (kind === 'line_comment') {
      chunks.push(raw.endsWith('\n') ? '\n' : '');
    } else if (kind === 'block_comment') {
      chunks.push(raw.replace(/[^\n]/g, ' '));
    } else if (maskStrings && kind === 'string') {
      chunks.push(raw[0] + raw[0]);
    } else if (maskStrings && kind === 'template_text') {
      chunks.push(raw.replace(/[^\n]/g, ' '));
    } else if (maskStrings && kind === 'regex') {
      chunks.push('//');
    } else {
      chunks.push(raw);
    }
  });
  return chunks.join('');
}

function stripCommentsKeepStrings(text) {
  return transformCodeLiterals(text, { maskStrings: false });
}

function extractCommentText(text) {
  const comments = [];
  walkBraceTokens(text, 0, (kind, raw) => {
    if (kind === 'line_comment' || kind === 'block_comment') {
      comments.push(raw);
    }
  });
  return comments.join('\n');
}

function findMatchingDelimiter(text, openIndex, openCh, closeCh) {
  let depth = 0;
  let matchIndex = -1;
  walkBraceTokens(text, openIndex, (kind, raw, start) => {
    if (kind !== 'punct') return;
    if (raw === openCh) {
      depth += 1;
    } else if (raw === closeCh) {
      depth -= 1;
      if (depth === 0) {
        matchIndex = start;
        return false;
      }
    }
  });
  return matchIndex;
}

function skipWs(text, idx) {
  let i = idx;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  return i;
}

function prevNonWsChar(text, idx) {
  let i = idx - 1;
  while (i >= 0 && /\s/.test(text[i])) i -= 1;
  return i >= 0 ? text[i] : '';
}

function extractReturnExpressions(bodyCode) {
  const exprs = [];
  const returnPositions = [];
  walkBraceTokens(bodyCode, 0, (kind, word, start, end) => {
    if (kind === 'ident' && word === 'return') {
      returnPositions.push(end);
    }
  });

  for (const retEnd of returnPositions) {
    let i = retEnd;
    let sawNewlineBeforeExpr = false;
    while (i < bodyCode.length && (bodyCode[i] === ' ' || bodyCode[i] === '\t' || bodyCode[i] === '\n' || bodyCode[i] === '\r')) {
      if (bodyCode[i] === '\n') sawNewlineBeforeExpr = true;
      i += 1;
    }
    if (sawNewlineBeforeExpr || i >= bodyCode.length || bodyCode[i] === ';' || bodyCode[i] === '}') {
      continue;
    }

    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let endIdx = bodyCode.length;

    walkBraceTokens(bodyCode, i, (kind, raw, start) => {
      if (kind !== 'punct') return;
      if (raw === '(') parenDepth += 1;
      else if (raw === ')') {
        if (parenDepth === 0) {
          endIdx = start;
          return false;
        }
        parenDepth -= 1;
      } else if (raw === '[') bracketDepth += 1;
      else if (raw === ']') {
        if (bracketDepth === 0) {
          endIdx = start;
          return false;
        }
        bracketDepth -= 1;
      } else if (raw === '{') braceDepth += 1;
      else if (raw === '}') {
        if (braceDepth === 0) {
          endIdx = start;
          return false;
        }
        braceDepth -= 1;
      } else if (raw === ';' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
        endIdx = start;
        return false;
      }
    });

    const expr = bodyCode.slice(i, endIdx).trim();
    if (expr) exprs.push(expr);
  }
  return exprs;
}

function checkCatchBodyHandlesError(bodyCode, paramName) {
  if (/\bthrow\b/.test(bodyCode)) return true;
  if (/\b(?:Promise\s*\.\s*)?reject\s*\(/.test(bodyCode)) return true;
  if (/\b(?:console\.(?:error|warn|log|info|debug|trace)|logger\.\w+|log\.\w+|process\.stderr\.write|reportError|emitError|recordObservation)\b/.test(bodyCode)) {
    return true;
  }
  if (/\b(?:warnings|errors|issues|failures)\s*\.\s*push\b/.test(bodyCode)) return true;

  if (paramName) {
    const pRe = escapeRegExp(paramName);
    if (new RegExp(`\\b(?:next|cb|callback|done|reject|warn|error)\\s*\\(\\s*${pRe}\\b`).test(bodyCode)) {
      return true;
    }
  }

  for (const expr of extractReturnExpressions(bodyCode)) {
    if (/^(?:\[\s*\]|\{\s*\}|null|undefined|void\s+0|false|true|0|''|""|``)$/.test(expr)) {
      continue;
    }
    if (/\bnew\s+\w*Error\b|\bError\s*\(/.test(expr)) return true;
    if (/\b(?:ok|success|valid)\s*:\s*false\b/.test(expr)) return true;
    if (/\bdecision\s*:\s*['"](?:block|deny)['"]/.test(expr)) return true;
    if (/\b(?:err|error|errMsg|errorMessage|reason|blockedReason|failure|failed|warnings|issues)\b/i.test(expr)) {
      return true;
    }
    if (paramName && new RegExp(`\\b${escapeRegExp(paramName)}\\b`).test(expr)) {
      return true;
    }
    if (/^-1\b/.test(expr)) return true;
  }

  return false;
}

function isSilentFallbackArg(argCode) {
  if (!argCode) return false;
  const conciseRe = /^(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\(\s*\{\s*\}\s*\)|\{\s*\}|\[\s*\]|null|undefined|void\s+0|false|true|0|''|""|``)$/;
  if (conciseRe.test(argCode)) return true;

  const blockRe = /^(?:async\s+)?(?:(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>|function\s*[A-Za-z_$]*\s*\([^)]*\))\s*\{\s*(?:return\s+(?:\{\s*\}|\[\s*\]|null|undefined|void\s+0|false|true|0|''|""|``)\s*;?\s*)?\}$/;
  return blockRe.test(argCode);
}

function inspectDotCatch(text, end, lineNum, lines, testFile, findings) {
  const afterWs = skipWs(text, end);
  if (text[afterWs] !== '(') return;
  const closeParen = findMatchingDelimiter(text, afterWs, '(', ')');
  if (closeParen === -1) return;

  const rawArg = text.slice(afterWs + 1, closeParen);
  const lineText = lines[lineNum - 1] || '';
  const commentText = `${extractCommentText(rawArg)}\n${extractCommentText(lineText)}`;
  if (hasSuppression(commentText)) return;

  const argCode = stripCommentsKeepStrings(rawArg).trim();
  if (!isSilentFallbackArg(argCode)) return;

  findings.push({
    line: lineNum,
    ruleId: 'SF03',
    severity: testFile ? 'medium' : 'high',
    message: 'Swallowed async error returning silent empty fallback in .catch()',
    snippet: getLineSlice(text, lineNum),
    fixHint: 'Log, rethrow, or propagate an explicit error instead of returning an empty fallback.',
  });
}

function inspectTryCatchBlock(text, end, lineNum, lines, isRust, findings) {
  let cursor = skipWs(text, end);
  let paramName = '';
  if (text[cursor] === '(') {
    const closeParen = findMatchingDelimiter(text, cursor, '(', ')');
    if (closeParen === -1) return;
    const paramRaw = text.slice(cursor + 1, closeParen).trim();
    const pm = paramRaw.match(/^([A-Za-z_$][\w$]*)/);
    if (pm) paramName = pm[1];
    cursor = skipWs(text, closeParen + 1);
  }
  if (text[cursor] !== '{') return;

  const closeBrace = findMatchingDelimiter(text, cursor, '{', '}');
  if (closeBrace === -1) return;

  const bodyRaw = text.slice(cursor + 1, closeBrace);
  const lineText = lines[lineNum - 1] || '';
  const commentText = `${extractCommentText(bodyRaw)}\n${extractCommentText(lineText)}`;
  if (hasSuppression(commentText)) return;

  const bodyCode = stripCommentsKeepStrings(bodyRaw).trim();
  if (!bodyCode) {
    findings.push({
      line: lineNum,
      ruleId: 'SF01',
      severity: 'high',
      message: 'Empty catch block silently swallows errors',
      snippet: getLineSlice(text, lineNum),
      fixHint: 'Log the error with context, rethrow it, or add /* intentional: ... */ if suppression is truly intended.',
    });
  } else if (!isRust && !checkCatchBodyHandlesError(bodyCode, paramName)) {
    findings.push({
      line: lineNum,
      ruleId: 'SF04',
      severity: 'medium',
      message: 'Catch block neither logs, rethrows, nor returns an error indicator',
      snippet: getLineSlice(text, lineNum),
      fixHint: 'Log with context, rethrow, or return an explicit error indicator.',
    });
  }
}

/**
 * Scan JS/TS/Rust source for SF01, SF03, and JS SF04.
 */
function scanBraceCatchAndPromise(text, filePath, ext, findings) {
  const isRust = ext === '.rs';
  const testFile = isTestFile(filePath);
  const lines = text.split('\n');

  walkBraceTokens(text, 0, (kind, word, start, end) => {
    if (kind !== 'ident' || word !== 'catch') return;
    const lineNum = getLineNumber(text, start);
    const prevCh = prevNonWsChar(text, start);
    if (prevCh === '.') {
      inspectDotCatch(text, end, lineNum, lines, testFile, findings);
    } else if (isRust || (prevCh !== ',' && prevCh !== ':')) {
      inspectTryCatchBlock(text, end, lineNum, lines, isRust, findings);
    }
  });
}

/**
 * Scan Python source for SF02: `except...: \n pass` without `# intentional` / `# expected`.
 */
function scanPythonSilentPass(text, findings) {
  const lines = text.split('\n');
  let tripleQuote = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const trimmed = line.trim();

    if (tripleQuote) {
      if (line.includes(tripleQuote)) tripleQuote = null;
      continue;
    }
    if (!trimmed.startsWith('#')) {
      const tqMatch = line.match(/^[^#]*?('''|""")/);
      if (tqMatch) {
        const delim = tqMatch[1];
        const first = line.indexOf(delim);
        if (line.indexOf(delim, first + 3) === -1) {
          tripleQuote = delim;
          continue;
        }
      }
    }

    const inlineMatch = line.match(/^([ \t]*)except(?:\b[^:\n]*)?:\s*(pass|\.\.\.)\s*(?:#(.*))?$/);
    if (inlineMatch) {
      if (!hasSuppression(inlineMatch[3] || '')) {
        findings.push({
          line: idx + 1,
          ruleId: 'SF02',
          severity: 'high',
          message: 'Python except block silently passes without handling or logging',
          snippet: trimmed.slice(0, 120),
          fixHint: 'Log/handle the exception or annotate with `# intentional: ...`.',
        });
      }
      continue;
    }

    const headerMatch = line.match(/^([ \t]*)except(?:\b[^:\n]*)?:\s*(?:#(.*))?$/);
    if (!headerMatch) continue;

    const exceptIndent = headerMatch[1].length;
    const collectedComments = [headerMatch[2] || ''];
    const bodyStmts = [];

    for (let j = idx + 1; j < lines.length; j += 1) {
      const sub = lines[j];
      const subTrim = sub.trim();
      if (!subTrim) continue;
      const subIndent = (sub.match(/^([ \t]*)/) || ['', ''])[1].length;
      if (subIndent <= exceptIndent) break;
      if (subTrim.startsWith('#')) {
        collectedComments.push(subTrim);
        continue;
      }
      const hashPos = sub.indexOf('#');
      const codePart = (hashPos === -1 ? sub : sub.slice(0, hashPos)).trim();
      if (hashPos !== -1) collectedComments.push(sub.slice(hashPos + 1));
      bodyStmts.push(codePart);
    }

    if (bodyStmts.length === 1 && (bodyStmts[0] === 'pass' || bodyStmts[0] === '...')) {
      if (!hasSuppression(collectedComments.join(' '))) {
        findings.push({
          line: idx + 1,
          ruleId: 'SF02',
          severity: 'high',
          message: 'Python except block silently passes without handling or logging',
          snippet: trimmed.slice(0, 120),
          fixHint: 'Log/handle the exception or annotate with `# intentional: ...`.',
        });
      }
    }
  }
}

/**
 * Scan Go source (or Go snippet) for SF04 discarded errors (`_, _ =` or `_ =` on Go calls).
 */
function scanGoDiscardedErrors(text, findings) {
  const lines = text.split('\n');
  for (let idx = 0; idx < lines.length; idx += 1) {
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue;

    const commentIdx = rawLine.indexOf('//');
    const commentText = commentIdx === -1 ? '' : rawLine.slice(commentIdx + 2);
    if (hasSuppression(commentText)) continue;

    const codePart = (commentIdx === -1 ? rawLine : rawLine.slice(0, commentIdx)).trim();
    if (/^(?:var|let|const)\s+/.test(codePart)) continue;

    const multiAssignMatch = /,\s*_\s*:?=\s*[A-Za-z_][\w.]*\s*\(/.test(codePart);
    const singleDiscardMatch = /(?:^|;\s*)_\s*=\s*[A-Za-z_][\w.]*\s*\(/.test(codePart);

    if (multiAssignMatch || singleDiscardMatch) {
      findings.push({
        line: idx + 1,
        ruleId: 'SF04',
        severity: 'medium',
        message: 'Go error return value discarded with `_` assignment',
        snippet: trimmed.slice(0, 120),
        fixHint: 'Check and handle or wrap the returned error instead of discarding it with `_`.',
      });
    }
  }
}

/**
 * Scan code text for silent-failure anti-patterns (SF01..SF04).
 */
function scanSilentFailures(content, filePath = '') {
  if (typeof content !== 'string' || !content.trim()) return [];
  const ext = filePath ? path.extname(String(filePath)).toLowerCase() : '';
  if (ext && !SUPPORTED_EXTENSIONS.has(ext)) return [];

  const text = content.replace(/\r\n/g, '\n');
  const findings = [];

  if (!ext || JS_TS_EXTENSIONS.has(ext) || ext === '.rs') {
    scanBraceCatchAndPromise(text, filePath, ext, findings);
  }

  if (ext === '.py' || (!ext && /^\s*except\b/m.test(text))) {
    scanPythonSilentPass(text, findings);
  }

  if (ext === '.go' || (!ext && /(?:,\s*_\s*:?=|(?:^|;\s*)_\s*=)\s*[A-Za-z_][\w.]*\s*\(/m.test(text))) {
    scanGoDiscardedErrors(text, findings);
  }

  findings.sort((a, b) => a.line - b.line);
  return findings;
}

/**
 * Scan JS/TS code for leftover console.log(...) or debugger statements outside comments/strings.
 */
function scanDebugLeftovers(content, filePath = '') {
  if (typeof content !== 'string' || !content.trim()) return [];
  const ext = filePath ? path.extname(String(filePath)).toLowerCase() : '';
  if (ext && !JS_TS_EXTENSIONS.has(ext)) return [];

  const text = content.replace(/\r\n/g, '\n');
  const codeOnly = transformCodeLiterals(text, { maskStrings: true });
  const lines = codeOnly.split('\n');
  const rawLines = text.split('\n');
  const findings = [];

  for (let idx = 0; idx < lines.length; idx += 1) {
    const codeLine = lines[idx];
    if (/\bconsole\s*\.\s*log\s*\(/.test(codeLine)) {
      findings.push({
        line: idx + 1,
        kind: 'console.log',
        snippet: (rawLines[idx] || '').trim().slice(0, 120),
      });
    }
    if (/\bdebugger\b/.test(codeLine)) {
      findings.push({
        line: idx + 1,
        kind: 'debugger',
        snippet: (rawLines[idx] || '').trim().slice(0, 120),
      });
    }
  }
  return findings;
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  JS_TS_EXTENSIONS,
  isTestFile,
  scanSilentFailures,
  scanDebugLeftovers,
  stripCommentsKeepStrings,
};
