'use strict';

const COMPLETE_PEM_PRIVATE_KEY_RE =
  /-----BEGIN (?:(?:RSA|OPENSSH|EC|DSA|ENCRYPTED|PGP)\s+)?PRIVATE KEY(?:\s+BLOCK)?-----[\s\S]*?-----END (?:(?:RSA|OPENSSH|EC|DSA|ENCRYPTED|PGP)\s+)?PRIVATE KEY(?:\s+BLOCK)?-----/g;

const UNCLOSED_PEM_PRIVATE_KEY_RE =
  /-----BEGIN (?:(?:RSA|OPENSSH|EC|DSA|ENCRYPTED|PGP)\s+)?PRIVATE KEY(?:\s+BLOCK)?-----(?:(?:\r?\n(?:Proc-Type|DEK-Info|Version|Comment|Hash):[^\r\n]*)+(?:\r?\n[ \t]*)?)?(?:\r?\n[A-Za-z0-9+/=]{16,}[ \t]*(?=\r?\n|$))*/g;

const MULTILINE_YAML_SECRET_RE =
  /^([ \t]*(?:[A-Za-z0-9_-]*_)?(?:api_key|apikey|secret|token|password|passwd|private_key)['"]?\s*:\s*[|>](?:[+-]?\d+|\d+[+-]?|[+-])?[ \t]*\r?\n)((?:[ \t]+\S[^\r\n]*(?:\r?\n|$))+)/gim;

const REDACTED_MARKER_RE = /\[REDACTED:[a-z0-9_]+\]/i;

const SECRET_RULES = [
  {
    kind: 'anthropic_key',
    regex: /(?:^|[^A-Za-z0-9_])(sk-ant-[A-Za-z0-9_-]{12,})/g,
    group: 1,
  },
  {
    kind: 'openai_key',
    regex: /(?:^|[^A-Za-z0-9_])(sk-(?:proj-[A-Za-z0-9_-]{20,}|(?!ant-)[A-Za-z0-9]{20,}))/g,
    group: 1,
  },
  {
    kind: 'github_token',
    regex: /(?:^|[^A-Za-z0-9_])(ghp_[A-Za-z0-9]{16,})/g,
    group: 1,
  },
  {
    kind: 'github_pat',
    regex: /(?:^|[^A-Za-z0-9_])(github_pat_[A-Za-z0-9_]{20,})/g,
    group: 1,
  },
  {
    kind: 'aws_access_key',
    regex: /(?:^|[^A-Za-z0-9_])(AKIA[0-9A-Z]{16})(?![0-9A-Z])/g,
    group: 1,
  },
  {
    kind: 'google_api_key',
    regex: /(?:^|[^A-Za-z0-9_])(AIza[0-9A-Za-z_-]{35})/g,
    group: 1,
  },
  {
    kind: 'private_key',
    regex: /(-----BEGIN (?:(?:RSA|OPENSSH|EC|DSA|ENCRYPTED|PGP)\s+)?PRIVATE KEY(?:\s+BLOCK)?-----|-----BEGIN (?:RSA|OPENSSH|EC|PRIVATE) KEY-----)/g,
    group: 1,
  },
  {
    kind: 'bearer_token',
    regex: /\b(Bearer [A-Za-z0-9._-]{24,})/g,
    group: 1,
  },
  {
    kind: 'jwt_token',
    regex: /(?:^|[^A-Za-z0-9_-])(eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})(?![A-Za-z0-9_-])/g,
    group: 1,
  },
  {
    kind: 'slack_token',
    regex: /(?:^|[^A-Za-z0-9_-])(xox[baprs]-[A-Za-z0-9-]{10,})/g,
    group: 1,
  },
  {
    kind: 'generic_secret',
    regex: /(?:^|[^A-Za-z0-9_])(?:[A-Za-z0-9_-]*_)?(?:api_key|apikey|secret|token|password|passwd|private_key)['"]?\s*[:=]\s*['"]?([A-Za-z0-9_\/+=-]{16,})['"]?/gi,
    group: 1,
    validate: (token) => !isPlaceholderSecret(token),
  },
];

function isPlaceholderSecret(token) {
  const val = String(token || '').trim();
  if (!val) return true;
  if (/placeholder|example|changeme|change[_-]?me|replace[_-]?me|dummy|sample/i.test(val)) {
    return true;
  }
  if (/your[_-]?(?:api[_-]?)?(?:key|secret|token|password|passwd)|[_-]here$/i.test(val)) {
    return true;
  }
  if (/x{4,}/i.test(val) || /^(.)\1{7,}$/i.test(val)) {
    return true;
  }
  return false;
}

function maskSecret(secret) {
  if (secret.startsWith('-----BEGIN')) {
    return '-----BEGIN ... KEY-----';
  }
  if (secret.startsWith('Bearer ')) {
    const token = secret.slice(7);
    return `Bearer ${token.slice(0, 4)}...${token.slice(-4)}`;
  }
  if (secret.length <= 10) {
    return `${secret.slice(0, 4)}****`;
  }
  return `${secret.slice(0, 6)}...${secret.slice(-4)}`;
}

function lineNumberAt(text, offset) {
  let line = 1;
  for (let i = 0; i < offset && i < text.length; i += 1) {
    if (text[i] === '\n') line += 1;
  }
  return line;
}

function isNonPlaceholderBlock(blockBody) {
  const tokens = String(blockBody || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const joined = tokens.join('');
  if (joined.length < 16) return false;
  return !tokens.every((tok) => isPlaceholderSecret(tok));
}

function findPotentialSecrets(text) {
  if (!text || typeof text !== 'string') {
    return [];
  }
  const findings = [];
  const coveredLines = new Set();

  // 1. Multi-line PEM private key blocks (complete or truncated)
  for (const re of [COMPLETE_PEM_PRIVATE_KEY_RE, UNCLOSED_PEM_PRIVATE_KEY_RE]) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(text)) !== null) {
      const startLine = lineNumberAt(text, match.index);
      if (coveredLines.has(startLine)) continue;
      const lineSpan = match[0].split(/\r?\n/).length;
      for (let ln = startLine; ln < startLine + lineSpan; ln += 1) {
        coveredLines.add(ln);
      }
      findings.push({
        kind: 'private_key',
        line: startLine,
        preview: '-----BEGIN ... KEY-----',
      });
    }
  }

  // 2. Multi-line YAML secret blocks (e.g., `api_key: |\n  <secret>`)
  MULTILINE_YAML_SECRET_RE.lastIndex = 0;
  let yamlMatch;
  while ((yamlMatch = MULTILINE_YAML_SECRET_RE.exec(text)) !== null) {
    const blockBody = yamlMatch[2];
    if (!isNonPlaceholderBlock(blockBody)) continue;
    const startLine = lineNumberAt(text, yamlMatch.index);
    if (coveredLines.has(startLine)) continue;
    const lineSpan = yamlMatch[0].split(/\r?\n/).length;
    for (let ln = startLine; ln < startLine + lineSpan; ln += 1) {
      coveredLines.add(ln);
    }
    findings.push({
      kind: 'generic_secret',
      line: startLine,
      preview: maskSecret(blockBody.trim()),
    });
  }

  // 3. Single-line rules
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (coveredLines.has(i + 1)) continue;
    const lineText = lines[i];
    const specificRanges = [];
    for (const rule of SECRET_RULES) {
      rule.regex.lastIndex = 0;
      let match;
      while ((match = rule.regex.exec(lineText)) !== null) {
        const token = match[rule.group];
        if (!token || (rule.validate && !rule.validate(token))) {
          continue;
        }
        const capStart = match.index + match[0].lastIndexOf(token);
        const capEnd = capStart + token.length;
        if (rule.kind === 'generic_secret') {
          const overlapsSpecific = specificRanges.some(([s, e]) => capStart < e && capEnd > s);
          if (overlapsSpecific) continue;
        } else {
          specificRanges.push([capStart, capEnd]);
        }
        findings.push({
          kind: rule.kind,
          line: i + 1,
          preview: maskSecret(token),
        });
      }
    }
  }
  return findings;
}

