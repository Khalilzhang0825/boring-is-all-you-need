#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CORE_RULES_MAX_LINES } = require('../core/constants');
const { findPotentialSecrets } = require('../core/memory/secrets');
const { scanSilentFailures } = require('../core/hooks/guards/silent-failure-detector');

const REPO_ROOT = path.resolve(__dirname, '..');
const IGNORE_DIRS = new Set(['.git', 'node_modules', 'dist']);

function walkFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function countLines(text) {
  const norm = String(text || '').replace(/\r\n/g, '\n');
  if (!norm) return 0;
  const parts = norm.split('\n');
  return norm.endsWith('\n') ? parts.length - 1 : parts.length;
}

function runAudit(options = {}) {
  const { skipTests = false, skipEval = false } = options;
  const checks = [];
  const allFiles = walkFiles(REPO_ROOT);

  // 1. Desensitization check (no personal names or local user paths in publishable files)
  const personalMatches = [];
  const personalRe = /\bkhalil\b|khalil-harness|\/Users\/zsh|[A-Z]:\\Users\\zsh/i;
  const ignoredLocalFiles = new Set(['CLAUDE.global.preview.md']);
  for (const file of allFiles) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
    if (rel === 'scripts/release-audit.js' || ignoredLocalFiles.has(rel)) continue;
    if (!/\.(js|json|md|sh|cmd|ps1|yml|yaml|txt)$/i.test(rel)) continue;
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Allow intentional negative assertion in tests/memory.test.js checking personal names are absent
      if (rel === 'tests/memory.test.js' && /assert\.equal\(\/khalil\/i\.test/.test(line)) {
        continue;
      }
      if (personalRe.test(line)) {
        personalMatches.push(`${rel}:${i + 1}`);
      }
    }
  }
  checks.push({
    name: 'desensitization',
    ok: personalMatches.length === 0,
    detail: personalMatches.length === 0
      ? '0 personal name/path references found across tracked source, docs, and tests'
      : `Found personal references at: ${personalMatches.slice(0, 10).join(', ')}`,
  });

  // 2. Secret scan (excluding synthetic fixtures in tests/, evals/scenarios.js, and secret detector tests)
  const secretHits = [];
  for (const file of allFiles) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
    if (rel.startsWith('tests/') || rel === 'evals/scenarios.js' || rel === 'core/memory/secrets.js') continue;
    if (!/\.(js|json|md|sh|cmd|ps1|yml|yaml)$/i.test(rel)) continue;
    const hits = findPotentialSecrets(fs.readFileSync(file, 'utf8'));
    if (hits.length > 0) {
      secretHits.push(`${rel} (${hits.map((h) => `${h.kind}:L${h.line}`).join(', ')})`);
    }
  }
  checks.push({
    name: 'zero-secrets',
    ok: secretHits.length === 0,
    detail: secretHits.length === 0 ? '0 potential secrets detected' : `Potential secrets in: ${secretHits.join('; ')}`,
  });

  // 3. Silent Failure Hunter across all JS modules
  const sfHits = [];
  let scannedJs = 0;
  for (const dirName of ['core', 'adapters', 'bin', 'evals', 'scripts']) {
    for (const file of walkFiles(path.join(REPO_ROOT, dirName))) {
      if (!file.endsWith('.js')) continue;
      scannedJs += 1;
      const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
      const hits = scanSilentFailures(fs.readFileSync(file, 'utf8'), rel);
      if (hits.length > 0) {
        sfHits.push(`${rel}: ${hits.map((h) => `${h.ruleId}@L${h.line}`).join(', ')}`);
      }
    }
  }
  checks.push({
    name: 'silent-failure-scan',
    ok: sfHits.length === 0,
    detail: sfHits.length === 0
      ? `Scanned ${scannedJs} JS files: 0 findings`
      : `Silent failure findings: ${sfHits.join('; ')}`,
  });

  // 4. Core rules line budget (EN + zh-CN <= 75 lines)
  const ruleFiles = ['core/rules/global.core.md', 'core/rules/global.zh-CN.md'];
  const ruleIssues = [];
  const ruleDetails = [];
  for (const rel of ruleFiles) {
    const abs = path.join(REPO_ROOT, rel);
    if (!fs.existsSync(abs)) {
      ruleIssues.push(`missing ${rel}`);
      continue;
    }
    const n = countLines(fs.readFileSync(abs, 'utf8'));
    ruleDetails.push(`${path.basename(rel)}=${n}L`);
    if (n <= 0 || n > CORE_RULES_MAX_LINES) {
      ruleIssues.push(`${rel} (${n}L > ${CORE_RULES_MAX_LINES}L)`);
    }
  }
  checks.push({
    name: 'rules-line-budget',
    ok: ruleIssues.length === 0,
    detail: ruleIssues.length === 0
      ? `${ruleDetails.join(', ')} (limit <= ${CORE_RULES_MAX_LINES}L)`
      : `Rule budget violation: ${ruleIssues.join(', ')}`,
  });

  // 5. Open-source package & hygiene files
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const hasDeps = (pkg.dependencies && Object.keys(pkg.dependencies).length > 0)
    || (pkg.devDependencies && Object.keys(pkg.devDependencies).length > 0);
  const missingFiles = ['LICENSE', 'README.md', 'README.zh-CN.md', '.gitignore', 'evals/results/latest.json', 'evals/results/latest.md']
    .filter((f) => !fs.existsSync(path.join(REPO_ROOT, f)));
  const pkgOk = !pkg.private && Boolean(pkg.license) && Boolean(pkg.bin && pkg.bin.harness) && !hasDeps && missingFiles.length === 0;
  checks.push({
    name: 'oss-package-hygiene',
    ok: pkgOk,
    detail: pkgOk
      ? `${pkg.name}@${pkg.version} (public, MIT, 0 deps, bilingual READMEs, eval artifacts present)`
      : `Issues: private=${Boolean(pkg.private)}, hasDeps=${hasDeps}, missing=[${missingFiles.join(', ')}]`,
  });

  // 6. Full unit/integration tests
  if (!skipTests) {
    const testRun = spawnSync(process.execPath, ['--test', ...walkFiles(path.join(REPO_ROOT, 'tests')).filter((f) => f.endsWith('.test.js'))], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    checks.push({
      name: 'unit-and-integration-tests',
      ok: testRun.status === 0,
      detail: testRun.status === 0 ? 'All tests passed' : `Tests failed (exit ${testRun.status}): ${(testRun.stderr || testRun.stdout).slice(-300)}`,
    });
  }

  // 7. Full Eval benchmark
  if (!skipEval) {
    const evalRun = spawnSync(process.execPath, [path.join(REPO_ROOT, 'evals', 'runner.js'), '--no-write', '--json'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 60000,
    });
    checks.push({
      name: 'reproducible-eval-benchmark',
      ok: evalRun.status === 0,
      detail: evalRun.status === 0 ? 'Eval benchmark passed all quality invariants' : `Eval failed (exit ${evalRun.status})`,
    });
  }

  const ok = checks.every((c) => c.ok);
  const warnings = [];
  if (fs.existsSync(path.join(REPO_ROOT, 'dist'))) {
    warnings.push('Local dist/ folder exists (ignored by .gitignore; do not include in git history).');
  }
  if (fs.existsSync(path.join(REPO_ROOT, 'CLAUDE.global.preview.md'))) {
    warnings.push('Legacy personal draft CLAUDE.global.preview.md exists locally (ignored by .gitignore; remove before archiving if unneeded).');
  }
  return { ok, checks, warnings };
}

if (require.main === module) {
  const args = new Set(process.argv.slice(2));
  const res = runAudit({
    skipTests: args.has('--skip-tests'),
    skipEval: args.has('--skip-eval'),
  });
  if (args.has('--json')) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    for (const c of res.checks) {
      console.log(`[${c.ok ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
    }
    for (const w of res.warnings) {
      console.log(`[WARN] ${w}`);
    }
    console.log(`\nRelease audit: ${res.ok ? 'PASS' : 'FAIL'} (${res.checks.filter((c) => c.ok).length}/${res.checks.length})`);
  }
  if (!res.ok) process.exitCode = 1;
}

module.exports = { runAudit };
