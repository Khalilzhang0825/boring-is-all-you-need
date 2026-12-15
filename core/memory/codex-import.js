'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  resolveHomeDir,
  resolveProjectIdentity,
  sanitizeId,
  slugify,
} = require('./paths');
const {
  redactSecretsStrict,
  wrapReadOnlyReference,
  classifyEntryScope,
  createPreWriteSnapshot,
  isPinnedEntry,
  normalizeTitleKey,
  writeVaultEntryAtomic,
  resolvePhase2Pipeline,
} = require('./phase2-bridge');

const IGNORED_DIRS = new Set(['.git', '.codex-baseline', 'node_modules']);
const IGNORED_EXTENSIONS = new Set(['.sqlite', '.sqlite-wal', '.sqlite-shm', '.db', '.lock']);

/**
 * Resolve default Codex memories directory (`~/.codex/memories_v2`) strictly via sandboxable home dir.
 */
function resolveDefaultCodexMemoryDir(env = process.env) {
  return path.join(resolveHomeDir(env), '.codex', 'memories_v2');
}

function isIgnoredCodexFile(fileName) {
  const lower = String(fileName || '').toLowerCase();
  if (!lower || lower.startsWith('.')) return true;
  for (const ext of IGNORED_EXTENSIONS) {
    if (lower.endsWith(ext)) return true;
  }
  if (!lower.endsWith('.md')) return true;
  return false;
}

/**
 * Detect Codex built-in boilerplate instructions file (`extensions/ad_hoc/instructions.md`)
 * so we do not pollute user memory with Codex's own system prompt template.
 */
function isCodexSystemBoilerplate(relPath, content) {
  const normalized = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (normalized === 'extensions/ad_hoc/instructions.md' || normalized.endsWith('/instructions.md')) {
    if (/##\s*instructions/i.test(content) && /##\s*warning/i.test(content)) {
      return true;
    }
  }
  return false;
}

/**
 * Strictly read-only discovery of Markdown memory files inside a Codex memories_v2 directory.
 * Never opens, reads, writes, or locks SQLite/lock/.git/.codex-baseline files.
 */
function discoverCodexMemoryFiles(sourceDir) {
  if (!sourceDir || !fs.existsSync(sourceDir)) {
    return [];
  }
  const stat = fs.lstatSync(sourceDir);
  if (!stat.isDirectory()) {
    return [];
  }

  const found = [];

  function walk(dir, depth) {
    if (depth > 4) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name) || entry.name.startsWith('.')) {
          continue;
        }
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (isIgnoredCodexFile(entry.name)) {
          continue;
        }
        const relPath = path.relative(sourceDir, fullPath).replace(/\\/g, '/');
        found.push({ fullPath, relPath });
      }
    }
  }

  walk(sourceDir, 0);
  return found;
}

/**
 * Parse `memory_summary.md` into structured section items (supporting `## Heading` + bullets or paragraphs).
 */