function redactPotentialSecrets(text) {
  if (!text || typeof text !== 'string') {
    return '';
  }
  let output = text;

  // 1. Redact multi-line private key blocks (complete first, then truncated/unclosed)
  COMPLETE_PEM_PRIVATE_KEY_RE.lastIndex = 0;
  output = output.replace(COMPLETE_PEM_PRIVATE_KEY_RE, '[REDACTED:private_key]');

  UNCLOSED_PEM_PRIVATE_KEY_RE.lastIndex = 0;
  output = output.replace(UNCLOSED_PEM_PRIVATE_KEY_RE, '[REDACTED:private_key]');

  // 2. Redact multi-line YAML secret blocks while keeping trailing newline & subsequent non-indented lines
  MULTILINE_YAML_SECRET_RE.lastIndex = 0;
  output = output.replace(MULTILINE_YAML_SECRET_RE, (full, headerLine, blockBody) => {
    if (!isNonPlaceholderBlock(blockBody)) {
      return full;
    }
    const endsWithNewline = /\r?\n$/.test(blockBody);
    return `${headerLine}  [REDACTED:generic_secret]${endsWithNewline ? '\n' : ''}`;
  });

  // 3. Redact single-line secret rules
  for (const rule of SECRET_RULES) {
    rule.regex.lastIndex = 0;
    output = output.replace(rule.regex, (full, captured) => {
      if (!captured || (rule.validate && !rule.validate(captured))) {
        return full;
      }
      const idx = full.lastIndexOf(captured);
      if (idx === -1) return full;
      return `${full.slice(0, idx)}[REDACTED:${rule.kind}]${full.slice(idx + captured.length)}`;
    });
  }
  return output;
}

