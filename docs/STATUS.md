# STATUS

## Current Phase

- Phase: **Published v4.1.0 (`boring-is-all-you-need` — Two-Layer Eval Suite: 30-Session Governance Stress + Live `GLM-5.3-Flash` Pi Benchmark)**
- Last Updated: 2026-11-28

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
