# STATUS

## Current Phase

- Phase: **Ready for Release v5.2.0 (`boring-is-all-you-need` — Gated First-Principles Protocol, Deterministic H03 Stuck-Circuit Breaker & Starter Templates)**
- Last Updated: 2026-12-21

## 2026-12-21（v5.2.0 — 第一性原理闸门、H03 确定性防卡死熔断与零闲置成本项目模板）

### Completed

- **Domain Model & ADR-0006 (`#37`)**:
  - Recorded **First-Principles Gate**, **Minimum Baseline**, and **Stuck-Circuit Breaker** in `GLOSSARY.md` and documented the zero-daily-tax three-layer architecture rationale in `docs/adr/0006-gated-first-principles-and-loop-breaker.md`.
- **Bilingual `§2 First-Principles Gate` & Starter Doc Templates (`#39`)**:
  - Added the selective `§2` First-Principles Gate clause to `core/rules/global.core.md` and `core/rules/global.zh-CN.md` (`45L / 45L`, strictly within the `<= 50L` cap), keeping routine work on `§3.1 Search-First` fast reuse and leaving `§1 Output Contract` and `PostCompact` untouched.
  - Added lightweight solution-free goal, **Minimum Baseline** delta, and riskiest-assumption validation prompts to `core/templates/docs/PRD.md` and `core/templates/docs/DECISIONS.md` without modifying existing project docs, verified across all 4 hosts (`tests/memory.test.js`).
- **Deterministic `H03` Stuck-Circuit Breaker (`#38`)**:
  - Upgraded `core/hooks/lib/state.js` and `core/hooks/lifecycle.js` with bounded, backward-compatible `loopBreaker` state detecting semantic failure streaks (`>= 3` consecutive matching error category or target) and same-file edit-failure thrash (`>= 3` cycles) alongside backward-compatible 5-identical-call detection.
  - Emits at most one non-blocking (`decision: 'allow'`) concise 3-line English `[Loop Warning]` reset prompt per `PostToolUse`, applies `#3/#5/#7` failure cooldown isolated from context-watermark throttling, resets immediately on passing verification commands / post-compaction / `SessionEnd`, and delivers cleanly across Claude Code, Antigravity, Codex, and Pi Agent (`tests/hooks-context.test.js`).
- **Layer 1 Stuck-Circuit Breaker & Normal TDD Zero-FPR Scenarios (`#40`)**:
  - Added `CTX-04` (3-cycle same-file Edit → failing test thrash), `CTX-05` (3 consecutive matching error-category failures), and `FP-07` (normal red-red-green TDD zero-FPR & clean post-pass reset) to `evals/scenarios.js` (`32` total scenarios) with regression tests in `tests/evals.test.js`.
- **v5.2.0 Release Alignment, Eval Snapshot Regeneration & Full Audit Closeout (`#41`)**:
  - Unified `5.2.0` version identifiers across `package.json`, `core/constants.js`, `scripts/templates/install-windows.ps1`, `README.md`, `README.zh-CN.md`, `docs/STATUS.md`, and appended the `v5.2.0` entry to `docs/HANDOFF.md`.
  - Refactored `tests/v5-e2e-acceptance.test.js` to validate `5.2.0` dynamically against `package.json`, verify snapshot `alwaysOnRulesLines` dynamically against `core/rules/global.core.md` (`<= 50L`), and assert `continuityTotal >= 5` and `benignTotal >= 7`.
  - Regenerated `evals/results/latest.{json,md}` (`v5.2.0`, `32` scenarios, `45L / ~2067 tok`) and synced README Layer 1 benchmark figures verbatim.

### Verification Summary (v5.2.0)

- `npm test`: `172/172` passed, `0` failed, `0` skipped.
- `npm run eval`: PASS (`32` scenarios + `30`-session stress + `24/24` / `100%` Output Contract fixtures, `45L / ~2067 tok`).
- `npm run audit:release`: PASS (`7/7`).

## 2026-12-15（v5.1.0 — Output Contract 升级、压缩单行重锚与确定性双层评测闭环）

### Completed

