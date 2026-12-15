'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  resolveDataDir,
  resolveProjectIdentity,
  tryParseJson,
} = require('./paths');
const { isPrivateWorkspace, resolveStoredProjectRoot } = require('./private-workspace');
const {
  listMemoryEntries,
  getProjectEntriesDir,
  parseEntryFile,
} = require('./user-memory');

const PRECEDENCE_TIERS = [
  'current-turn',
  'repo-truth',
  'project-memory',
  'user-memory',
];

const EXPLICIT_USER_PATTERNS = [
  /(?:全局|跨项目|所有项目|所有仓库|以后都|以后默认|始终默认|永远用)/,
  /\b(?:globally|global\s+preference|across\s+all\s+(?:projects|repos)|in\s+all\s+repos|always\s+default|from\s+now\s+on\s+always|default\s+package\s+manager)\b/i,
];

const EXPLICIT_PROJECT_PATTERNS = [
  /(?:仅本项目|仅当前项目|在这个项目|这个仓库里|本仓库|当前仓库)/,
  /\b(?:in\s+this\s+(?:repo|project)|this\s+(?:repo|project)\s+only|project-specific|repo-specific)\b/i,
];

const DEVELOPER_OWNERSHIP_PATTERNS = [
  /(?:我习惯|我喜欢|我偏好|我的风格|请用中文|请用英文|回答尽量|先给结论|回复风格|个人偏好|通用经验|通用技巧)/,
  /\b(?:i\s+prefer|my\s+preference|my\s+style|reply\s+in|answer\s+concisely|concise\s+summaries|bullet-free|general\s+tip|personal\s+workflow|developer\s+profile)\b/i,
];

const REPO_OWNERSHIP_PATTERNS = [
  /(?:src\/|lib\/|app\/|api\/|docs\/|package\.json|tsconfig\.json|docker-compose|port\s+\d+|localhost:\d+|endpoint|webhook|schema|table\s+\w+|microservice|staging\.|production\.)/i,
  /(?:接口|数据库表|端口号|目录结构|构建脚本|部署地址|服务运行在|业务规则|领域约定)/,
];

const CONFLICT_TOPICS = [
  {
    topic: 'package-manager',
    values: [
      { value: 'pnpm', re: /\bpnpm\b/i },
      { value: 'yarn', re: /\byarn\b/i },
      { value: 'bun', re: /\bbun\b/i },
      { value: 'npm', re: /\bnpm\b/i },
    ],
  },
  {
    topic: 'test-runner',
    values: [
      { value: 'vitest', re: /\bvitest\b/i },
      { value: 'jest', re: /\bjest\b/i },
      { value: 'node:test', re: /\bnode:test\b|\bnode\s+--test\b/i },
      { value: 'pytest', re: /\bpytest\b/i },
      { value: 'mocha', re: /\bmocha\b/i },
    ],
  },
  {
    topic: 'reply-language',
    values: [
      { value: 'zh-CN', re: /(?:用中文|中文回复|中文回答|\bchinese\b|\bzh-cn\b)/i },
      { value: 'en', re: /(?:用英文|英文回复|英文回答|\benglish\b)/i },
    ],
  },
  {
    topic: 'quote-style',
    values: [
      { value: 'single', re: /(?:单引号|\bsingle\s+quotes?\b)/i },
      { value: 'double', re: /(?:双引号|\bdouble\s+quotes?\b)/i },
    ],
  },
  {
    topic: 'runtime-language',
    values: [
      { value: 'typescript', re: /\btypescript\b/i },
      { value: 'python', re: /\bpython(?:\s*3)?\b/i },
      { value: 'go', re: /\bgolang\b|\bgo\s+1\.\d+\b/i },
      { value: 'rust', re: /\brust\b|\bcargo\b/i },
      { value: 'javascript', re: /\bjavascript\b/i },
    ],
  },
  {
    topic: 'indent-style',
    values: [
      { value: 'tabs', re: /(?:\buse\s+tabs\b|\btab\s+indentation\b|缩进.*制表符)/i },
      { value: '2-spaces', re: /(?:\b2[- ]space\s+indent|\b2\s+spaces?\b|2\s*空格)/i },
      { value: '4-spaces', re: /(?:\b4[- ]space\s+indent|\b4\s+spaces?\b|4\s*空格)/i },
    ],
  },
  {
    topic: 'semicolons',
    values: [
      { value: 'no-semicolons', re: /(?:\bno\s+semicolons?\b|\bomit\s+semicolons?\b|不加分号|不用分号)/i },
      { value: 'semicolons', re: /(?:\buse\s+semicolons?\b|\brequire\s+semicolons?\b|\balways\s+semicolons?\b|使用分号)/i },
    ],
  },
];

