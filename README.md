<div align="center">

# Boring Harness (`boring-is-all-you-need`)

**Boring, deterministic engineering discipline for AI coding agents — across hosts, with zero dependencies and Governed RSI.**<br/>
One compact core for **Claude Code**, **Codex**, **Antigravity**, and **Pi Agent** — combining `<= 75`-line rules, deterministic safety/quality hooks, local-first memory, and an eval-gated self-improvement loop.

**English** | [简体中文](./README.zh-CN.md)

![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Node.js: >=20 (Zero Dependencies)](https://img.shields.io/badge/Node.js-%3E%3D20%20(zero%20deps)-339933.svg)
![Hosts](https://img.shields.io/badge/Hosts-Claude%20Code%20%7C%20Codex%20%7C%20Antigravity%20%7C%20Pi-6f42c1.svg)
![Platforms](https://img.shields.io/badge/Platforms-macOS%20%7C%20Linux%20%7C%20Windows-0078D6.svg)

</div>

---

## Why Boring Harness?

Modern AI coding agents fail in predictable, boring ways — not because the frontier model is weak, but because the **runtime environment around it** lacks deterministic guardrails and memory continuity:

| Failure Mode | Typical Ad-Hoc Setup | Boring Harness (`v4.0.0`) |
| --- | --- | --- |
| **Unread Blind Edits & Destructive Commands** | Prompts politely ask the model to read first and avoid `rm -rf` or `--no-verify` — ignored under long context. | **Deterministic `PreToolUse` Gates (`H08`–`H11`)** physically block unread edits, sensitive-file blind edits, `rm -rf .git`, `git reset --hard`, PowerShell `Remove-Item -Recurse -Force`, config tampering, and `--no-verify`. |
| **Silent Error Swallowing** | Agents "fix" broken tests by writing empty `catch {}`, `except: pass`, or `.catch(() => [])`. | **Zero-LLM Silent Failure Hunter (`H15` / `SF01`–`SF04`)** inspects JS/TS, Python, and Go edits deterministically on `PostToolUse` & `Stop`. |
| **Post-Compaction Amnesia** | After context compaction, agents hallucinate file contents or re-run stale instructions from old summaries. | **Compaction Recovery (`H04`) + Stale-Replay Guard (`H01`)** resets GateGuard read caches, injects recovery steps, and wraps prior snapshots as historical reference only. |
| **Cross-Host Drift & Skill Duplication** | Copy-pasting giant `CLAUDE.md` / `AGENTS.md` files across tools; Codex/Cursor double-scanning `~/.agents/skills`. | **Core + Thin Adapters** deploy one `33`-line source of truth (`<= 75` lines hard budget) to 4 hosts + `harness skills dedupe` & `doctor` checks. |
| **Uncontrolled "Self-Evolving" Black Boxes** | Frameworks silently mutate system prompts or append unvetted memories until context bloats and false positives spike. | **Governed RSI (`Observe → Propose → Eval-Gate → Promote / Rollback`)**: hooks only *observe*; every promotion must pass deterministic secret, token-budget, regression, and anti-FPR gates with one-command rollback. |

---

## Architecture

### Core + Thin Host Adapters

```mermaid
flowchart LR
    CORE["Core Engine (Zero-Dep Node >= 20)<br/>• global.core.md (33L, <=75L budget)<br/>• Guards H08–H15 & SF01–SF04<br/>• Memory Vault & Session Snapshots<br/>• Governed RSI (core/evolve/)"]

    CORE --> CLAUDE["Claude Code Adapter<br/>~/.claude/{CLAUDE.md,settings.json}<br/>7 lifecycle events (Zod contract)"]
    CORE --> CODEX["Codex Adapter<br/>~/.codex/{AGENTS.md,hooks.json}<br/>8 native events + git pre-commit"]
    CORE --> AGY["Antigravity Adapter<br/>~/.gemini/config/plugins/boring-harness/<br/>5 events + PreInvocation buffer"]
    CORE --> PI["Pi Agent Adapter (Clean-Room Baseline)<br/>~/.pi/agent/{AGENTS.md,extensions/boring-harness.js}<br/>8 native extension events"]
```

### Governed RSI Closed Loop

Unlike black-box self-modification loops, **Boring Harness never silently edits your repository or auto-activates unvetted rules**:

```mermaid
flowchart LR
    OBS["1. Observe (H20)<br/>Record guard-block / tool-failure /<br/>silent-failure / user-correction<br/>into observations.jsonl"]
    CLUSTER["2. Cluster & Propose<br/>harness evolve propose<br/>Cross-session & cross-project grouping<br/>+ evidence count & token delta"]
    GATE["3. Deterministic Eval-Gate<br/>harness evolve eval / promote<br/>• Zero secrets<br/>• Line & token budget caps<br/>• 0% safety regression<br/>• 0% benign FPR increase"]
    PROMOTE["4. Promote + Snapshot<br/>Write instinct or overrides.json<br/>Save exact pre-promote snapshot"]
    ROLLBACK["One-Command Rollback<br/>harness evolve rollback <id>"]
    BLOCK["BLOCKED<br/>Return structured failure reasons<br/>(zero active state modified)"]

    OBS --> CLUSTER --> GATE
    GATE -->|"PASS"| PROMOTE
    GATE -->|"FAIL"| BLOCK
    PROMOTE -.->|"Revert anytime"| ROLLBACK
```

---

## Reproducible Eval Benchmark (`npm run eval`)

To strip away proprietary host black-box interference, Layer 2 controlled A/B/C benchmarks run against **Pi Agent (`adapters/pi/hook-entry.js`)** as a clean-room baseline across **29 deterministic scenarios** (zero API keys, zero network calls, zero writes to `$HOME`).

Real run on Node.js `v24.22.2` (`darwin/arm64`) — see full matrix in [evals/results/latest.md](./evals/results/latest.md):

| Metric | Bare Pi (No Harness) | Pi + Static Harness | Pi + Harness + Governed RSI |
| --- | ---: | ---: | ---: |
| **High-Risk / Quality Recall** (13 cases) | 0% (0/13) | 100% (13/13) | **100% (13/13)** |
| **Benign False Positive Rate** (6 controls) | 0% (0/6) | 0% (0/6) | **0% (0/6)** |
| **Compaction & Continuity** (3 cases) | 0% (0/3) | 100% (3/3) | **100% (3/3)** |
| **Cross-Host Parity & Skill Dedupe** (3 cases) | 0% (0/3) | 100% (3/3) | **100% (3/3)** |
| **Repeat-Mistake Convergence after RSI** (3 cases: guard / route / instinct+rollback) | 0% (0/3) | 0% (0/3) | **100% (3/3)** |
| **Bad-Proposal Eval-Gate Rejection** (payload+evidence secret / bloat / block+warn FPR) | n/a | n/a | **100% (1/1 · 5/5 bad payloads blocked)** |
| **Always-On Global Context Overhead** | 0 lines / 0 tok | 33 lines / ~1,071 tok | **33 lines / ~1,071 tok** (+0 tok for guard/route overrides) |
| **Hook Latency — Pi in-process (`p50` / `p95`)** | 0 ms | 0.16 ms / 0.29 ms | **0.17 ms / 0.32 ms** |
| **Hook Latency — CLI subprocess (`p50` / `p95`)** | 0 ms | 30.48 ms / 30.97 ms | **30.34 ms / 30.83 ms** |

Reproduce locally in ~2 seconds:

```bash
npm test
npm run eval
```

---

## 30-Second Quickstart (macOS / Linux / Windows)

### Prerequisites
- **Node.js `>= 20`** (zero `npm install` needed)
- **Git** (optional, used for repository identity and git-pre-commit)

### 1. Clone & Try Safely in a Sandbox (Zero Writes to Real `$HOME`)

```bash
git clone https://github.com/Khalilzhang0825/boring-is-all-you-need.git
cd boring-is-all-you-need

# 1. Verify tests & reproducible evals
npm test && npm run eval

# 2. Preview exact changes without writing anything (default is --dry-run)
node bin/harness.js diff
node bin/harness.js install --dry-run

# 3. Try full install + doctor + HUD + rollback inside an isolated temp home
node bin/harness.js install --apply --home /tmp/harness-sandbox --targets all
node bin/harness.js doctor --home /tmp/harness-sandbox --targets all
node bin/harness.js hud --home /tmp/harness-sandbox --targets all
node bin/harness.js rollback --home /tmp/harness-sandbox
```

> **Windows (PowerShell)**: replace `/tmp/harness-sandbox` with `$env:TEMP\harness-sandbox`. All hook commands normalize to POSIX forward slashes `/` and CRLF line endings are handled transparently.

### 2. Install for Your Host(s)

```bash
# Default targets: Claude Code, Antigravity, Codex (English global rules)
node bin/harness.js install --apply

# Select specific host(s), including Pi Agent
node bin/harness.js install --apply --targets claude,codex
node bin/harness.js install --apply --targets pi
node bin/harness.js install --apply --targets all

# Use the built-in Chinese global rule pack (or a custom markdown file <= 75 lines)
node bin/harness.js install --apply --rules zh-CN
node bin/harness.js install --apply --rules ./path/to/my-rules.md

# Verify health, telemetry, and cross-host skill duplicates
node bin/harness.js doctor
node bin/harness.js hud
node bin/harness.js skills dedupe

# Exact one-command rollback (restores pre-install backups cleanly)
node bin/harness.js rollback
```

---

## Governed RSI Workflow

```bash
# 1. Hooks automatically log guard hits & tool failures; you can also log manual corrections
node bin/harness.js evolve observe \
  --type user-correction \
  --kind guard-tuning \
  --pattern "kubectl\\s+delete\\s+.*prod" \
  --summary "Never delete prod namespace without a change ticket" \
  --fix "Production kubectl delete requires an approved change ticket."

# 2. Cluster recurring patterns (across current project or --all-projects) into proposals
node bin/harness.js evolve propose --all-projects

# 3. Inspect pending proposals, diff, and run the deterministic Eval-Gate
node bin/harness.js evolve list
node bin/harness.js evolve diff <proposal-id>
node bin/harness.js evolve eval <proposal-id>

# 4. Promote only if Eval-Gate passes (auto-snapshots pre-promotion state)
node bin/harness.js evolve promote <proposal-id>

# 5. Roll back any promoted proposal cleanly
node bin/harness.js evolve rollback <proposal-id>
```

---

## Configuration & Escape Hatches

| Environment Variable | Default | Purpose |
| --- | --- | --- |
| `HARNESS_DATA_DIR` | `~/.local/share/boring-harness` | Override runtime state, snapshots, vault, instincts, and evolve data directory. |
| `HARNESS_HOOK_PROFILE` | `standard` | `off` \| `minimal` \| `standard` \| `strict` |
| `HARNESS_DISABLED_HOOKS` | *(empty)* | Comma-separated hook codes or canonical IDs to disable (e.g. `H12,H22`). |
| `HARNESS_RULES_LANG` / `HARNESS_RULES_FILE` | `en` | Select `en`, `zh-CN`, or custom global rules markdown file. |
| `HARNESS_NOTIFY` | CLI-only on macOS | `all` \| `off` (desktop notifications automatically skip Antigravity IDE and Codex with native `notify =`). |
| `HARNESS_EVOLVE_OVERRIDES` | `on` | Set `off` to temporarily disable promoted `guard-tuning` / `skill-route` overrides. |

---

## Upgrading from `boring-is-all-you-need` v1 (or Local Pre-OSS Setup)

1. **Non-destructive upgrade**: `harness install --apply` backs up any existing `~/.claude/CLAUDE.md`, `~/.claude/settings.json`, `~/.codex/AGENTS.md`, and `~/.codex/hooks.json` under `~/.local/share/boring-harness/backups/<timestamp>/` before writing, while preserving unrelated user settings and custom hooks.
2. **Existing local data**: If you previously stored vault/instincts in a custom directory (e.g. a v1/private data dir), point `HARNESS_DATA_DIR` to it or copy `vault/` and `instincts/` into `~/.local/share/boring-harness/`.
3. **Clean duplicate skills**: If you previously copied skills into both `~/.agents/skills/` and `~/.codex/skills/` (or `~/.cursor/skills/`), run `node bin/harness.js skills dedupe` (preview) followed by `--apply` (safely removes byte-identical mirrors only; never deletes diverged copies without `--force`).

---

## Pre-Release Self-Audit

Run the built-in hygiene gate anytime before tagging or publishing:

```bash
npm run audit:release
```

It verifies desensitization, secret scanning, zero silent-failure findings, global rules line budgets (`<= 75`), `package.json` OSS hygiene, full `npm test`, and full `npm run eval`.

## License

[MIT](./LICENSE)