/**
 * Recursively redact secrets in strings, arrays, and plain objects without mutating the input.
 */
function redactSecretsInValue(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactPotentialSecrets(value);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => redactSecretsInValue(item, seen));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = redactSecretsInValue(v, seen);
  }
  return out;
}

function findSecretsInValue(value, seen = new WeakSet()) {
  const findings = [];
  function walk(node) {
    if (typeof node === 'string') {
      if (node.length > 0) {
        findings.push(...findPotentialSecrets(node));
      }
      return;
    }
    if (!node || typeof node !== 'object') {
      return;
    }
    if (seen.has(node)) {
      return;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) {
        walk(item);
      }
      return;
    }
    for (const val of Object.values(node)) {
      walk(val);
    }
  }
  walk(value);
  return findings;
}

function hasRedactedSecretMarkerInValue(value, seen = new WeakSet()) {
  if (typeof value === 'string') {
    return hasRedactedSecretMarker(value);
  }
  if (!value || typeof value !== 'object') {
    return false;
  }
  if (seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some((item) => hasRedactedSecretMarkerInValue(item, seen));
  }
  for (const val of Object.values(value)) {
    if (hasRedactedSecretMarkerInValue(val, seen)) {
      return true;
    }
  }
  return false;
}

function hasRedactedSecretMarker(text) {
  return REDACTED_MARKER_RE.test(String(text || ''));
}

function redactAndTruncate(text, maxChars = 0, suffix = '...') {
  const redacted = redactPotentialSecrets(String(text || ''));
  if (!Number.isFinite(maxChars) || maxChars <= 0 || redacted.length <= maxChars) {
    return redacted;
  }
  const tail = String(suffix || '');
  if (maxChars <= tail.length) {
    return redacted.slice(0, maxChars);
  }
  return `${redacted.slice(0, maxChars - tail.length)}${tail}`;
}

module.exports = {
  findPotentialSecrets,
  findSecretsInValue,
  redactPotentialSecrets,
  redactSecretsInValue,
  hasRedactedSecretMarker,
  hasRedactedSecretMarkerInValue,
  redactAndTruncate,
};
