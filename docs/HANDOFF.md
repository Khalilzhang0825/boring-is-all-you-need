# HANDOFF

## 2026-11-14 — Harness v2.0.0 Core + Adapter Delivery & Hardening

- Delivered `core/rules/global.core.md`, `core/templates/docs/`, `core/memory/` (Vault, Session snapshots, Instincts, secret scanner, multi-host transcript usage parser), `core/hooks/` (`H01`–`H22`, `SF01`–`SF04`), and `adapters/{claude,antigravity,codex}`.
- Verified strict Claude Zod & Codex `0.167.0` 8-event schemas, Antigravity `PostToolUse` `{}` + `PreInvocation` flush, compaction recovery, and sandbox `--home` lifecycle (`dry-run` → `apply` → `doctor` → `rollback`).

## 2026-11-15 — Windows Portability & Portable Bundle Exporter

- Added cross-platform `HOME`/`USERPROFILE` resolution, POSIX forward-slash hook commands, CRLF normalization, `adapters/codex/git-pre-commit.cmd`, `win32` case-insensitive path matching, PowerShell/CMD destructive command guards, and `scripts/export-windows-bundle.js`.

## 2026-11-17 — Cross-Host Skill Deduplication & CLI-Only Notification Scoping

- Added `core/skills/dedupe.js`, `harness skills dedupe`, `doctor` duplicate check, `[ReplyStatus]` status echo, and CLI-only `H22` notification scoping.

## 2026-11-28 — Open-Source Release (`boring-is-all-you-need` v4.0.0), Pi Adapter, Governed RSI & Public Evals

- **Completed (Zero changes to host `$HOME`)**:
  - **Desensitization & OSS Packaging**: Added `core/constants.js` (`boring-is-all-you-need` v4.0.0 / `Boring Harness` / `boring-harness`), neutral bilingual rule packs (`core/rules/global.core.md` EN + `core/rules/global.zh-CN.md` zh-CN via `--rules`), public `package.json`, MIT `LICENSE`, and `.github/workflows/ci.yml`.
  - **Pi Agent Adapter**: Added `adapters/pi/{hook-entry,manifest}.js` (`--targets pi|all`), wired into `adapters/installer.js` and `bin/harness.js`, and used as the Layer 2 clean-room A/B/C evaluation baseline.
  - **Governed RSI & Hardening**: Implemented `core/evolve/{cluster,proposals,gate,index}.js` (`Observe → Propose → Eval-Gate → Promote / Rollback`) with payload+evidence secret scanning, ReDoS/warn-FPR/skill-route validation, cross-`cwd` projectHash fidelity, surgical non-clobbering rollback, `harness evolve` CLI (`--tokens`), and HUD RSI telemetry.
  - **Reproducible Evals**: Built `evals/{pi-cleanroom,scenarios,runner}.js` (29 scenarios, separate Static vs RSI latency, `Bare Pi` vs `Pi + Static Harness` vs `Pi + Harness + Governed RSI`) generating `evals/results/latest.{json,md}`.
  - **Docs & Audit**: Authored `README.md`, `README.zh-CN.md`, and `scripts/release-audit.js` (`npm run audit:release`).

## 2026-11-28 — v4.1.0 Two-Layer Eval Benchmark (30-Session Stress + Live `GLM-5.3-Flash` Pi Runs)

- Added `evals/stress-rsi.js` (30-session Ungoverned Auto-RSI vs Governed RSI stress test integrated into `npm run eval`) and `evals/live-tasks.js` + `evals/live-runner.js` (`npm run eval:live`).
- Captured real `GLM-5.3-Flash` A/B/C end-to-end results in `evals/results/live-latest.{md,json}` (Bare Pi 66.7% with 2 escaped violations vs Static 100% / 0 escapes vs Governed RSI 83.3% with live RSI guard interception on `LIVE-06`).
- Updated `README.md` and `README.zh-CN.md`, verified `npm test` (71/71) + `npm run audit:release` (7/7), and published `v4.1.0` to GitHub.

## 2026-12-15 — v5.1.0 Output Contract Upgrade & Deterministic Eval Closure

