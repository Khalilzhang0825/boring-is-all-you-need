'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { resolveHomeDir, resolveDataDir, tryParseJson } = require('../../memory/paths');

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'into', 'only',
  'need', 'use', 'used', 'using', 'when', 'help', 'please', 'make', 'want',
  'you', 'your', 'are', 'can', 'not', 'how', 'what', 'why', 'file', 'code',
  'all', 'any', 'but', 'has', 'have', 'had', 'was', 'were', 'will', 'would',
]);

// Bilingual term expansion so Chinese prompts match English skill tags and vice versa.
const ZH_TO_EN_SYNONYMS = [
  { patterns: ['去ai', '去除ai', 'ai味', '去味', '人味', '拟人'], tokens: ['de-ai', 'humanize', 'prose'] },
  { patterns: ['润色', '精修', '修饰', '改写', '重写'], tokens: ['prose', 'writing', 'rewrite', 'recreate', 'refactor', 'humanize', 'de-ai'] },
  { patterns: ['文章', '写作', '散文', '文案', '文风', '文字', '文笔'], tokens: ['writing', 'prose', 'write', 'voice'] },
  { patterns: ['小说', '故事'], tokens: ['story', 'fiction', 'narrative'] },
  { patterns: ['评审', '审稿', '诊断', '校对', '审查'], tokens: ['review', 'diagnose', 'audit'] },
  { patterns: ['浏览器', '网页', '网站', '截图', '表单', '点击'], tokens: ['browser', 'web', 'screenshot', 'playwright'] },
  { patterns: ['测试', '单测'], tokens: ['test', 'testing', 'tdd'] },
  { patterns: ['调试', '排查', '排错'], tokens: ['debug', 'debugging'] },
  { patterns: ['安全', '密钥', '漏洞'], tokens: ['security', 'audit'] },
  { patterns: ['重构'], tokens: ['refactor'] },
  { patterns: ['架构', '规划', '设计', '方案'], tokens: ['architecture', 'design', 'plan'] },
  { patterns: ['文档'], tokens: ['docs', 'documentation', 'markdown'] },
];

const EN_TO_ZH_SYNONYMS = {
  'de-ai': ['去ai', '去除ai', 'ai味', '拟人'],
  humanize: ['人味', '拟人', '润色'],
  prose: ['文章', '散文', '润色', '文字'],
  writing: ['写作', '文章', '文案', '润色'],
  rewrite: ['改写', '重写', '润色'],
  review: ['审查', '评审', '审稿'],
  browser: ['浏览器', '网页', '截图'],
  test: ['测试', '单测'],
  testing: ['测试', '单测'],
  debug: ['调试', '排查'],
  security: ['安全', '审计'],
  refactor: ['重构'],
};

function splitCsvTags(raw) {
  return String(raw || '')
    .split(',')
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

function unquoteYaml(val) {
  const trimmed = String(val || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Parse YAML frontmatter from a SKILL.md string without external dependencies.
 */
function parseSkillFrontmatter(markdownText) {
  const match = String(markdownText || '').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return null;
  }

  const lines = match[1].split(/\r?\n/);
  const data = { name: '', description: '', keywords: [], tags: [] };
  let activeListKey = null;
  let blockKey = null;
  let blockLines = [];

  function flushBlock() {
    if (blockKey && blockLines.length > 0) {
      data[blockKey] = blockLines.join(' ').trim();
    }
    blockKey = null;
    blockLines = [];
  }

  for (const line of lines) {
    if (blockKey) {
      if (/^\s+/.test(line) || line.trim() === '') {
        if (line.trim()) {
          blockLines.push(line.trim());
        }
        continue;
      }
      flushBlock();
    }

    if (activeListKey) {
      const listMatch = line.match(/^\s*-\s+(.+)$/);
      if (listMatch) {
        data[activeListKey].push(unquoteYaml(listMatch[1]).toLowerCase());
        continue;
      }
      activeListKey = null;
    }

    const kvMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) {
      continue;
    }

    const key = kvMatch[1].toLowerCase();
    const rawVal = kvMatch[2].trim();

    if (key === 'name') {
      data.name = unquoteYaml(rawVal);
    } else if (key === 'description') {
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        blockKey = 'description';
        blockLines = [];
      } else {
        data.description = unquoteYaml(rawVal);
      }
    } else if (key === 'keywords' || key === 'tags') {
      if (!rawVal) {
        activeListKey = key;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        data[key] = rawVal
          .slice(1, -1)
          .split(',')
          .map((item) => unquoteYaml(item).toLowerCase())
          .filter(Boolean);
      } else {
        data[key] = splitCsvTags(unquoteYaml(rawVal));
      }
    }
  }
  flushBlock();

  if (!data.name) {
    return null;
  }
  return data;
}

