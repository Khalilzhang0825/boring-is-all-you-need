# PRD — Boring Harness (`boring-is-all-you-need` v4.0.0)

## Goal

Evolve `boring-is-all-you-need` into an open-source, **zero-dependency, local-first, cross-host Agent Harness with Governed RSI (Recursive Self-Improvement)** for **Claude Code**, **Antigravity**, **Codex**, and **Pi Agent**. The harness enforces engineering discipline, session continuity, and deterministic safety/quality guards with minimal context overhead—and learns from repeated mistakes only through an auditable, gated loop (`Observe → Propose → Eval-Gate → Promote / Rollback`).

## Target Users

- Individual developers and teams using Claude Code, Antigravity, Codex, and/or Pi Agent on macOS, Linux, or Windows who want deterministic guardrails without heavy runtimes, cloud lock-in, or opaque prompt bloat.
- Existing `boring-is-all-you-need` v1–v3 users upgrading to a cross-host, governed architecture.

## Scope

1. **Open-Source Core + Adapter Cross-Host Harness**
   - Strictly Node.js `>= 20` standard library (zero external npm dependencies), cross-platform (macOS / Linux / Windows).
   - Compact neutral default global rules (`core/rules/global.core.md`, English, strictly `<= 75` lines) plus optional Chinese rule pack (`core/rules/global.zh-CN.md`), selectable via `--rules <en|zh-CN|path>` or `HARNESS_RULES_FILE` / `HARNESS_RULES_LANG`.
   - Thin adapters for Claude Code, Antigravity, Codex, and Pi Agent preserving user configs and supporting safe preview (`status`, `diff`, `install --dry-run`), atomic backup/install (`install --apply`), verification (`doctor`, `hud`), skill deduplication (`skills dedupe`), and exact restoration (`rollback`), all sandboxable via `--home <dir>`.
2. **Governed RSI Loop (`Observe → Propose → Eval-Gate → Promote / Rollback`)**
   - **Observe & Cluster**: Record deterministic trajectories (`guard-block`, `guard-warn`, `tool-failure`, `silent-failure`, `user-correction`) into per-project `observations.jsonl`, and cluster recurring failure patterns across sessions and projects. `Stop` hooks observe only—never silently self-modifying active rules or instincts.
   - **Propose**: CLI (`harness evolve propose|list|diff|eval|promote|reject|rollback`) turns threshold-meeting clusters into structured candidate proposals (`instinct`, `guard-tuning`, `skill-route`) showing evidence count, sessions/projects, expected gain, and estimated token delta.
   - **Eval-Gate**: Promotion is blocked unless deterministic gates pass: budget checks (`global.core.md <= 75` lines, active instinct count & token delta caps, zero secrets) and regression checks (zero regression on protected safety/quality cases, no increase in benign false positive rate).
   - **Promote / Rollback & Telemetry**: Explicit approval promotion with versioned snapshots for one-command rollback, surfaced in `harness hud`.
3. **Public Reproducible Eval Benchmark (`evals/`)**
   - One-command offline deterministic benchmark (`npm run eval`) covering 24+ real AI coding scenarios (positives, negatives/benign controls, compaction recovery, cross-host parity, cross-host skill dedupe, and RSI recurrence convergence + bad-proposal rejection).
   - Outputs Markdown + JSON comparison reports across **Baseline (No Harness)** vs **Static Harness** vs **Harness + Governed RSI**: Recall, False Positive Rate (FPR), always-on context overhead (lines & estimated tokens), RSI repeat-mistake convergence, and hook latency (`p50` / `p95` ms).
4. **Open-Source Packaging & Release Hygiene**
   - Bilingual `README.md` and `README.zh-CN.md`, MIT `LICENSE`, CI workflow, and automated `npm run audit:release` hygiene gate (desensitization, secret scan, silent-failure scan, line budget, unit tests, evals).

## Non-Goals

- No external npm dependencies, LLM API calls inside hooks, or cloud memory backends.
- No silent autonomous rewriting of repository code, global rules, or `~/.codex/config.toml` / global `git config`.
- Local memory vault and governed instincts complement (never replace) repo-local `docs/{PRD,SPEC,STATUS,DECISIONS,HANDOFF}.md`.

## Acceptance Criteria

1. Zero personal hardcoded user names or machine-specific home paths in shipped code, tests, scripts, and docs; `package.json` ready for public OSS release.
2. `core/rules/global.core.md` and `core/rules/global.zh-CN.md` both strictly `<= 75` lines.
3. All unit/integration tests (`npm test`), including Governed RSI and cross-platform Windows portability tests, pass with `0` failures and `0` skips.
4. `npm run eval` runs offline deterministically and outputs verifiable JSON + Markdown reports.
5. `npm run audit:release` passes cleanly without modifying the developer's real `$HOME`.
