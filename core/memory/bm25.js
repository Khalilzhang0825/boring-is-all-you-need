'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWriteFile, tryParseJson } = require('./paths');
const { getProjectMemoryDir } = require('./user-memory');

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'are', 'was', 'were',
  'is', 'to', 'of', 'in', 'on', 'at', 'by', 'as', 'it', 'be', 'or', 'an', 'a',
  'how', 'what', 'why', 'when', 'where', 'please', 'help', 'me', 'my',
  '的', '了', '吗', '呢', '啊', '吧', '呀', '哦', '什么', '怎么', '如何',
  '请问', '一下', '这个', '那个', '帮我', '可以', '一个', '我们', '你们',
]);

const SOURCE_TRUST_WEIGHTS = {
  pinned: 1.25,
  explicit: 1.15,
  'session-digest': 1.05,
  instinct: 1.0,
  'legacy-vault': 1.0,
  distill: 0.95,
};

function extractPaths(text) {
  const matches = String(text || '').match(/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+/g) || [];
  return Array.from(new Set(matches.map((m) => m.toLowerCase())));
}

function splitIdentifierParts(ident) {
  const withSpaces = String(ident || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-./]+/g, ' ');
  return withSpaces
    .toLowerCase()
    .split(/\s+/)
    .filter((p) => p.length >= 2 && !STOP_WORDS.has(p));
}

function tokenizeBilingual(text) {
  const normalized = String(text || '').normalize('NFKC');
  if (!normalized.trim()) return [];
  const tokens = [];

  // 1. Preserve file paths (full path + basename)
  const paths = extractPaths(normalized);
  for (const p of paths) {
    tokens.push(p);
    const base = path.basename(p);
    if (base && base !== p) {
      tokens.push(base);
    }
  }

  // 2. Preserve numbers / versions (e.g., 401, 5.0.0)
  const nums = normalized.match(/\b\d+(?:\.\d+)*\b/g) || [];
  for (const n of nums) {
    tokens.push(n);
  }

  // 3. Preserve ASCII identifiers + split camelCase / snake_case / kebab-case
  const idents = normalized.match(/[A-Za-z_][A-Za-z0-9_-]{1,}/g) || [];
  for (const raw of idents) {
    const lower = raw.toLowerCase();
    if (!STOP_WORDS.has(lower)) {
      tokens.push(lower);
    }
    const parts = splitIdentifierParts(raw);
    for (const part of parts) {
      if (part !== lower) {
        tokens.push(part);
      }
    }
  }

  // 4. Chinese continuous bigrams (and single CJK char fallback for 1-char runs)
  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.push(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (!STOP_WORDS.has(bigram)) {
        tokens.push(bigram);
      }
    }
  }

  return tokens;
}

function computeTermFrequencies(tokens) {
  const tf = Object.create(null);
  for (const tok of tokens) {
    tf[tok] = (tf[tok] || 0) + 1;
  }
  return tf;
}

function getIndexPath(projectHash, env = process.env) {
  return path.join(getProjectMemoryDir(projectHash, env), 'bm25-index.json');
}

function buildDocFingerprint(doc) {
  return `${doc.version || 1}|${doc.updatedAt || ''}|${doc.title?.length || 0}|${doc.body?.length || 0}`;
}

function hydrateNullProtoTf(rawTf) {
  const tf = Object.create(null);
  if (!rawTf || typeof rawTf !== 'object') return tf;
  for (const [term, val] of Object.entries(rawTf)) {
    const num = Number(val);
    if (Number.isFinite(num) && num > 0) {
      tf[term] = num;
    }
  }
  return tf;
}

function loadOrUpdateIncrementalIndex(docs, { projectHash = '', persist = true, env = process.env } = {}) {
  let cachedDocs = Object.create(null);
  let indexPath = '';
  let dirty = false;

  if (projectHash && persist) {
    indexPath = getIndexPath(projectHash, env);
    if (fs.existsSync(indexPath)) {
      const parsed = tryParseJson(fs.readFileSync(indexPath, 'utf8'));
      if (parsed.ok && parsed.value && parsed.value.version === 1 && parsed.value.docs && typeof parsed.value.docs === 'object') {
        for (const [docId, rawDoc] of Object.entries(parsed.value.docs)) {
          if (rawDoc && typeof rawDoc === 'object' && rawDoc.tf && typeof rawDoc.tf === 'object') {
            cachedDocs[docId] = {
              ...rawDoc,
              tf: hydrateNullProtoTf(rawDoc.tf),
            };
          }
        }
      } else {
        dirty = true;
      }
    } else {
      dirty = true;
    }
  }

  const nextDocs = Object.create(null);
  const activeIds = new Set();

  for (const doc of docs) {
    activeIds.add(doc.id);
    const fp = buildDocFingerprint(doc);
    const existing = Object.hasOwn(cachedDocs, doc.id) ? cachedDocs[doc.id] : null;
    if (existing && existing.fp === fp && existing.tf) {
      nextDocs[doc.id] = existing;
      continue;
    }
    dirty = true;
    const titleTokens = tokenizeBilingual(doc.title || '');
    const tagTokens = tokenizeBilingual((doc.tags || []).join(' '));
    const bodyTokens = tokenizeBilingual(doc.body || '');
    // Weight title 2x and tags 1.5x (approximated via repetition)
    const allTokens = [...titleTokens, ...titleTokens, ...tagTokens, ...bodyTokens];
    const pathTokens = extractPaths(`${doc.title || ''}\n${doc.body || ''}`);
    nextDocs[doc.id] = {
      id: doc.id,
      fp,
      length: allTokens.length,
      tf: computeTermFrequencies(allTokens),
      pathTokens,
    };
  }

  for (const oldId of Object.keys(cachedDocs)) {
    if (!activeIds.has(oldId)) {
      dirty = true;
    }
  }

  const df = Object.create(null);
  let totalLen = 0;
  const docList = Object.values(nextDocs);
  for (const item of docList) {
    totalLen += item.length;
    for (const term of Object.keys(item.tf)) {
      df[term] = (df[term] || 0) + 1;
    }
  }
  const docCount = docList.length;
  const avgDocLen = docCount > 0 ? totalLen / docCount : 1;

  const indexData = {
    version: 1,
    updatedAt: new Date().toISOString(),
    docCount,
    avgDocLen,
    df,
    docs: nextDocs,
  };

  if (indexPath && persist && dirty) {
    atomicWriteFile(indexPath, `${JSON.stringify(indexData, null, 2)}\n`);
  }

  return indexData;
}