function parseCodexSummaryMarkdown(content, relPath) {
  const lines = String(content || '').split(/\r?\n/);
  const items = [];
  let currentSection = 'Memory Summary';
  let buffer = [];

  const flushSection = () => {
    const rawBlock = buffer.join('\n').trim();
    buffer = [];
    if (!rawBlock) return;

    const sectionLower = currentSection.toLowerCase();
    // Skip pure navigation index pointers when they only reference other files already scanned
    if (sectionLower.includes("what's in memory")) {
      const nonPointerLines = rawBlock
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l && !/rollout_summaries\/[^\s]+\.md/i.test(l));
      if (nonPointerLines.length === 0) return;
    }

    // Group bullet lists or prose paragraphs within each section as clean individual items
    const blockLines = rawBlock.split(/\r?\n/);
    let currentBullet = null;
    const bullets = [];
    const proseLines = [];

    for (const line of blockLines) {
      const bulletMatch = /^\s*[-*+]\s+(.+)$/.exec(line);
      if (bulletMatch) {
        if (currentBullet) bullets.push(currentBullet.trim());
        currentBullet = bulletMatch[1];
      } else if (currentBullet && /^\s+\S/.test(line)) {
        currentBullet += `\n${line.trim()}`;
      } else {
        if (currentBullet) {
          bullets.push(currentBullet.trim());
          currentBullet = null;
        }
        if (line.trim()) proseLines.push(line.trim());
      }
    }
    if (currentBullet) bullets.push(currentBullet.trim());

    if (bullets.length > 0) {
      for (const bullet of bullets) {
        if (!bullet) continue;
        const firstLine = bullet.split('\n')[0].replace(/[`*_#]/g, '').trim();
        const title = `${currentSection}: ${firstLine.slice(0, 64)}`;
        items.push({
          title,
          body: bullet,
          section: currentSection,
          sourceFile: relPath,
          kind: 'note',
        });
      }
    }
    if (proseLines.length > 0) {
      const body = proseLines.join('\n');
      items.push({
        title: currentSection,
        body,
        section: currentSection,
        sourceFile: relPath,
        kind: 'note',
      });
    }
  };

  for (const line of lines) {
    const headingMatch = /^#{1,3}\s+(.+)$/.exec(line.trim());
    if (headingMatch) {
      flushSection();
      currentSection = headingMatch[1].trim();
    } else {
      buffer.push(line);
    }
  }
  flushSection();
  return items;
}

/**
 * Parse a standalone Codex note or rollout summary markdown file into an import item.
 */
function parseCodexNoteMarkdown(content, relPath) {
  const trimmed = String(content || '').trim();
  if (!trimmed) return [];

  const headingMatch = /^#\s+(.+)$/m.exec(trimmed);
  const baseTitle = headingMatch
    ? headingMatch[1].trim()
    : path.basename(relPath, '.md').replace(/[-_]+/g, ' ');
  const isRollout = relPath.toLowerCase().startsWith('rollout_summaries/');
  const section = isRollout ? 'rollout_summaries' : path.dirname(relPath);

  return [
    {
      title: baseTitle,
      body: trimmed,
      section,
      sourceFile: relPath,
      kind: isRollout ? 'session-digest' : 'note',
    },
  ];
}

function computeImportFingerprint(scope, title, body) {
  return crypto
    .createHash('sha256')
    .update(`${scope}\n${normalizeTitleKey(title)}\n${String(body || '').trim()}`)
    .digest('hex')
    .slice(0, 20);
}

/**
 * One-way strictly read-only import from a Codex `memories_v2` directory into Boring Harness.
 * - Zero writes / zero locks on the Codex source directory.
 * - Pre-write rolling snapshot created before any Boring Harness mutation.
 * - Single-line & multi-line secret redaction before write.
 * - Read-only reference boundary marker attached to every imported entry.
 * - 3-step scope classification (ADR-0004).
 * - Preserves all existing Pinned Memory entries without overwrite or deletion.
 * - Idempotent deduplication across repeated runs.
 */
function importCodexMemory({
  sourceDir,
  cwd = process.cwd(),
  env = process.env,
  pipeline,
} = {}) {
  const resolvedSource = sourceDir ? path.resolve(sourceDir) : resolveDefaultCodexMemoryDir(env);
  if (!fs.existsSync(resolvedSource)) {
    return {
      ok: true,
      sourceDir: resolvedSource,
      missingSource: true,
      filesScanned: 0,
      added: 0,
      skipped: 0,
      redacted: 0,
      pinnedPreserved: 0,
      snapshotId: null,
      snapshotPath: null,
      items: [],
    };
  }

  const files = discoverCodexMemoryFiles(resolvedSource);
  const parsedItems = [];
  let filesScanned = 0;

  for (const file of files) {
    const raw = fs.readFileSync(file.fullPath, 'utf8');
    if (!raw.trim()) continue;
    if (isCodexSystemBoilerplate(file.relPath, raw)) continue;
    filesScanned += 1;

    const lowerRel = file.relPath.toLowerCase();
    if (lowerRel === 'memory_summary.md' || lowerRel === 'memory.md') {
      parsedItems.push(...parseCodexSummaryMarkdown(raw, file.relPath));
    } else {
      parsedItems.push(...parseCodexNoteMarkdown(raw, file.relPath));
    }
  }

  if (parsedItems.length === 0) {
    return {
      ok: true,
      sourceDir: resolvedSource,
      missingSource: false,
      filesScanned,
      added: 0,
      skipped: 0,
      redacted: 0,
      pinnedPreserved: 0,
      snapshotId: null,
      snapshotPath: null,
      items: [],
    };
  }

  const identity = resolveProjectIdentity(cwd);
  const resolvedPipeline = resolvePhase2Pipeline({ pipeline });
  const listPhase2Entries =
    (typeof resolvedPipeline.listMemoryEntries === 'function' && resolvedPipeline.listMemoryEntries) ||
    (resolvedPipeline.userMemMod && typeof resolvedPipeline.userMemMod.listMemoryEntries === 'function' && resolvedPipeline.userMemMod.listMemoryEntries);
  const rememberPhase2Entry =
    (typeof resolvedPipeline.rememberMemory === 'function' && resolvedPipeline.rememberMemory) ||
    (resolvedPipeline.userMemMod && typeof resolvedPipeline.userMemMod.rememberMemory === 'function' && resolvedPipeline.userMemMod.rememberMemory);

  // Load existing entries across canonical User/Project Memory + v4.1 legacy vault
  const existingAll = listPhase2Entries
    ? listPhase2Entries({ cwd, scope: 'all', includeLegacyVault: true, includeDigests: true, env })
    : [];

  const existingHashes = new Set(
    existingAll.map((e) => e.importHash || (e.rawData && e.rawData.importHash)).filter(Boolean)
  );
  const existingTitleBodyKeys = new Set(
    existingAll.map((e) => `${e.scope}:${normalizeTitleKey(e.title)}:${String(e.body || '').trim()}`)
  );
  const pinnedTitleKeys = new Set(existingAll.filter(isPinnedEntry).map((e) => normalizeTitleKey(e.title)));
  const pinnedIds = new Set(existingAll.filter(isPinnedEntry).map((e) => e.id));

  // Prepare candidate entries (redact + classify + check dedupe/pinned BEFORE creating snapshot if all skipped)
  const pendingWrites = [];
  let skipped = 0;
  let redactedItems = 0;
  let pinnedPreserved = 0;
  const seenBatchHashes = new Set();

  for (const rawItem of parsedItems) {
    const titleRedacted = redactSecretsStrict(rawItem.title);
    const bodyRedacted = redactSecretsStrict(rawItem.body);
    const itemHadSecrets = titleRedacted.redactedCount > 0 || bodyRedacted.redactedCount > 0;
    if (itemHadSecrets) {
      redactedItems += 1;
    }

    const cleanTitle = titleRedacted.text.trim();
    const cleanBody = bodyRedacted.text.trim();
    if (!cleanTitle || !cleanBody) {
      skipped += 1;
      continue;
    }

    const classification = classifyEntryScope(
      {
        title: cleanTitle,
        body: cleanBody,
        section: rawItem.section,
        source: 'codex-import',
      },
      { pipeline: resolvedPipeline }
    );
    const scope = classification && classification.scope === 'user' ? 'user' : 'project';

    const titleKey = normalizeTitleKey(cleanTitle);
    const candidateId = sanitizeId(`codex-${slugify(cleanTitle, 32)}-${computeImportFingerprint(scope, cleanTitle, cleanBody).slice(0, 8)}`);

    // Never overwrite or delete Pinned Memory
    if (pinnedTitleKeys.has(titleKey) || pinnedIds.has(candidateId)) {
      pinnedPreserved += 1;
      skipped += 1;
      continue;
    }

    const wrapMeta = { origin: `codex-import:${rawItem.sourceFile}` };
    const sampleWrapped = wrapReadOnlyReference('X', wrapMeta, { pipeline: resolvedPipeline });
    const wrapperOverhead = Math.max(0, sampleWrapped.length - 1);
    const maxInnerBodyChars = Math.max(200, 4000 - wrapperOverhead);
    const boundedBody = cleanBody.length > maxInnerBodyChars
      ? `${cleanBody.slice(0, Math.max(1, maxInnerBodyChars - '\n...[truncated]'.length)).trimEnd()}\n...[truncated]`
      : cleanBody;
    const wrappedBody = wrapReadOnlyReference(boundedBody, wrapMeta, { pipeline: resolvedPipeline });
    const importHash = computeImportFingerprint(scope, cleanTitle, wrappedBody);
    const titleBodyKey = `${scope}:${titleKey}:${wrappedBody.trim()}`;

    if (existingHashes.has(importHash) || existingTitleBodyKeys.has(titleBodyKey) || seenBatchHashes.has(importHash)) {
      skipped += 1;
      continue;
    }
    seenBatchHashes.add(importHash);

    pendingWrites.push({
      id: candidateId,
      title: cleanTitle,
      body: wrappedBody,
      kind: rawItem.kind || 'note',
      scope,
      tags: ['codex-import', 'readonly-ref', slugify(rawItem.section || 'codex', 24)],
      sourceHost: 'codex',
      origin: 'codex-import',
      readOnlyRef: true,
      importHash,
      classificationReason: classification ? classification.reason : 'default',
      hadSecrets: itemHadSecrets,
    });
  }

  let snapshotId = null;
  let snapshotPath = null;
  const importedItems = [];

  if (pendingWrites.length > 0) {
    const snap = createPreWriteSnapshot({
      cwd,
      env,
      reason: 'codex-import',
      scope: 'all',
      pipeline: resolvedPipeline,
    });
    snapshotId = snap.snapshotId;
    snapshotPath = snap.snapshotPath || snap.snapshotDir || null;

    for (const item of pendingWrites) {
      const saved = rememberPhase2Entry
        ? rememberPhase2Entry(
            {
              id: item.id,
              title: item.title,
              body: item.body,
              kind: item.kind,
              scope: item.scope,
              tags: item.tags,
              source: 'codex-import',
              sourceHost: item.sourceHost,
              origin: item.origin,
              pinned: false,
              readOnlyRef: true,
              importHash: item.importHash,
            },
            { cwd, env }
          )
        : writeVaultEntryAtomic(item, { cwd, env });
      importedItems.push({
        id: saved.id || item.id,
        title: saved.title || item.title,
        scope: saved.scope || item.scope,
        kind: saved.kind || item.kind,
        filePath: saved.filePath || null,
        readOnlyRef: true,
        hadSecrets: item.hadSecrets,
      });
    }
  }

  return {
    ok: true,
    sourceDir: resolvedSource,
    missingSource: false,
    filesScanned,
    added: importedItems.length,
    skipped,
    redacted: redactedItems,
    pinnedPreserved,
    snapshotId,
    snapshotPath,
    items: importedItems,
  };
}

module.exports = {
  resolveDefaultCodexMemoryDir,
  discoverCodexMemoryFiles,
  parseCodexSummaryMarkdown,
  parseCodexNoteMarkdown,
  importCodexMemory,
};
