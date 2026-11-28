# DECISIONS

## 2026-11-14 — Core + Adapter Architecture (Zero External Dependencies)

- **Choice**: Keep global rules, memory engine, lifecycle hooks, and deterministic safety guards in zero-dependency Node.js `>= 20` CommonJS under `core/`; keep `adapters/{claude,antigravity,codex,pi}` thin for host protocol translation and manifest deployment.
- **Reason**: Host hook protocols diverge significantly (Claude Zod JSON, Antigravity camelCase protojson, Codex `0.167.0` strict 8-event schemas, Pi Agent native extension events). A shared core avoids duplicated guard logic while zero dependencies guarantee fast cold-start on macOS, Linux, and Windows.
- **Trade-off**: Each host requires an adapter contract test suite in `tests/adapters-install.test.js`.

## 2026-11-14 — Hybrid Memory (`docs/` + Local Memory Vault)

- **Choice**: Project source-of-truth stays in repo-local `docs/{PRD,SPEC,STATUS,DECISIONS,HANDOFF}.md`; cross-session snapshots, cross-host handoffs, and instincts live under `~/.local/share/boring-harness/` (isolated by `projectHash`, overridable via `HARNESS_DATA_DIR`).
- **Reason**: Prevents local memory files from replacing auditable repository docs while bridging compaction/host switches; wraps `latest-session.md` with a Stale-Replay Guard and enforces secret scanning (`SECRET_DETECTED`) before writes.
- **Trade-off**: Requires periodic pruning (30-day session snapshots, 14-day runtime states).

## 2026-11-14 — Embedded Zero-LLM Silent Failure Hunter (`SF01`–`SF04`)

- **Choice**: Deterministic static patterns in `core/hooks/guards/silent-failure-detector.js` catch empty `catch {}`, Python `except: pass`, `.catch(() => [])`, and Go `_ = ...` without invoking an LLM; warns on `PostToolUse` and blocks once on `Stop` (`stopIteration > 1` degrades to allow to prevent infinite loops).
- **Reason**: Zero latency/API cost overhead while eliminating the most common silent-error failure modes.
- **Trade-off**: Intentional exceptions can be documented inline with `intentional` / `expected` / `ignore` comments.

## 2026-11-14 — Antigravity `PreInvocation` Context Flush & Codex Native 8-Event Alignment

- **Choice**: For Antigravity, `PostToolUse` strictly emits `{}` while buffering non-blocking warnings to `state.pendingContext` for flush on the next `PreInvocation` `injectSteps`. For Codex `0.167.0`, all 8 native events are wired with strict `additionalProperties: false` output schemas alongside `git-pre-commit.{sh,cmd}`.
- **Reason**: Guarantees zero host schema rejections while preserving consistent guardrails across hosts.

## 2026-11-28 — Open-Source v4.0.0 (`boring-is-all-you-need`), Pi Clean-Room Baseline & Strict Governed RSI

- **Choice**:
  1. Publish under `boring-is-all-you-need` v4.0.0 (`Boring Harness` / slug `boring-harness`, superseding `v3.0.1` cleanly via SemVer major bump) with default data dir `~/.local/share/boring-harness` and `HARNESS_DATA_DIR` override.
  2. Add lightweight **Pi Agent** adapter (`adapters/pi/`) and use it as the Layer 2 end-to-end A/B/C clean-room evaluation baseline (`Bare Pi` vs `Pi + Static Harness` vs `Pi + Harness + Governed RSI`) to eliminate proprietary host black-box interference.
  3. Ship neutral English `core/rules/global.core.md` (33 lines) as default alongside `core/rules/global.zh-CN.md` (33 lines), selectable via `--rules en|zh-CN|<path>`.
  4. Enforce strict **Governed RSI** (`Observe → Propose → Eval-Gate → Promote / Rollback`): `Stop` hooks observe only; promotions require passing deterministic secret (payload + evidence), line/token budget, ReDoS/specificity, regression, and zero-FPR (allow + zero warnings) gates, with surgical non-clobbering rollback snapshots.
- **Reason**: Eliminates black-box prompt drift and gives the open-source community 100% offline, reproducible benchmark evidence.