function computeSourceTrust(doc) {
  if (doc.pinned) return SOURCE_TRUST_WEIGHTS.pinned;
  if (doc.kind === 'session-digest') return SOURCE_TRUST_WEIGHTS['session-digest'];
  if (doc.kind === 'instinct') return SOURCE_TRUST_WEIGHTS.instinct;
  return SOURCE_TRUST_WEIGHTS[doc.source] || 1.0;
}

function computeTimeDecay(doc, nowMs = Date.now()) {
  if (doc.pinned) return 1.0;
  const rawTs = doc.updatedAt || doc.createdAt;
  if (!rawTs) return 0.9;
  const tsMs = Date.parse(rawTs);
  if (!Number.isFinite(tsMs)) return 0.9;
  const ageDays = Math.max(0, (nowMs - tsMs) / (86400 * 1000));
  return Number((0.75 + 0.25 * Math.exp(-ageDays / 30)).toFixed(4));
}

function scoreBM25Candidates(query, docs, {
  projectHash = '',
  persistIndex = true,
  k1 = 1.5,
  b = 0.75,
  nowMs = Date.now(),
  env = process.env,
} = {}) {
  const queryTokens = Array.from(new Set(tokenizeBilingual(query)));
  if (queryTokens.length === 0 || !Array.isArray(docs) || docs.length === 0) {
    return [];
  }

  const queryPaths = new Set(extractPaths(query));
  const index = loadOrUpdateIncrementalIndex(docs, { projectHash, persist: persistIndex, env });
  const N = Math.max(1, index.docCount);
  const avgdl = Math.max(1, index.avgDocLen);

  const scored = [];
  for (const doc of docs) {
    const idxDoc = Object.hasOwn(index.docs, doc.id) ? index.docs[doc.id] : null;
    if (!idxDoc || !Number.isFinite(idxDoc.length) || idxDoc.length <= 0) continue;

    let bm25Raw = 0;
    const matchedTokens = [];
    for (const term of queryTokens) {
      const freq = Object.hasOwn(idxDoc.tf, term) ? Number(idxDoc.tf[term]) : 0;
      if (!Number.isFinite(freq) || freq <= 0) continue;
      matchedTokens.push(term);
      const docFreq = Object.hasOwn(index.df, term) ? Number(index.df[term]) : 0;
      const safeDocFreq = Number.isFinite(docFreq) && docFreq > 0 ? docFreq : 0;
      const idf = Math.log(1 + (N - safeDocFreq + 0.5) / (safeDocFreq + 0.5));
      const denom = freq + k1 * (1 - b + b * (idxDoc.length / avgdl));
      bm25Raw += idf * ((freq * (k1 + 1)) / denom);
    }

    if (!Number.isFinite(bm25Raw) || bm25Raw <= 0) continue;

    let pathBoost = 0;
    if (queryPaths.size > 0 && Array.isArray(idxDoc.pathTokens)) {
      for (const dp of idxDoc.pathTokens) {
        if (queryPaths.has(dp)) {
          pathBoost = 0.8;
          break;
        }
      }
    }

    const trustWeight = computeSourceTrust(doc);
    const timeDecay = computeTimeDecay(doc, nowMs);
    const finalScore = Number(((bm25Raw + pathBoost) * trustWeight * timeDecay).toFixed(4));
    if (!Number.isFinite(finalScore) || finalScore <= 0) continue;

    scored.push({
      doc,
      bm25Raw: Number(bm25Raw.toFixed(4)),
      pathBoost,
      trustWeight,
      timeDecay,
      finalScore,
      matchedTokens,
    });
  }

  scored.sort((a, bItem) => {
    if (bItem.finalScore !== a.finalScore) return bItem.finalScore - a.finalScore;
    return String(bItem.doc.updatedAt || '').localeCompare(String(a.doc.updatedAt || ''));
  });

  return scored;
}

module.exports = {
  tokenizeBilingual,
  extractPaths,
  loadOrUpdateIncrementalIndex,
  scoreBM25Candidates,
};