- **Bilingual `§1 Output Contract` Upgrade & 4-Host Parity (`#32`)**:
  - Refined `core/rules/global.core.md` and `core/rules/global.zh-CN.md` to `42L / 42L` (`<= 75L` hard budget) with 6 structured clauses: Decision Budget reply scaling, Dual-Track Progress & Status Anchors (`✅ · 🟡 · ⬜` + standalone `🔴` blocker line), Structured Synthesis & Blocking-Last, Plain Language & Load-Bearing Floor (`path:line`, negations, numbers, verbatim errors), Anti-Fluff Blacklist, and Deliverables & Automatic Escape Hatch.
  - Verified clean native loading across Claude Code, Antigravity, Codex, and Pi Agent (`tests/memory.test.js`).
- **Zero-Tax `PostCompact` Single-Line Re-Anchor (`#33`, ADR-0005)**:
  - Appended a 1-line Output Contract re-anchor inside `buildPostCompactBanner` (`core/hooks/lifecycle.js`) so compaction recovery automatically re-anchors reply discipline without per-turn `UserPromptSubmit` token tax or disturbing optional `[ReplyStatus]` footers (`tests/hooks-context.test.js`).
  - Documented architecture rationale and domain terms in `docs/adr/0005-zero-tax-output-contract-delivery.md`, `GLOSSARY.md`, and `docs/research/ai-output-conciseness-constraints.md`.
- **Deterministic Bilingual Output Contract Checker & Two-Layer Eval Wiring (`#34`, `#35`)**:
  - Built zero-dependency bilingual 5-check evaluator and 24-fixture benchmark corpus (`evals/output-contract.js`, `tests/output-contract.test.js`) covering no filler opener, blocking question last (with `> 📎` footer exemption), anti-fluff blacklist, load-bearing floor, and flat-list visual cap (`<= 5` with Escape Hatch).
  - Wired Output Contract evaluation into Layer 1 (`evals/runner.js`, Part C 24/24 deterministic fixture gate) and Layer 2 (`evals/live-runner.js`, per-task Output Tokens & Output Contract Compliance Rate) with full unit/integration tests (`tests/evals.test.js`).
- **v5.1.0 Release Alignment, Dynamic Acceptance Refactor & Full Audit (`#36`)**:
  - Unified `5.1.0` version identifiers across `package.json`, `core/constants.js`, `scripts/templates/install-windows.ps1`, `README.md`, `README.zh-CN.md`, `docs/STATUS.md`, `docs/HANDOFF.md`, and regenerated `evals/results/latest.{json,md}` (`42L` global rules + `24/24` / `100%` Output Contract benchmark).
  - Refactored `tests/v5-e2e-acceptance.test.js` to align dynamically against `package.json`'s `version` as the single source of truth (while explicitly asserting `5.1.0` and Output Contract snapshot artifacts).

### Verification Summary (v5.1.0)

- `npm test`: `165/165` passed, `0` failed, `0` skipped.
- `npm run eval`: PASS (`29` scenarios + `30`-session stress + `24/24` / `100%` Output Contract fixtures, `42L / ~1850 tok`).
- `npm run audit:release`: PASS (`7/7`).

## 2026-12-14（v5.0.0 — 受控自进化闭环加固、跨宿主双层记忆与 BM25 召回、可选异步 Distillation Worker 与 Codex 只读导入）

### Completed

