'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const {
  resolveHomeDir,
  resolveDataDir,
  resolveProjectIdentity,
  atomicWriteFile,
  tryParseJson,
} = require('./paths');
const { redactPotentialSecrets, redactAndTruncate } = require('./secrets');
const { isPrivateWorkspace, resolveStoredProjectRoot } = require('./private-workspace');
const {
  getUserMemoryDir,
  getProjectMemoryDir,
  getProjectEntriesDir,
  getProjectDigestsDir,
  listMemoryEntries,
} = require('./user-memory');
const { resolveMemoryPrecedence } = require('./classify');

const MAX_ACTIVITY_MAP_PROJECTS = 8;
const USER_MEMORY_MAX_CHARS = 2000;

function getActivityMapPath(env = process.env) {
  return path.join(getUserMemoryDir(env), 'activity-map.json');
}

function getMemorySummaryPath(env = process.env) {
  return path.join(getUserMemoryDir(env), 'memory_summary.md');
}

function detectGitBranch(projectRoot) {
  if (!projectRoot || !fs.existsSync(path.join(projectRoot, '.git'))) {
    return 'n/a';
  }
  try {
    const out = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    return out || 'n/a';
  } catch (err) {
    // intentional: non-git or unborn HEAD repos fall back to 'n/a' without blocking hooks
    if (err && err.code !== 'ENOENT' && err.status !== 128 && process.env.HARNESS_DEBUG === '1') {
      process.stderr.write(`[harness:activity-map] git branch lookup failed in ${projectRoot}: ${err.message}\n`);
    }
    return 'n/a';
  }
}

