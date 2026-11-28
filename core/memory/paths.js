'use strict';

const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DATA_DIR_NAME } = require('../constants');

function resolveHomeDir(env = process.env) {
  const e = env || process.env;
  const rawHome = (e.HOME && String(e.HOME).trim()) || (e.USERPROFILE && String(e.USERPROFILE).trim());
  return rawHome ? path.resolve(rawHome) : os.homedir();
}

function resolveDataDir(env = process.env) {
  const e = env || process.env;
  const override = e.HARNESS_DATA_DIR && String(e.HARNESS_DATA_DIR).trim();
  if (override) {
    return path.resolve(override);
  }
  const home = resolveHomeDir(e);
  return path.join(home, '.local', 'share', DATA_DIR_NAME);
}

function safeRealpath(targetPath) {
  try {
    return fs.realpathSync.native(targetPath);
  } catch (err) {
    // Only fall back to path.resolve when target does not exist yet on disk.
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return path.resolve(targetPath);
    }
    throw new Error(`Failed to resolve realpath for ${targetPath}: ${err.message}`, { cause: err });
  }
}

function findNearestGitRoot(startDir) {
  let current = startDir;
  while (true) {
    const candidate = path.join(current, '.git');
    if (fs.existsSync(candidate)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

function resolveGitCommonDir(projectRoot) {
  const dotGitPath = path.join(projectRoot, '.git');
  try {
    const out = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout: 2000,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (out) {
      return safeRealpath(path.resolve(projectRoot, out));
    }
  } catch (err) {
    // Expected when `.git` is a lightweight test marker directory rather than an initialized repo.
    const stat = fs.statSync(dotGitPath);
    if (stat.isFile()) {
      const content = fs.readFileSync(dotGitPath, 'utf8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match) {
        return safeRealpath(path.resolve(projectRoot, match[1].trim()));
      }
    }
    if (stat.isDirectory()) {
      return safeRealpath(dotGitPath);
    }
    throw new Error(`Unable to resolve git common dir in ${projectRoot}: ${err.message}`, { cause: err });
  }
  return safeRealpath(dotGitPath);
}

function resolveProjectIdentity(cwd = process.cwd()) {
  let startDir = path.resolve(cwd || process.cwd());
  if (fs.existsSync(startDir) && fs.statSync(startDir).isFile()) {
    startDir = path.dirname(startDir);
  }
  const gitRoot = findNearestGitRoot(startDir);
  const projectRoot = gitRoot || startDir;
  const projectName = path.basename(projectRoot) || 'root';
  const repoId = gitRoot ? resolveGitCommonDir(gitRoot) : null;
  const hashSeed = repoId || projectRoot;
  const projectHash = crypto.createHash('sha256').update(hashSeed).digest('hex').slice(0, 12);
  return { projectRoot, projectName, repoId, projectHash };
}

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function atomicWriteFile(filePath, content) {
  const dir = path.dirname(filePath);
  ensureDir(dir);
  const nonce = crypto.randomBytes(6).toString('hex');
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${nonce}.tmp`);
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    if (fs.existsSync(tmpPath)) {
      fs.unlinkSync(tmpPath);
    }
    throw new Error(`Atomic write failed for ${filePath}: ${err.message}`, { cause: err });
  }
}

function sanitizeId(raw, fallback = 'item') {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/\.{2,}/g, '.');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned.slice(0, 80);
}

function slugify(text, maxLen = 48) {
  const slug = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return (slug || 'item').slice(0, maxLen).replace(/-+$/g, '') || 'item';
}

function tryParseJson(raw) {
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

function parseScalar(raw) {
  const trimmed = raw.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed === 'null' || trimmed === '~') return null;
  if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) return Number(trimmed);
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    if (trimmed.startsWith('"')) {
      const parsed = tryParseJson(trimmed);
      if (parsed.ok) return parsed.value;
    }
    return trimmed.slice(1, -1);
  }
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) return [];
    return inner.split(',').map((item) => parseScalar(item));
  }
  return trimmed;
}

function parseFrontmatter(markdown) {
  const text = String(markdown || '');
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!match) {
    return { hasFrontmatter: false, data: {}, body: text };
  }
  const data = {};
  let currentListKey = null;
  for (const line of match[1].split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const listMatch = /^\s*-\s+(.*)$/.exec(line);
    if (listMatch && currentListKey) {
      if (!Array.isArray(data[currentListKey])) data[currentListKey] = [];
      data[currentListKey].push(parseScalar(listMatch[1]));
      continue;
    }
    const kvMatch = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kvMatch) {
      currentListKey = null;
      continue;
    }
    const [, key, rest] = kvMatch;
    if (rest.trim() === '') {
      data[key] = [];
      currentListKey = key;
    } else {
      data[key] = parseScalar(rest);
      currentListKey = null;
    }
  }
  return { hasFrontmatter: true, data, body: match[2] };
}

function formatScalar(val) {
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  if (val === null || val === undefined) return 'null';
  const str = String(val);
  if (/[\n:#\[\]{}"']/.test(str) || str.trim() !== str || str === '') {
    return JSON.stringify(str);
  }
  return str;
}

function formatFrontmatter(meta, body) {
  const lines = ['---'];
  for (const [key, val] of Object.entries(meta)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      if (val.length === 0) {
        lines.push(`${key}: []`);
      } else {
        lines.push(`${key}:`);
        for (const item of val) {
          lines.push(`  - ${formatScalar(item)}`);
        }
      }
    } else {
      lines.push(`${key}: ${formatScalar(val)}`);
    }
  }
  lines.push('---');
  return `${lines.join('\n')}\n\n${String(body || '').replace(/^\n+/, '')}`;
}

function detectProjectStack(projectRoot) {
  if (!projectRoot || !fs.existsSync(projectRoot)) return [];
  const stack = new Set();
  const pkgPath = path.join(projectRoot, 'package.json');
  if (fs.existsSync(pkgPath)) {
    stack.add('node');
    stack.add('javascript');
    const parsed = tryParseJson(fs.readFileSync(pkgPath, 'utf8'));
    if (parsed.ok && parsed.value && typeof parsed.value === 'object') {
      const deps = {
        ...(parsed.value.dependencies || {}),
        ...(parsed.value.devDependencies || {}),
      };
      for (const dep of Object.keys(deps)) {
        stack.add(dep.toLowerCase());
      }
    }
  }
  if (fs.existsSync(path.join(projectRoot, 'tsconfig.json'))) stack.add('typescript');
  if (fs.existsSync(path.join(projectRoot, 'pyproject.toml'))) stack.add('python');
  if (fs.existsSync(path.join(projectRoot, 'go.mod'))) stack.add('go');
  if (fs.existsSync(path.join(projectRoot, 'Cargo.toml'))) stack.add('rust');
  return Array.from(stack);
}

module.exports = {
  resolveHomeDir,
  resolveDataDir,
  resolveProjectIdentity,
  ensureDir,
  atomicWriteFile,
  sanitizeId,
  slugify,
  tryParseJson,
  parseFrontmatter,
  formatFrontmatter,
  detectProjectStack,
};