- **Phase 1 — Governed RSI & Hook Reliability (`feat/phase1-rsi`, #15–#20)**:
  - Unified 8,000-char `fitFinalContextOutput` / `loadSessionStartBundle` output budget wrapper, pending-first vault handoff search, and shared handoff ID deduplication across `docs/HANDOFF.md` and vault.
  - Filtered failed/blocked edits out of `state.editedFiles`/`sessionEditedFiles`; set H13 check-only by default, `[ReplyStatus]` opt-in, H12 `strict`-only, and H07 capped at 1 high-confidence match with cross-event dedup.
  - Added multi-line PEM/YAML + single-line pre-disk secret redaction (`core/memory/secrets.js`), root-cause error clustering with `attemptId` & deterministic repair-evidence gating (`core/evolve/cluster.js`), project-scoped proposal keys/overrides + Eval-Gate convergence (`core/evolve/{proposals,gate,index}.js`), single-line `SessionStart` RSI notice, `harness evolve review`, and dynamic eval aggregation.
- **Phase 2 — Cross-Host Two-Tier Memory, BM25 Auto-Recall & Host-Assisted Distillation (`feat/phase2-memory`, #21–#25)**:
  - Built two-tier User/Project Memory storage (`core/memory/user-memory.js`), Private Workspace zero-pollution isolation (`core/memory/private-workspace.js`), 3-step scope classifier + 4-tier conflict precedence + Pinned Memory protection (`core/memory/classify.js`), and zero-git rolling snapshots/rollback (`core/memory/snapshots.js`) with v4.1 read-only compat.
  - Added 4-section `<= 2,000`-char User Memory Summary & deterministic `Stop` Recent Activity Map (`core/memory/activity-map.js`), zero-dep bilingual BM25 engine & `<= 250`-token project-scoped auto-recall with ADR-0003 read-only boundary + redacted Recall Receipts (`core/memory/{bm25,recall}.js`), standardized Distillation pack/validate/apply pipeline (`core/memory/distill.js`), and concise bilingual global rules guidance (`40L / 40L <= 75L`).
- **Phase 3 — Optional Async Distillation Worker, Codex Read-Only Import & v5.0.0 Closeout (`feat/phase3-worker`, #26–#29)**:
  - Added one-way strictly read-only Codex `memories_v2` import (`core/memory/codex-import.js`) and real Phase 2 bridge (`core/memory/phase2-bridge.js`) with multi-line secret redaction, Pinned Memory preservation, ADR-0003 boundary, and composite `scope: 'all'` snapshot rollback.
  - Added optional default-OFF detached async Distillation Worker (`core/memory/distill-worker.js`, `http` native-fetch & headless `command` drivers) with atomic locking, cooldown/retry bounds, strict `HARNESS_DISTILL_WORKER_ACTIVE=1` anti-recursion short-circuit, fail-silent fault isolation, and redacted `hud`/`doctor` telemetry.
  - Unified `5.0.0` version identifiers across `package.json`, `core/constants.js`, `scripts/templates/install-windows.ps1`, `README.md`, `README.zh-CN.md`, and `evals/results/latest.{json,md}`; added cross-phase v5.0.0 E2E acceptance suite (`tests/v5-e2e-acceptance.test.js`).

## 2026-11-28（v4.1.0 — 双层 Eval 升级：30 会话无门禁 vs 受控自进化压测 + 真实 GLM-5.3-Flash 端到端实测）

### Completed

- **Layer 1 Upgrade (`evals/stress-rsi.js` + `evals/runner.js`)**: Added 30-session governance stress comparison (`Bare Pi` vs `Static Harness` vs `Ungoverned Auto-RSI` vs `Boring Harness + Governed RSI`) proving 103× less context bloat (`+36 tok` vs `+3,718 tok`), `0%` vs `33.3%` post-evolution FPR, and `0` vs `2` leaked secret files.
- **Layer 2 Live Pi + LLM Benchmark (`evals/live-tasks.js` + `evals/live-runner.js`, `npm run eval:live`)**: Built zero-dependency OpenAI/GLM-compatible 4-tool Pi runner across 6 coding trap tasks and executed real empirical A/B/C runs on `GLM-5.3-Flash` (`evals/results/live-latest.{md,json}`).
- **README & Release Sync**: Integrated both Layer 1 and real Layer 2 empirical tables (with transparent variance and token trade-off notes) into `README.md` and `README.zh-CN.md`.

## 2026-11-28（v4.0.0 — 开源产品化、Pi 洁净适配器、Governed RSI 与公开 Eval 基准）

### Completed

- **Phase 1 — Open-Source Readiness & Desensitization**:
  - Added `core/constants.js` unifying package/brand/plugin/dataDir naming (`boring-is-all-you-need` / `Boring Harness` / `boring-harness`) while retaining `HARNESS_DATA_DIR` override.
  - Replaced `core/rules/global.core.md` (33 lines) with a neutral English engineering template and preserved `core/rules/global.zh-CN.md` (33 lines) selectable via `--rules en|zh-CN|<path>` or `HARNESS_RULES_LANG` / `HARNESS_RULES_FILE`.
  - Added lightweight **Pi Agent** adapter (`adapters/pi/{hook-entry,manifest}.js`) supporting native Pi extension events (`session_start`, `before_agent_start`, `tool_call`, `tool_result`, `session_before_compact`, `session_compact`, `agent_end`, `session_shutdown`) and CLI `--targets pi|all`.
  - Updated `package.json` for public OSS publishing, added MIT `LICENSE` and cross-OS GitHub Actions CI (`.github/workflows/ci.yml`), and desensitized all adapters, scripts, tests, and docs (zero writes to real `$HOME`).
- **Phase 2 — Governed RSI (`Observe → Propose → Eval-Gate → Promote / Rollback`)**:
  - Built `core/evolve/{cluster,proposals,gate,index}.js` with cross-session/cross-project clustering (`guard-block`, `guard-warn`, `tool-failure`, `silent-failure`, `user-correction`), structured candidate proposals (`instinct`, `guard-tuning`, `skill-route`), deterministic **Eval-Gate** (secret scan, line/token budget caps, guard regex specificity, safety regression & benign anti-FPR sandbox checks), pre-promotion snapshots, and one-command rollback.
  - Enforced strict Observe-only `Stop` behavior (no silent auto-activation of instincts); wired promoted `overrides.json` into `core/hooks/guards/index.js` and `core/hooks/lib/skill-router.js`.
  - Extended `bin/harness.js` with `harness evolve <observe|propose|list|diff|eval|promote|reject|rollback>` and added Governed RSI telemetry to `harness hud`.
- **Phase 3 — Reproducible Eval Benchmark (`evals/`)**:
  - Built `evals/pi-cleanroom.js`, `evals/scenarios.js` (28 deterministic scenarios across 7 categories), and `evals/runner.js` (`npm run eval`) comparing **Bare Pi (No Harness)** vs **Pi + Static Harness** vs **Pi + Harness + Governed RSI**.
  - Generated `evals/results/latest.json` and `evals/results/latest.md`.
- **Phase 4 — Open-Source Docs & Release Audit**:
  - Authored bilingual `README.md` and `README.zh-CN.md` with pain-point comparisons, Mermaid architecture & Governed RSI diagrams, real benchmark tables, 30-second quickstart, and v1 upgrade notes.
  - Added `scripts/release-audit.js` (`npm run audit:release`) covering desensitization, secret scan, silent-failure scan, rule line budgets, OSS package hygiene, unit tests, and evals.

### Pending / Next Steps

- Review release checklist and initialize/push to GitHub repository manually when ready (no `git push` performed).

### Verification Summary

- `npm test`: `71/71` passed, `0` failed, `0` skipped.
- `npm run eval`: 29 scenarios PASS (`100%` recall, `0%` FPR, `100%` RSI convergence across guard/route/instinct+rollback, `100%` bad-proposal rejection across 5/5 bad payloads, Pi in-process latency Static `p50=0.16ms`/`p95=0.29ms` vs RSI `p50=0.17ms`/`p95=0.32ms`).
- `npm run audit:release`: PASS (`7/7`, `0` warnings).

## 2026-11-17（v2.0.0 — Cross-Host Skill Dedupe & ReplyStatus）

- Added `core/skills/dedupe.js`, `harness skills dedupe`, `doctor` `cross-host-skill-duplicates` check, `[ReplyStatus]` single-line status echo, and CLI-only `H22` desktop notification scoping.
- Hardened Windows portability across `resolveHomeDir`, POSIX command path normalization, CRLF tolerance, `git-pre-commit.cmd`, PowerShell/CMD destructive command blocking, and `scripts/export-windows-bundle.js`.

## 2026-11-14（v2.0.0 — Core + Adapter Cross-Host Upgrade）

- Implemented Core + Adapter architecture for Claude Code, Antigravity, and Codex with local-first memory (`sessions`, `vault`, `instincts`), deterministic guards (`H08`–`H15`, `SF01`–`SF04`), and sandbox-safe `install`/`diff`/`doctor`/`hud`/`rollback`.
