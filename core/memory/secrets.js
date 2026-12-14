'use strict';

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
    regex: /(-----BEGIN (?:(?:RSA|OPENSSH|EC|DSA)\s+)?PRIVATE KEY-----|-----BEGIN (?:RSA|OPENSSH|EC|PRIVATE) KEY-----)/g,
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

function findPotentialSecrets(text) {
  if (!text || typeof text !== 'string') {
    return [];
  }
  const findings = [];
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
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

const MULTILINE_PRIVATE_KEY_RE =
  /-----BEGIN (?:(?:RSA|OPENSSH|EC|DSA|ENCRYPTED|PGP)\s+)?PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END (?:(?:RSA|OPENSSH|EC|DSA|ENCRYPTED|PGP)\s+)?PRIVATE KEY(?: BLOCK)?-----|$)/g;

function redactPotentialSecrets(text) {
  if (!text || typeof text !== 'string') {
    return '';
  }
  let output = text.replace(MULTILINE_PRIVATE_KEY_RE, '[REDACTED:private_key]');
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
  redactPotentialSecrets,
  redactAndTruncate,
};