const MAX_REPO_TRUTH_DOC_BYTES = 16 * 1024;
const REPO_TRUTH_DOC_FILES = [
  { relPath: 'AGENTS.md', source: 'AGENTS.md' },
  { relPath: 'CLAUDE.md', source: 'CLAUDE.md' },
  { relPath: path.join('docs', 'SPEC.md'), source: 'docs/SPEC.md' },
];

function readBoundedUtf8(filePath, maxBytes = MAX_REPO_TRUTH_DOC_BYTES) {
  let fd = null;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) return '';
    const toRead = Math.min(stat.size, maxBytes);
    const buf = Buffer.alloc(toRead);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, toRead, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch (err) {
    if (process.env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:classify] bounded doc read skipped (${filePath}): ${err && err.message ? err.message : String(err)}\n`);
    }
    return '';
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // intentional: fd already closed or invalid during cleanup
      }
    }
  }
}

function stripNegatedDirectives(text) {
  return String(text || '')
    .replace(/\b(?:do\s+not|don't|never|avoid|forbid|disallow)\s+(?:use|using|run|running|prefer|install|commit)\s+[A-Za-z0-9_.:/-]+/gi, ' ')
    .replace(/(?:不要|禁止|切勿|别)(?:使用|用|运行)[A-Za-z0-9_.:/-]+/g, ' ');
}

function computePromotionCandidateKey(text) {
  const normalized = String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (!normalized) return '';
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function extractConflictSignals(text, explicitConflictKey = '') {
  const raw = String(text || '');
  const signals = [];
  for (const def of CONFLICT_TOPICS) {
    for (const candidate of def.values) {
      if (candidate.re.test(raw)) {
        signals.push({ topic: def.topic, value: candidate.value });
        break;
      }
    }
  }
  if (explicitConflictKey && !signals.some((s) => s.topic === explicitConflictKey)) {
    signals.push({ topic: explicitConflictKey, value: raw.trim().slice(0, 120) });
  }
  return signals;
}

function classifyMemoryScope(input = {}) {
  const item = typeof input === 'string' ? { text: input } : (input || {});
  const combined = [item.title || '', item.body || '', item.text || '', item.content || '']
    .filter(Boolean)
    .join('\n')
    .trim();
  const explicitScope = String(item.scope || '').trim().toLowerCase();
  const signals = extractConflictSignals(combined, item.conflictKey || '');
  const primaryConflictKey = item.conflictKey || (signals[0] ? signals[0].topic : '');
  const candidateKey = computePromotionCandidateKey(combined);

  // Step 1: Explicit scope flag or explicit scope cue in text
  if (explicitScope === 'user' || explicitScope === 'global') {
    return {
      scope: 'user',
      step: 1,
      ambiguous: false,
      reason: 'explicit-scope-flag',
      category: item.category || 'preference',
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }
  if (explicitScope === 'project') {
    return {
      scope: 'project',
      step: 1,
      ambiguous: false,
      reason: 'explicit-scope-flag',
      category: item.category || 'fact',
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }
  if (EXPLICIT_PROJECT_PATTERNS.some((re) => re.test(combined))) {
    return {
      scope: 'project',
      step: 1,
      ambiguous: false,
      reason: 'explicit-project-cue',
      category: item.category || 'rule',
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }
  if (EXPLICIT_USER_PATTERNS.some((re) => re.test(combined))) {
    return {
      scope: 'user',
      step: 1,
      ambiguous: false,
      reason: 'explicit-user-cue',
      category: item.category || 'preference',
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }

  // Step 2: Ownership attribution ("about the developer" vs "about this repository")
  const explicitCategory = String(item.category || '').trim().toLowerCase();
  if (explicitCategory === 'profile' || explicitCategory === 'preference' || explicitCategory === 'tip') {
    return {
      scope: 'user',
      step: 2,
      ambiguous: false,
      reason: `developer-category:${explicitCategory}`,
      category: explicitCategory,
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }
  const hasRepoSignal = REPO_OWNERSHIP_PATTERNS.some((re) => re.test(combined));
  const hasDevSignal = DEVELOPER_OWNERSHIP_PATTERNS.some((re) => re.test(combined));

  const section = String(item.section || '').trim().toLowerCase();
  if (section) {
    if (section.includes('rollout') || section.includes("what's in memory") || section.includes('project')) {
      return {
        scope: 'project',
        step: 2,
        ambiguous: false,
        reason: 'section-project-ownership',
        category: item.category || 'fact',
        conflictKey: primaryConflictKey,
        promotionCandidateKey: candidateKey,
      };
    }
    if (
      !hasRepoSignal &&
      /(?:user\s*profile|user\s*preferences|general\s*tips|personal\s*preferences|developer\s*profile|preferences|tips)/i.test(section)
    ) {
      return {
        scope: 'user',
        step: 2,
        ambiguous: false,
        reason: 'section-user-ownership',
        category: item.category || (section.includes('profile') ? 'profile' : (section.includes('tip') ? 'tip' : 'preference')),
        conflictKey: primaryConflictKey,
        promotionCandidateKey: candidateKey,
      };
    }
  }

  if (hasDevSignal && !hasRepoSignal) {
    return {
      scope: 'user',
      step: 2,
      ambiguous: false,
      reason: 'developer-ownership',
      category: item.category || 'preference',
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }
  if (hasRepoSignal && !hasDevSignal) {
    return {
      scope: 'project',
      step: 2,
      ambiguous: false,
      reason: 'repository-ownership',
      category: item.category || 'fact',
      conflictKey: primaryConflictKey,
      promotionCandidateKey: candidateKey,
    };
  }

  // Step 3: Ambiguous gray zone conservatively lands in Project Memory
  return {
    scope: 'project',
    step: 3,
    ambiguous: true,
    reason: 'gray-zone-conservative-project',
    category: item.category || 'fact',
    conflictKey: primaryConflictKey,
    promotionCandidateKey: candidateKey,
  };
}

function detectRepoTruth(projectRoot) {
  const truths = [];
  if (!projectRoot || !fs.existsSync(projectRoot)) {
    return truths;
  }

  // Lockfiles are authoritative for package-manager
  const lockfiles = [
    { file: 'pnpm-lock.yaml', value: 'pnpm' },
    { file: 'yarn.lock', value: 'yarn' },
    { file: 'bun.lockb', value: 'bun' },
    { file: 'bun.lock', value: 'bun' },
    { file: 'package-lock.json', value: 'npm' },
  ];
  for (const lf of lockfiles) {
    if (fs.existsSync(path.join(projectRoot, lf.file))) {
      truths.push({
        topic: 'package-manager',
        value: lf.value,
        source: lf.file,
      });
      break;
    }
  }

  const pkgPath = path.join(projectRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    const parsed = tryParseJson(fs.readFileSync(pkgPath, 'utf8'));
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      if (typeof parsed.value.packageManager === 'string' && !truths.some((t) => t.topic === 'package-manager')) {
        const pmMatch = /^(pnpm|yarn|npm|bun)(?:@|$)/i.exec(parsed.value.packageManager.trim());
        if (pmMatch) {
          truths.push({
            topic: 'package-manager',
            value: pmMatch[1].toLowerCase(),
            source: 'package.json#packageManager',
          });
        }
      }
      const testScript = parsed.value.scripts && typeof parsed.value.scripts.test === 'string'
        ? parsed.value.scripts.test
        : '';
      if (testScript) {
        const scriptSignals = extractConflictSignals(testScript);
        for (const sig of scriptSignals) {
          if (sig.topic === 'test-runner') {
            truths.push({ topic: sig.topic, value: sig.value, source: 'package.json#scripts.test' });
          }
        }
      }
    }
  }

  for (const doc of REPO_TRUTH_DOC_FILES) {
    const docPath = path.join(projectRoot, doc.relPath);
    if (!fs.existsSync(docPath)) continue;
    const raw = readBoundedUtf8(docPath, MAX_REPO_TRUTH_DOC_BYTES);
    if (!raw) continue;
    const docSignals = extractConflictSignals(stripNegatedDirectives(raw));
    for (const sig of docSignals) {
      if (!truths.some((t) => t.topic === sig.topic)) {
        truths.push({
          topic: sig.topic,
          value: sig.value,
          source: doc.source,
        });
      }
    }
  }

  return truths;
}

function collectTopicCandidates(tier, items) {
  const byTopic = new Map();
  // Prioritize Pinned Memory ahead of non-pinned entries (e.g. distill or codex-import) within the same tier
  const ordered = Array.isArray(items)
    ? [
        ...items.filter((it) => it && typeof it === 'object' && it.pinned),
        ...items.filter((it) => !(it && typeof it === 'object' && it.pinned)),
      ]
    : [];
  for (const item of ordered) {
    const text = typeof item === 'string'
      ? item
      : [item.title || '', item.body || '', item.text || ''].join('\n');
    const explicitKey = item && typeof item === 'object' ? (item.conflictKey || '') : '';
    const signals = extractConflictSignals(text, explicitKey);
    for (const sig of signals) {
      if (!byTopic.has(sig.topic)) {
        byTopic.set(sig.topic, {
          tier,
          value: sig.value,
          sourceId: item && typeof item === 'object' ? (item.id || item.source || tier) : tier,
          title: item && typeof item === 'object' ? (item.title || item.source || '') : '',
        });
      }
    }
  }
  return byTopic;
}

function resolveMemoryPrecedence({
  cwd = process.cwd(),
  currentTurnInstructions = '',
  repoTruth = null,
  projectMemories = null,
  userMemories = null,
  env = process.env,
} = {}) {
  const identity = resolveProjectIdentity(cwd);
  const effectiveRepoTruth = Array.isArray(repoTruth) ? repoTruth : detectRepoTruth(identity.projectRoot);
  const effectiveProject = Array.isArray(projectMemories)
    ? projectMemories
    : listMemoryEntries({ cwd, scope: 'project', status: 'active', env });
  const effectiveUser = Array.isArray(userMemories)
    ? userMemories
    : listMemoryEntries({ cwd, scope: 'user', status: 'active', env });

  const turnMap = currentTurnInstructions
    ? collectTopicCandidates('current-turn', [currentTurnInstructions])
    : new Map();

  const repoMap = new Map();
  for (const rt of effectiveRepoTruth) {
    if (rt && rt.topic && rt.value && !repoMap.has(rt.topic)) {
      repoMap.set(rt.topic, {
        tier: 'repo-truth',
        value: rt.value,
        sourceId: rt.source || 'repo-truth',
        title: rt.source || 'Repo Source-of-Truth',
      });
    }
  }

  const projectMap = collectTopicCandidates('project-memory', effectiveProject);
  const userMap = collectTopicCandidates('user-memory', effectiveUser);

  const allTopics = new Set([
    ...turnMap.keys(),
    ...repoMap.keys(),
    ...projectMap.keys(),
    ...userMap.keys(),
  ]);

  const orderedMaps = [
    ['current-turn', turnMap],
    ['repo-truth', repoMap],
    ['project-memory', projectMap],
    ['user-memory', userMap],
  ];

  const decisions = [];
  for (const topic of allTopics) {
    let winner = null;
    const overridden = [];
    for (const [tier, map] of orderedMaps) {
      if (!map.has(topic)) continue;
      const cand = map.get(topic);
      if (!winner) {
        winner = { tier, ...cand };
      } else if (cand.value !== winner.value) {
        overridden.push({ tier, value: cand.value, sourceId: cand.sourceId });
      }
    }
    if (winner) {
      decisions.push({
        topic,
        winner: winner.value,
        winnerTier: winner.tier,
        winnerSource: winner.sourceId,
        overridden,
      });
    }
  }

  return {
    precedenceOrder: PRECEDENCE_TIERS,
    projectHash: identity.projectHash,
    decisions,
  };
}

function enforcePinnedProtection(existingEntries = [], incomingEntries = []) {
  const existingById = new Map();
  const pinnedEntries = [];
  for (const entry of existingEntries) {
    if (!entry || !entry.id) continue;
    existingById.set(entry.id, entry);
    if (entry.pinned && entry.status !== 'archived' && entry.status !== 'forgotten') {
      pinnedEntries.push(entry);
    }
  }

  const protectedIds = [];
  const mergedById = new Map();

  // First seed all existing pinned entries so auto-distillation can never drop them.
  for (const pinned of pinnedEntries) {
    mergedById.set(pinned.id, { ...pinned });
  }

  for (const inc of incomingEntries) {
    if (!inc || typeof inc !== 'object') continue;
    const prev = inc.id ? existingById.get(inc.id) : null;
    if (prev && prev.pinned && inc.source !== 'explicit' && inc.allowPinnedOverride !== true) {
      protectedIds.push(prev.id);
      mergedById.set(prev.id, { ...prev });
      continue;
    }
    const key = inc.id || `incoming-${mergedById.size + 1}`;
    mergedById.set(key, inc);
  }

  // Also record any pinned entry that wasn't referenced in incoming (was preserved from silent drop).
  const incomingIds = new Set(incomingEntries.filter((e) => e && e.id).map((e) => e.id));
  for (const pinned of pinnedEntries) {
    if (!incomingIds.has(pinned.id) && !protectedIds.includes(pinned.id)) {
      protectedIds.push(pinned.id);
    }
  }

  return {
    entries: Array.from(mergedById.values()),
    protectedIds,
  };
}

function detectPromotionCandidates({ env = process.env, minProjects = 2 } = {}) {
  const dataDir = resolveDataDir(env);
  const projectsRoot = path.join(dataDir, 'projects');
  if (!fs.existsSync(projectsRoot)) {
    return [];
  }

  const existingUserKeys = new Set(
    listMemoryEntries({ scope: 'user', status: 'active', env })
      .map((e) => e.promotionCandidateKey || computePromotionCandidateKey(`${e.title}\n${e.body}`))
      .filter(Boolean)
  );

  const grouped = new Map();
  for (const item of fs.readdirSync(projectsRoot, { withFileTypes: true })) {
    if (!item.isDirectory()) continue;
    const projectHash = item.name;
    // Never leak Private Workspace patterns into cross-project promotion suggestions
    const storedRoot = resolveStoredProjectRoot(projectHash, env);
    if (isPrivateWorkspace(storedRoot, { env, projectHash }).isPrivate) {
      continue;
    }
    const entriesDir = getProjectEntriesDir(projectHash, env);
    if (!fs.existsSync(entriesDir)) continue;

    for (const file of fs.readdirSync(entriesDir, { withFileTypes: true })) {
      if (!file.isFile() || !file.name.endsWith('.md')) continue;
      const entry = parseEntryFile(path.join(entriesDir, file.name), { defaultScope: 'project' });
      if (entry.status !== 'active') continue;
      const key = entry.promotionCandidateKey || computePromotionCandidateKey(entry.body);
      if (!key || existingUserKeys.has(key)) continue;

      if (!grouped.has(key)) {
        grouped.set(key, {
          key,
          title: entry.title,
          body: entry.body,
          projectHashes: new Set(),
          projectNames: new Set(),
          entryIds: [],
        });
      }
      const bucket = grouped.get(key);
      bucket.projectHashes.add(projectHash);
      if (entry.projectName) bucket.projectNames.add(entry.projectName);
      bucket.entryIds.push(entry.id);
    }
  }

  const threshold = Number.isFinite(minProjects) && minProjects >= 2 ? minProjects : 2;
  const candidates = [];
  for (const bucket of grouped.values()) {
    if (bucket.projectHashes.size >= threshold) {
      candidates.push({
        key: bucket.key,
        title: bucket.title,
        body: bucket.body,
        projectHashes: Array.from(bucket.projectHashes),
        projectNames: Array.from(bucket.projectNames),
        entryIds: bucket.entryIds,
        count: bucket.projectHashes.size,
        suggestedScope: 'user',
      });
    }
  }

  candidates.sort((a, b) => b.count - a.count || a.title.localeCompare(b.title));
  return candidates;
}

module.exports = {
  PRECEDENCE_TIERS,
  computePromotionCandidateKey,
  extractConflictSignals,
  classifyMemoryScope,
  classifyScope: classifyMemoryScope,
  detectRepoTruth,
  resolveMemoryPrecedence,
  enforcePinnedProtection,
  detectPromotionCandidates,
};