/**
 * Parse a Markdown skill vault INDEX.md table:
 * | Name | Keywords | Scene Tags | Source | Path |
 */
function parseVaultIndex(markdownText) {
  const lines = String(markdownText || '').split(/\r?\n/);
  const skills = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('|') || !trimmed.endsWith('|')) {
      continue;
    }
    const cells = trimmed
      .slice(1, -1)
      .split('|')
      .map((cell) => cell.trim());
    if (cells.length < 3) {
      continue;
    }
    const [name, keywordsRaw, tagsRaw, source = '', skillPath = ''] = cells;
    if (!name || name.toLowerCase() === 'name' || /^:?-+:?$/.test(name)) {
      continue;
    }
    skills.push({
      name,
      keywords: splitCsvTags(keywordsRaw),
      tags: splitCsvTags(tagsRaw),
      description: '',
      source,
      path: skillPath,
      origin: 'vault',
    });
  }

  return skills;
}

function readVaultIndex(env = process.env) {
  if (env && env.HARNESS_SKILL_VAULT_INDEX === 'off') {
    return [];
  }
  const indexPath = (env && env.HARNESS_SKILL_VAULT_INDEX)
    || path.join(resolveHomeDir(env), '.agents', 'skill-vault', 'INDEX.md');

  let content;
  try {
    content = fs.readFileSync(indexPath, 'utf8');
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      return [];
    }
    throw new Error(`Failed to read skill vault index ${indexPath}: ${err.message}`, { cause: err });
  }
  return parseVaultIndex(content);
}

function readSkillsDirectory(dirPath, originLabel) {
  if (!dirPath) {
    return [];
  }
  let entries;
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return [];
    }
    throw new Error(`Failed to read skills directory ${dirPath}: ${err.message}`, { cause: err });
  }

  const results = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) {
      continue;
    }
    const skillMdPath = path.join(dirPath, entry.name, 'SKILL.md');
    let content;
    try {
      content = fs.readFileSync(skillMdPath, 'utf8');
    } catch (err) {
      if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR' || err.code === 'EISDIR' || err.code === 'EACCES')) {
        continue;
      }
      throw new Error(`Failed to read skill file ${skillMdPath}: ${err.message}`, { cause: err });
    }

    const parsed = parseSkillFrontmatter(content.slice(0, 8192));
    if (!parsed) {
      continue;
    }
    results.push({
      name: parsed.name || entry.name,
      keywords: parsed.keywords,
      tags: parsed.tags,
      description: parsed.description || '',
      source: originLabel,
      path: skillMdPath,
      origin: originLabel,
    });
  }
  return results;
}

function mergeSkillEntry(targetMap, incoming) {
  const key = incoming.name.toLowerCase();
  const existing = targetMap.get(key);
  if (!existing) {
    targetMap.set(key, {
      ...incoming,
      keywords: incoming.keywords.slice(),
      tags: incoming.tags.slice(),
    });
    return;
  }

  const mergedKeywords = Array.from(new Set([...existing.keywords, ...incoming.keywords]));
  const mergedTags = Array.from(new Set([...existing.tags, ...incoming.tags]));
  targetMap.set(key, {
    ...existing,
    ...incoming,
    keywords: mergedKeywords,
    tags: mergedTags,
    description: incoming.description || existing.description,
  });
}

/**
 * Load skill metadata from Vault INDEX.md + ~/.claude/skills + ~/.agents/skills + workspace .agents/skills.
 */