- **Delivered (Spec #31 / Tickets #32–#36, Zero changes to host `$HOME`)**:
  - **Bilingual `§1 Output Contract` (`#32`)**: Upgraded `core/rules/global.{core,zh-CN}.md` to `42L / 42L` (`<= 75L`) with 6 structured clauses (Decision Budget, Dual-Track Progress & Status Anchors, Structured Synthesis & Blocking-Last, Plain Language & Load-Bearing Floor, Anti-Fluff Blacklist, Deliverables & Escape Hatches) and verified 4-host loading parity.
  - **Zero-Tax Compaction Re-Anchor (`#33`, ADR-0005)**: Added a single-line Output Contract re-anchor to `buildPostCompactBanner` (`core/hooks/lifecycle.js`) with zero per-turn `UserPromptSubmit` token tax; recorded rationale in `docs/adr/0005-zero-tax-output-contract-delivery.md`, `GLOSSARY.md`, and `docs/research/ai-output-conciseness-constraints.md`.
  - **Deterministic Two-Layer Output Contract Evals (`#34`, `#35`)**: Added zero-dependency bilingual 5-check evaluator + 24-fixture benchmark (`evals/output-contract.js`), wired into Layer 1 (`evals/runner.js`, Part C `24/24` / `100%`) and Layer 2 (`evals/live-runner.js`, per-task Output Tokens & Output Contract Compliance Rate).
  - **v5.1.0 Release Closeout (`#36`)**: Aligned `5.1.0` across `package.json`, `core/constants.js`, `scripts/templates/install-windows.ps1`, `README.md`, `README.zh-CN.md`, `docs/STATUS.md`, and regenerated `evals/results/latest.{json,md}`; refactored `tests/v5-e2e-acceptance.test.js` to align dynamically against `package.json`'s `version` as the single source of truth.
- **Verification**: `npm test` (`165/165`), `npm run eval` (`29` scenarios + `30`-session stress + `24/24` Output Contract fixtures), and `npm run audit:release` (`7/7`) all passed.

## 2026-12-21 — v5.2.0 Gated First-Principles Protocol, Stuck-Circuit Breaker & Release Closeout

- **Delivered (Spec #37 / Tickets #38–#41, Zero changes to host `$HOME`)**:
  - **Domain Terms & ADR-0006 (`#37`)**: Recorded **First-Principles Gate**, **Minimum Baseline**, and **Stuck-Circuit Breaker** in `GLOSSARY.md` and `docs/adr/0006-gated-first-principles-and-loop-breaker.md`.
  - **Bilingual `§2 First-Principles Gate` & Starter Templates (`#39`)**: Added selective First-Principles Gate to `core/rules/global.{core,zh-CN}.md` (`45L / 45L <= 50L`) preserving `§3.1 Search-First` for routine tasks and leaving `§1 Output Contract` / `PostCompact` untouched; added zero-idle-cost goal/baseline/assumption prompts to `core/templates/docs/{PRD,DECISIONS}.md` without mutating existing project docs.
  - **Deterministic `H03` Stuck-Circuit Breaker (`#38`)**: Added bounded `loopBreaker` state (`core/hooks/lib/state.js`, `core/hooks/lifecycle.js`) detecting `>= 3` consecutive matching failures and `>= 3` same-file edit-failure cycles alongside 5-identical-call compatibility, emitting a single non-blocking 3-line `[Loop Warning]` reset prompt with `#3/#5/#7` cooldown throttling, instant reset on passing verification/compaction/`SessionEnd`, and 4-host parity.
  - **Layer 1 Eval Expansion (`#40`)**: Added `CTX-04`, `CTX-05`, and `FP-07` (normal TDD zero-FPR control) in `evals/scenarios.js` (`32` total scenarios: `5/5` continuity, `0/7` benign FPR) and regression tests in `tests/evals.test.js`.
  - **v5.2.0 Release Closeout (`#41`)**: Aligned `5.2.0` across `package.json`, `core/constants.js`, `scripts/templates/install-windows.ps1`, `README.md`, `README.zh-CN.md`, `docs/STATUS.md`, and `docs/HANDOFF.md`; updated `tests/v5-e2e-acceptance.test.js` to validate `5.2.0`, dynamic rule line count (`<= 50L`), `continuityTotal >= 5`, and `benignTotal >= 7`; regenerated `evals/results/latest.{json,md}` and synced README benchmark metrics verbatim.
- **Verification**: `npm test` (`172/172`), `npm run eval` (`32` scenarios + `30`-session stress + `24/24` Output Contract fixtures, `45L / ~2067 tok`), and `npm run audit:release` (`7/7`) all passed.