function deriveProjectFocus({ projectRoot = '', explicitFocus = '', recentMessages = [], modifiedFiles = [] } = {}) {
  if (explicitFocus && String(explicitFocus).trim()) {
    return redactAndTruncate(String(explicitFocus).replace(/\r?\n/g, ' ').trim(), 120);
  }
  const meaningfulMsg = (Array.isArray(recentMessages) ? recentMessages : [])
    .map((m) => String(m || '').replace(/\r?\n/g, ' ').trim())
    .filter((m) => m.length >= 6 && !/^(?:yes|ok|okay|sure|y|n|确定|好的|继续|\/compact)$/i.test(m))
    .pop();
  if (meaningfulMsg) {
    return redactAndTruncate(meaningfulMsg, 120);
  }
  if (Array.isArray(modifiedFiles) && modifiedFiles.length > 0) {
    const names = modifiedFiles.slice(0, 3).map((f) => path.basename(String(f)));
    return redactAndTruncate(`Edited ${names.join(', ')}`, 120);
  }
  if (projectRoot) {
    const statusPath = path.join(projectRoot, 'docs', 'STATUS.md');
    if (fs.existsSync(statusPath)) {
      const firstLine = fs.readFileSync(statusPath, 'utf8')
        .split(/\r?\n/)
        .map((l) => l.replace(/^#+\s*/, '').trim())
        .find((l) => l.length > 0);
      if (firstLine) {
        return redactAndTruncate(firstLine, 120);
      }
    }
  }
  return 'Active workspace';
}

function readRawActivityMap(env = process.env) {
  const filePath = getActivityMapPath(env);
  if (!fs.existsSync(filePath)) {
    return [];
  }
  const parsed = tryParseJson(fs.readFileSync(filePath, 'utf8'));
  if (!parsed.ok || !parsed.value || typeof parsed.value !== 'object') {
    return [];
  }
  return Array.isArray(parsed.value.projects) ? parsed.value.projects : [];
}

function writeRawActivityMap(projects, env = process.env) {
  const filePath = getActivityMapPath(env);
  const payload = {
    version: 1,
    updatedAt: new Date().toISOString(),
    projects,
  };
  atomicWriteFile(filePath, `${JSON.stringify(payload, null, 2)}\n`);
  return filePath;
}

function filterOutPrivateProjects(projects, env = process.env) {
  return projects.filter((item) => {
    if (!item || typeof item !== 'object') return false;
    const priv = isPrivateWorkspace(item.projectRoot || '', {
      env,
      projectHash: item.projectHash || '',
    });
    return !priv.isPrivate;
  });
}

function refreshActivityMap({
  cwd = process.cwd(),
  branch = '',
  focus = '',
  host = '',
  sessionId = '',
  timestamp = '',
  modifiedFiles = [],
  recentMessages = [],
  env = process.env,
} = {}) {
  const identity = resolveProjectIdentity(cwd);
  const priv = isPrivateWorkspace(cwd, { env, projectHash: identity.projectHash });
  const existing = readRawActivityMap(env);

  if (priv.isPrivate) {
    const cleaned = existing.filter((item) => item.projectHash !== identity.projectHash);
    if (cleaned.length !== existing.length) {
      writeRawActivityMap(cleaned, env);
    }
    return {
      skipped: true,
      reason: 'private-workspace',
      matchedBy: priv.matchedBy,
      projectHash: identity.projectHash,
    };
  }

  const resolvedBranch = branch && String(branch).trim()
    ? String(branch).trim()
    : detectGitBranch(identity.projectRoot);
  const resolvedFocus = deriveProjectFocus({
    projectRoot: identity.projectRoot,
    explicitFocus: focus,
    recentMessages,
    modifiedFiles,
  });
  const nowIso = timestamp && String(timestamp).trim() ? String(timestamp).trim() : new Date().toISOString();

  const record = {
    projectHash: identity.projectHash,
    projectName: identity.projectName,
    projectRoot: identity.projectRoot,
    branch: redactAndTruncate(resolvedBranch, 64),
    focus: resolvedFocus,
    host: String(host || 'unknown'),
    lastSessionId: sessionId ? String(sessionId) : undefined,
    lastActiveAt: nowIso,
    pointer: {
      projectMemoryDir: getProjectMemoryDir(identity.projectHash, env),
      entriesDir: getProjectEntriesDir(identity.projectHash, env),
      digestsDir: getProjectDigestsDir(identity.projectHash, env),
    },
  };

  const merged = filterOutPrivateProjects(
    existing.filter((item) => item.projectHash !== identity.projectHash),
    env
  );
  merged.push(record);
  merged.sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
  const capped = merged.slice(0, MAX_ACTIVITY_MAP_PROJECTS);
  const mapPath = writeRawActivityMap(capped, env);

  return {
    skipped: false,
    entry: record,
    totalProjects: capped.length,
    mapPath,
  };
}

function loadActivityMap({ env = process.env, limit = MAX_ACTIVITY_MAP_PROJECTS } = {}) {
  const raw = readRawActivityMap(env);
  const filtered = filterOutPrivateProjects(raw, env);
  filtered.sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
  const cap = Number.isFinite(limit) && limit > 0 ? limit : MAX_ACTIVITY_MAP_PROJECTS;
  return filtered.slice(0, cap);
}

function parseHistoricalSessionMetadata(sessionDir, projectHash) {
  const latestPath = path.join(sessionDir, 'latest-session.md');
  if (!fs.existsSync(latestPath)) return null;
  const content = fs.readFileSync(latestPath, 'utf8');
  // Support both current Session Checkpoint/Digest headings and legacy v4.1 Session Snapshot files on disk.
  const titleMatch = /^#\s+Session (?:Checkpoint|Digest|Snapshot)\s+\((.+)\)$/m.exec(content);
  const rootMatch = /^-\s*projectRoot:\s*(.+)$/m.exec(content);
  const tsMatch = /^-\s*timestamp:\s*(.+)$/m.exec(content);
  const msgSection = /## Recent User Messages\r?\n([\s\S]*?)(?:\r?\n## |\s*$)/.exec(content);
  const msgs = msgSection
    ? msgSection[1].split(/\r?\n/).map((l) => l.replace(/^-\s*/, '').trim()).filter(Boolean)
    : [];
  const modSection = /## Modified Files\r?\n([\s\S]*?)(?:\r?\n## |\s*$)/.exec(content);
  const modFiles = modSection
    ? modSection[1].split(/\r?\n/).map((l) => l.replace(/^-\s*/, '').trim()).filter(Boolean)
    : [];

  let projectRoot = rootMatch ? rootMatch[1].trim() : '';
  if (!projectRoot && modFiles.length > 0 && path.isAbsolute(modFiles[0])) {
    projectRoot = path.dirname(modFiles[0]);
  }
  const projectName = (titleMatch && titleMatch[1].trim()) || (projectRoot ? path.basename(projectRoot) : projectHash);
  const lastActiveAt = (tsMatch && tsMatch[1].trim()) || new Date(fs.statSync(latestPath).mtimeMs).toISOString();
  const focus = deriveProjectFocus({ projectRoot, recentMessages: msgs, modifiedFiles: modFiles });
  return { projectHash, projectName, projectRoot, lastActiveAt, focus };
}

function discoverHistoricalProjects({ env = process.env } = {}) {
  const dataDir = resolveDataDir(env);
  const discovered = new Map();

  // 1. Sessions history (<dataDir>/sessions/<projectHash>)
  const sessionsRoot = path.join(dataDir, 'sessions');
  if (fs.existsSync(sessionsRoot)) {
    for (const item of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const info = parseHistoricalSessionMetadata(path.join(sessionsRoot, item.name), item.name);
      if (info) {
        discovered.set(item.name, info);
      }
    }
  }

  // 2. Project Memory entries (<dataDir>/projects/<projectHash>) & legacy vault (<dataDir>/vault/project/<projectHash>)
  for (const relBase of ['projects', path.join('vault', 'project')]) {
    const rootDir = path.join(dataDir, relBase);
    if (!fs.existsSync(rootDir)) continue;
    for (const item of fs.readdirSync(rootDir, { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const hash = item.name;
      if (discovered.has(hash)) continue;
      const entries = listMemoryEntries({ projectHash: hash, scope: 'project', status: 'active', env });
      if (entries.length === 0) continue;
      const latest = entries[0];
      const storedRoot = resolveStoredProjectRoot(hash, env);
      discovered.set(hash, {
        projectHash: hash,
        projectName: latest.projectName || (storedRoot ? path.basename(storedRoot) : hash),
        projectRoot: storedRoot,
        lastActiveAt: latest.updatedAt || latest.createdAt || new Date().toISOString(),
        focus: redactAndTruncate(latest.title || 'Historical project memory', 120),
      });
    }
  }

  return Array.from(discovered.values())
    .sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')));
}

function previewColdStartActivityMap({ env = process.env, limit = MAX_ACTIVITY_MAP_PROJECTS } = {}) {
  const candidates = discoverHistoricalProjects({ env });
  const included = [];
  const excluded = [];

  for (const cand of candidates) {
    const priv = isPrivateWorkspace(cand.projectRoot || '', {
      env,
      projectHash: cand.projectHash,
    });
    if (priv.isPrivate) {
      excluded.push({
        ...cand,
        reason: priv.reason || priv.matchedBy || 'private-workspace',
        matchedBy: priv.matchedBy,
      });
      continue;
    }
    included.push({
      ...cand,
      branch: cand.projectRoot ? detectGitBranch(cand.projectRoot) : 'n/a',
      pointer: {
        projectMemoryDir: getProjectMemoryDir(cand.projectHash, env),
        entriesDir: getProjectEntriesDir(cand.projectHash, env),
        digestsDir: getProjectDigestsDir(cand.projectHash, env),
      },
    });
  }

  const cap = Number.isFinite(limit) && limit > 0 ? limit : MAX_ACTIVITY_MAP_PROJECTS;
  return {
    applied: false,
    included: included.slice(0, cap),
    excluded,
    totalDiscovered: candidates.length,
  };
}

function applyColdStartActivityMap({ env = process.env, limit = MAX_ACTIVITY_MAP_PROJECTS } = {}) {
  const preview = previewColdStartActivityMap({ env, limit });
  const existing = filterOutPrivateProjects(readRawActivityMap(env), env);
  const byHash = new Map();
  for (const item of preview.included) {
    byHash.set(item.projectHash, item);
  }
  for (const item of existing) {
    byHash.set(item.projectHash, item);
  }
  const merged = Array.from(byHash.values())
    .sort((a, b) => String(b.lastActiveAt || '').localeCompare(String(a.lastActiveAt || '')))
    .slice(0, Number.isFinite(limit) && limit > 0 ? limit : MAX_ACTIVITY_MAP_PROJECTS);
  const mapPath = writeRawActivityMap(merged, env);
  return {
    ...preview,
    applied: true,
    writtenCount: merged.length,
    mapPath,
  };
}

function detectCodexNativeMemorySummary({ env = process.env } = {}) {
  const e = env || process.env;
  const baseDir = (e.HARNESS_CODEX_MEMORY_DIR && String(e.HARNESS_CODEX_MEMORY_DIR).trim())
    ? path.resolve(e.HARNESS_CODEX_MEMORY_DIR)
    : path.join(resolveHomeDir(e), '.codex', 'memories_v2');
  const summaryPath = path.join(baseDir, 'memory_summary.md');
  return {
    exists: fs.existsSync(summaryPath),
    path: summaryPath,
  };
}

function formatMemoryBullet(entry, maxLen = 160) {
  const pinTag = entry.pinned ? ' [pinned]' : '';
  const bodyOneLine = String(entry.body || '').replace(/\r?\n/g, ' ').trim();
  const text = bodyOneLine.toLowerCase().includes(entry.title.toLowerCase())
    ? bodyOneLine
    : `${entry.title}: ${bodyOneLine}`;
  return `- [mem:${entry.id}]${pinTag} ${redactAndTruncate(text, maxLen)}`;
}

function renderSummarySections(sections) {
  const blocks = [];
  for (const sec of sections) {
    if (!sec.lines || sec.lines.length === 0) continue;
    blocks.push(`### ${sec.heading}\n${sec.lines.join('\n')}`);
  }
  return blocks.join('\n\n');
}

function extractPinnedSummaryLines(env = process.env) {
  const summaryPath = getMemorySummaryPath(env);
  if (!fs.existsSync(summaryPath)) return [];
  const raw = fs.readFileSync(summaryPath, 'utf8');
  const lines = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    // Preserve hand-edited pinned lines (`<!-- pinned -->`) that aren't already generated `[mem:...]` bullets
    if (/<!--\s*pinned\s*-->/i.test(trimmed) && !/^-\s*\[mem:[^\]]+\]/.test(trimmed)) {
      lines.push(redactPotentialSecrets(trimmed));
    }
  }
  return lines;
}

function buildMemorySummary({
  cwd = process.cwd(),
  targetHost = 'claude',
  maxChars = USER_MEMORY_MAX_CHARS,
  persist = false,
  preserveSummaryPinnedLines = persist,
  env = process.env,
} = {}) {
  const cap = Number.isFinite(maxChars) && maxChars > 0 ? Math.min(maxChars, USER_MEMORY_MAX_CHARS) : USER_MEMORY_MAX_CHARS;
  const userEntries = listMemoryEntries({ cwd, scope: 'user', status: 'active', includeLegacyVault: true, env });
  const activityMap = loadActivityMap({ env, limit: MAX_ACTIVITY_MAP_PROJECTS });

  const normalizedHost = String(targetHost || '').trim().toLowerCase();
  const codexNative = normalizedHost === 'codex'
    ? detectCodexNativeMemorySummary({ env })
    : { exists: false, path: '' };
  const skippedProfile = normalizedHost === 'codex' && codexNative.exists;

  const profileEntries = skippedProfile
    ? userEntries.filter((e) => e.category === 'profile' && Boolean(e.pinned))
    : userEntries.filter((e) => e.category === 'profile');
  const prefEntries = userEntries.filter((e) => e.category === 'preference' || (e.pinned && e.category !== 'profile' && e.category !== 'tip'));
  const tipEntries = userEntries.filter(
    (e) => e.category === 'tip' || (!profileEntries.includes(e) && !prefEntries.includes(e) && !(skippedProfile && e.category === 'profile'))
  );

  // Check 4-tier conflict precedence so User Memory displays repo override awareness without mutating User Memory
  const precedence = resolveMemoryPrecedence({ cwd, userMemories: userEntries, env });
  const repoOverrides = precedence.decisions.filter(
    (d) => (d.winnerTier === 'repo-truth' || d.winnerTier === 'project-memory')
      && d.overridden.some((o) => o.tier === 'user-memory')
  );

  const prefLines = prefEntries.map((e) => formatMemoryBullet(e, 140));
  if (preserveSummaryPinnedLines) {
    for (const pinnedLine of extractPinnedSummaryLines(env)) {
      if (!prefLines.includes(pinnedLine)) {
        prefLines.push(pinnedLine);
      }
    }
  }
  for (const ov of repoOverrides) {
    prefLines.push(`- [precedence] Current workspace uses \`${ov.winner}\` (${ov.winnerTier}) overriding global \`${ov.topic}\` preference.`);
  }

  const profileLines = profileEntries.map((e) => formatMemoryBullet(e, 140));
  const tipLines = tipEntries.map((e) => formatMemoryBullet(e, 140));
  const activityLines = activityMap.map((ws) => {
    const branchPart = ws.branch && ws.branch !== 'n/a' ? ` (${ws.branch})` : '';
    return `- **${ws.projectName}**${branchPart} [${ws.projectHash}]: ${redactAndTruncate(ws.focus || 'Active workspace', 80)} — \`${ws.projectRoot || ws.projectHash}\``;
  });

  const sections = [
    { id: 'profile', heading: 'User Profile', priority: 3, lines: profileLines },
    { id: 'preferences', heading: 'User Preferences', priority: 1, lines: prefLines },
    { id: 'tips', heading: 'General Tips', priority: 4, lines: tipLines },
    { id: 'activity', heading: 'Recent Activity Map', priority: 2, lines: activityLines },
  ];

  let text = renderSummarySections(sections);
  let truncated = false;

  // Enforce strict <= cap (default 2,000 chars) by trimming lowest-priority sections first (tips -> profile -> activity -> prefs)
  if (text.length > cap) {
    truncated = true;
    const trimOrder = ['tips', 'profile', 'activity', 'preferences'];
    for (const secId of trimOrder) {
      const sec = sections.find((s) => s.id === secId);
      if (!sec || sec.lines.length === 0) continue;
      // First shorten individual lines in this section without slicing through `[mem:<id>]` tags
      sec.lines = sec.lines.map((line) => {
        if (line.length <= 90) return line;
        const tagMatch = /^-\s*\[mem:[^\]]+\](?:\s*\[pinned\])?\s*/.exec(line);
        const minPrefix = tagMatch ? tagMatch[0].length : 0;
        const targetLen = Math.max(90, minPrefix + 16);
        return line.length > targetLen ? `${line.slice(0, targetLen - 3)}...` : line;
      });
      text = renderSummarySections(sections);
      if (text.length <= cap) break;
      // Next drop tail lines (preserving at least 1 line for pinned preferences or activity map when possible)
      const minKeep = secId === 'preferences' || secId === 'activity' ? 1 : 0;
      while (sec.lines.length > minKeep && text.length > cap) {
        sec.lines.pop();
        text = renderSummarySections(sections);
      }
      if (text.length <= cap) break;
    }
    if (text.length > cap) {
      const marker = '\n...[truncated]';
      text = cap > marker.length ? `${text.slice(0, cap - marker.length)}${marker}` : text.slice(0, cap);
    }
  }

  text = redactPotentialSecrets(text);
  if (persist && text) {
    atomicWriteFile(getMemorySummaryPath(env), `${text}\n`);
  }

  const candidateEntries = [
    ...profileEntries,
    ...prefEntries,
    ...tipEntries,
  ];
  const toReceiptEntry = (entry, extra = {}) => ({
    id: entry.id,
    title: entry.title || entry.id,
    scope: 'user',
    kind: entry.kind || 'summary',
    version: Number.isFinite(entry.version) ? entry.version : 1,
    score: 1,
    ...extra,
  });

  const selectedEntries = candidateEntries.map((e) => toReceiptEntry(e));
  const emittedEntries = [];
  const omittedEntries = [];
  for (const entry of candidateEntries) {
    if (text.includes(`[mem:${entry.id}]`)) {
      emittedEntries.push(toReceiptEntry(entry));
    } else {
      omittedEntries.push(toReceiptEntry(entry, { reason: 'budget-cap' }));
    }
  }

  const selectedIds = selectedEntries.map((e) => e.id);
  const emittedIds = emittedEntries.map((e) => e.id);
  const omittedIds = omittedEntries.map((e) => e.id);

  return {
    text,
    charCount: text.length,
    maxChars: cap,
    truncated,
    codexNativeDetected: codexNative.exists,
    skippedProfile,
    includedIds: emittedIds,
    selectedIds,
    emittedIds,
    omittedIds,
    selectedEntries,
    emittedEntries,
    omittedEntries,
    activityMapCount: activityMap.length,
    sections: {
      profileCount: sections.find((s) => s.id === 'profile').lines.length,
      preferencesCount: sections.find((s) => s.id === 'preferences').lines.length,
      tipsCount: sections.find((s) => s.id === 'tips').lines.length,
      activityMapCount: sections.find((s) => s.id === 'activity').lines.length,
    },
  };
}

function queryCrossProjectMemory(query = '', {
  cwd = process.cwd(),
  project = '',
  all = false,
  limit = 20,
  env = process.env,
} = {}) {
  const dataDir = resolveDataDir(env);
  const projectMap = new Map();

  // 1. Seed from Recent Activity Map pointers (already excludes Private Workspaces)
  for (const ws of loadActivityMap({ env, limit: 50 })) {
    projectMap.set(ws.projectHash, {
      projectHash: ws.projectHash,
      projectName: ws.projectName,
      projectRoot: ws.projectRoot || '',
    });
  }

  // 2. When --all or explicit project filter is set, also discover non-private project dirs on disk
  if (all || project) {
    for (const relBase of ['projects', path.join('vault', 'project')]) {
      const rootDir = path.join(dataDir, relBase);
      if (!fs.existsSync(rootDir)) continue;
      for (const item of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (!item.isDirectory()) continue;
        const hash = item.name;
        if (!projectMap.has(hash)) {
          const storedRoot = resolveStoredProjectRoot(hash, env);
          projectMap.set(hash, { projectHash: hash, projectName: storedRoot ? path.basename(storedRoot) : hash, projectRoot: storedRoot });
        }
      }
    }
  }

  const projectNeedle = String(project || '').trim().toLowerCase();
  const queryLower = String(query || '').trim().toLowerCase();
  const tokens = queryLower.split(/\s+/).filter(Boolean);
  const matches = [];

  for (const meta of projectMap.values()) {
    // Double-check Private Workspace exclusion before reading ANY project files!
    const priv = isPrivateWorkspace(meta.projectRoot || '', { env, projectHash: meta.projectHash });
    if (priv.isPrivate) continue;

    if (projectNeedle) {
      const matchesProj = meta.projectHash.toLowerCase() === projectNeedle
        || meta.projectName.toLowerCase().includes(projectNeedle)
        || (meta.projectRoot && meta.projectRoot.toLowerCase().includes(projectNeedle));
      if (!matchesProj) continue;
    }

    const entries = listMemoryEntries({
      projectHash: meta.projectHash,
      scope: 'project',
      status: 'active',
      includeDigests: true,
      includeLegacyVault: true,
      env,
    });

    for (const entry of entries) {
      const haystack = `${entry.title}\n${entry.tags.join(' ')}\n${entry.body}`.toLowerCase();
      let score = 1;
      if (tokens.length > 0) {
        score = 0;
        for (const tok of tokens) {
          if (entry.title.toLowerCase().includes(tok)) score += 10;
          else if (haystack.includes(tok)) score += 4;
          else {
            score = 0;
            break;
          }
        }
      }
      if (score <= 0) continue;
      matches.push({
        score,
        entry: {
          ...entry,
          projectHash: meta.projectHash,
          projectName: entry.projectName || meta.projectName,
          snippet: entry.body.slice(0, 200),
        },
      });
    }
  }

  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(b.entry.updatedAt || '').localeCompare(String(a.entry.updatedAt || ''));
  });
  const cap = Number.isFinite(limit) && limit > 0 ? limit : 20;
  return matches.slice(0, cap).map((m) => m.entry);
}

module.exports = {
  MAX_ACTIVITY_MAP_PROJECTS,
  USER_MEMORY_MAX_CHARS,
  getActivityMapPath,
  getMemorySummaryPath,
  detectGitBranch,
  deriveProjectFocus,
  refreshActivityMap,
  loadActivityMap,
  previewColdStartActivityMap,
  applyColdStartActivityMap,
  detectCodexNativeMemorySummary,
  buildMemorySummary,
  queryCrossProjectMemory,
};