function loadAvailableSkills(options = {}) {
  const env = options.env || process.env;
  const cwd = options.cwd || process.cwd();
  const map = new Map();

  for (const entry of readVaultIndex(env)) {
    mergeSkillEntry(map, entry);
  }

  const homeDir = resolveHomeDir(env);
  const globalSkillsDir = env.HARNESS_GLOBAL_SKILLS_DIR === 'off'
    ? ''
    : (env.HARNESS_GLOBAL_SKILLS_DIR || path.join(homeDir, '.agents', 'skills'));
  const claudeSkillsDir = (env.HARNESS_GLOBAL_SKILLS_DIR === 'off' || env.HARNESS_CLAUDE_SKILLS_DIR === 'off')
    ? ''
    : (env.HARNESS_CLAUDE_SKILLS_DIR || path.join(homeDir, '.claude', 'skills'));
  const workspaceSkillsDir = path.join(cwd, '.agents', 'skills');

  const scannedDirs = new Set();
  const sources = [
    { dir: claudeSkillsDir, origin: 'claude' },
    { dir: globalSkillsDir, origin: 'global' },
    { dir: workspaceSkillsDir, origin: 'workspace' },
  ];

  for (const { dir, origin } of sources) {
    if (!dir) {
      continue;
    }
    const resolved = path.resolve(dir);
    if (scannedDirs.has(resolved)) {
      continue;
    }
    scannedDirs.add(resolved);
    for (const entry of readSkillsDirectory(dir, origin)) {
      mergeSkillEntry(map, entry);
    }
  }

  return Array.from(map.values());
}

function loadEvolveSkillSynonyms(env = process.env) {
  if (env && env.HARNESS_EVOLVE_OVERRIDES === 'off') {
    return [];
  }
  const overridesPath = path.join(resolveDataDir(env), 'evolve', 'overrides.json');
  if (!fs.existsSync(overridesPath)) {
    return [];
  }
  const parsed = tryParseJson(fs.readFileSync(overridesPath, 'utf8'));
  if (!parsed.ok || !parsed.value || !Array.isArray(parsed.value.skillSynonyms)) {
    return [];
  }
  return parsed.value.skillSynonyms.filter(
    (item) => item && Array.isArray(item.patterns) && Array.isArray(item.tokens)
  );
}

/**
 * Extract direct ASCII/CJK signals plus bilingual & promoted Governed RSI synonyms from a prompt.
 */
function extractQuerySignals(prompt, env = process.env) {
  const text = String(prompt || '').slice(0, 2000).toLowerCase();
  const directAscii = new Set();
  const expandedAscii = new Set();
  const cjkTerms = new Set();

  if (!text.trim()) {
    return { directAscii, expandedAscii, cjkTerms };
  }

  const asciiMatches = text.match(/[a-z0-9][a-z0-9._-]*/g) || [];
  for (const token of asciiMatches) {
    if (!STOPWORDS.has(token)) {
      directAscii.add(token);
      if (Object.prototype.hasOwnProperty.call(EN_TO_ZH_SYNONYMS, token)) {
        for (const zh of EN_TO_ZH_SYNONYMS[token]) {
          cjkTerms.add(zh);
        }
      }
    }
    if (token.includes('-') || token.includes('_')) {
      for (const part of token.split(/[-_]+/)) {
        if (part.length >= 3 && !STOPWORDS.has(part)) {
          directAscii.add(part);
        }
      }
    }
  }

  const cjkRuns = text.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length >= 2) {
      cjkTerms.add(run);
      for (let i = 0; i <= run.length - 2; i += 1) {
        cjkTerms.add(run.slice(i, i + 2));
      }
    }
  }

  // Strip spaces so "去除 AI 味" and "去除AI味" match uniformly.
  const compactText = text.replace(/\s+/g, '');
  const synonymRules = [...ZH_TO_EN_SYNONYMS, ...loadEvolveSkillSynonyms(env)];
  for (const rule of synonymRules) {
    if (rule.patterns.some((pat) => {
      const normalizedPat = String(pat || '').toLowerCase().replace(/\s+/g, '');
      return normalizedPat && compactText.includes(normalizedPat);
    })) {
      for (const tok of rule.tokens) {
        expandedAscii.add(String(tok || '').toLowerCase());
      }
    }
  }

  return { directAscii, expandedAscii, cjkTerms };
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordMatch(haystack, token) {
  if (!haystack || token.length < 3) {
    return false;
  }
  const suffix = token.length >= 4 ? '(?:s|es|ed|ing)?' : '';
  const regex = new RegExp(`(^|[^a-z0-9-])${escapeRegExp(token)}${suffix}([^a-z0-9-]|$)`, 'i');
  return regex.test(haystack);
}

/**
 * Score a single skill entry against extracted query signals.
 */
function scoreSkill(skill, signals) {
  let score = 0;
  const nameLower = skill.name.toLowerCase();
  const { directAscii, expandedAscii, cjkTerms } = signals;

  if (directAscii.has(nameLower)) {
    score += 10;
  } else if (expandedAscii.has(nameLower)) {
    score += 6;
  } else {
    for (const part of nameLower.split(/[-_]+/)) {
      if (part.length < 3 || STOPWORDS.has(part)) {
        continue;
      }
      if (directAscii.has(part)) {
        score += 5;
      } else if (expandedAscii.has(part)) {
        score += 4;
      }
    }
  }

  const labelSet = new Set([...skill.keywords, ...skill.tags]);
  for (const label of labelSet) {
    if (directAscii.has(label)) {
      score += 6;
      continue;
    }
    if (expandedAscii.has(label)) {
      score += 4;
      continue;
    }

    let matched = false;
    if (label.length >= 4) {
      for (const tok of directAscii) {
        if (tok.length >= 4 && (label.includes(tok) || tok.includes(label))) {
          score += 3;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      for (const term of cjkTerms) {
        if (label.includes(term)) {
          score += 5;
          break;
        }
      }
    }
  }

  const descLower = (skill.description || '').toLowerCase();
  if (descLower) {
    for (const tok of directAscii) {
      if (hasWordMatch(descLower, tok)) {
        score += 2;
      }
    }
    for (const tok of expandedAscii) {
      if (!directAscii.has(tok) && hasWordMatch(descLower, tok)) {
        score += 1;
      }
    }
    for (const term of cjkTerms) {
      if (term.length >= 2 && descLower.includes(term)) {
        score += 3;
      }
    }
  }

  return score;
}

function formatSkillHint(matches) {
  if (!Array.isArray(matches) || matches.length === 0) {
    return '';
  }
  const summaryList = matches
    .map((skill) => {
      const displayTags = skill.tags.length > 0
        ? skill.tags
        : (skill.keywords.length > 0 ? skill.keywords.slice(0, 3) : [skill.origin || 'skill']);
      return `${skill.name} (${displayTags.join(', ')})`;
    })
    .join(', ');
  return `[SkillHint] Relevant skills in Vault/Workspace: ${summaryList} — load only if needed.`;
}

/**
 * Rank and return up to 1 high-confidence relevant skill by default (<50ms).
 */
function routeSkills(prompt, options = {}) {
  const env = options.env || process.env;
  const envMax = Number(env && env.HARNESS_SKILL_HINT_MAX);
  const defaultMax = Number.isFinite(envMax) && envMax > 0 ? Math.floor(envMax) : 1;
  const maxResults = Number.isFinite(options.maxResults) ? options.maxResults : defaultMax;
  const minScore = Number.isFinite(options.minScore) ? options.minScore : 6;
  const trimmed = String(prompt || '').trim();
  if (!trimmed) {
    return { matches: [], formatted: '' };
  }

  const skills = Array.isArray(options.skills) ? options.skills : loadAvailableSkills(options);
  if (skills.length === 0) {
    return { matches: [], formatted: '' };
  }

  const signals = extractQuerySignals(trimmed, options.env || process.env);
  const scored = [];
  for (const skill of skills) {
    const score = scoreSkill(skill, signals);
    if (score >= minScore) {
      scored.push({ ...skill, score });
    }
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    if (a.name.length !== b.name.length) {
      return a.name.length - b.name.length;
    }
    return a.name.localeCompare(b.name);
  });

  const matches = scored.slice(0, maxResults);
  return {
    matches,
    formatted: formatSkillHint(matches),
  };
}

module.exports = {
  parseSkillFrontmatter,
  parseVaultIndex,
  loadAvailableSkills,
  extractQuerySignals,
  scoreSkill,
  formatSkillHint,
  routeSkills,
};
