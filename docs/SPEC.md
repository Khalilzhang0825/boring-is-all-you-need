# SPEC — Boring Harness (`boring-is-all-you-need` v4.0.0) Technical Specification

## Engineering Standards

- **Methodology**: Spec-Driven Development (SDD) + TDD for core logic; zero external npm dependencies; Node.js `>= 20` CommonJS (`'use strict'`) with built-in `node:test` and `node:assert/strict`.
- **Cross-Platform**: macOS, Linux, and Windows (`resolveHomeDir` supporting `HOME`/`USERPROFILE`, POSIX forward-slash hook commands, LF/CRLF normalization, `win32` case-insensitive path matching, `.cmd` + `.sh` git hooks, no POSIX-only shell assumptions in CLI/tests/evals).
- **Documentation Sync**: Record architecture decisions in `docs/DECISIONS.md`; update `docs/STATUS.md` and append `docs/HANDOFF.md` on milestone transitions.

## Architecture (Core + Adapter + Governed RSI + Evals)

```text
core/
  constants.js                  # Brand/package/plugin/dataDir/budget constants
  rules/
    global.core.md              # Default English core rules (<= 75 lines)
    global.zh-CN.md             # Optional Chinese core rules (<= 75 lines)
  templates/docs/               # Starter docs/{PRD,SPEC,STATUS,DECISIONS,HANDOFF}.md
  memory/                       # Paths, secrets, session snapshots, instincts, vault
  evolve/                       # Governed RSI: cluster, proposals, eval-gate, promote/rollback
  skills/dedupe.js              # Cross-host skill duplicate detector & cleaner
  hooks/
    lib/{flags,state,skill-router}.js
    guards/{utils,silent-failure-detector,gateguard,config-protection,block-no-verify,commit-quality,doc-warning,quality-and-batch,index}.js
    lifecycle.js                # H01–H07, H20, H22
    dispatcher.js               # Unified event router & Antigravity context buffering
adapters/
  shared.js, installer.js       # Diff / Backup / Rollback / Doctor engine
  claude/{hook-entry,manifest}.js
  antigravity/{hook-entry,manifest}.js
  codex/{hook-entry,manifest,git-pre-commit.sh,git-pre-commit.cmd}
  pi/{hook-entry,manifest}.js   # Lightweight Pi Agent adapter (Layer 2 clean-room baseline)
bin/harness.js                  # Unified CLI (`harness` / `boring-harness`)
evals/
  pi-cleanroom.js               # Clean-room Pi Agent runtime for controlled A/B/C evals
  scenarios.js                  # Deterministic 29-scenario corpus (7 categories)
  runner.js                     # Bare Pi vs Static Harness vs Governed RSI benchmark runner
  results/                      # Generated latest.json + latest.md reports
scripts/
  release-audit.js              # Pre-release desensitization, security & quality gate
  export-windows-bundle.js      # Optional Windows portable bundle exporter
```

## Shared Event Contract (Contract A)

- `NormalizedEvent`:
  `{ host: 'claude'|'antigravity'|'codex'|'git', eventName, sessionId, cwd, transcriptPath, source?, modelName?, prompt, toolName, toolInput: { command?, filePath?, filePaths?, oldString?, newString?, content?, patch?, rawArgs? }, toolError?, stopIteration?, rawPayload? }`
- `NormalizedResult`:
  `{ decision: 'allow'|'block', reason, additionalContext, warnings }`

## Host Protocol Mapping

| Host | Lifecycle Events | Input Style | Blocking & Context Return |
| --- | --- | --- | --- |
| Claude Code | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `Stop`, `SessionEnd` | `snake_case` (`tool_name`, `tool_input`, `stop_hook_active`, `source`, `model`) | Strict Zod contract: `PreToolUse` block → `hookSpecificOutput.permissionDecision='deny'`; `PostToolUse`/`Stop` block → `{decision:'block',reason}`; `SessionStart`/`UserPromptSubmit`/allow-context → `hookSpecificOutput.additionalContext`; `PreCompact`/non-blocking `Stop` → `{systemMessage}`; `SessionEnd`/empty → `{}` |
| Antigravity | `SessionStart`, `PreInvocation`, `PreToolUse`, `PostToolUse`, `Stop` | `camelCase` protojson (`toolCall.{name,args}`, `workspacePaths`, `executionNum`, `terminationReason`, `modelName`) | `PreToolUse` → `{"decision":"deny"\|"allow"}`; `PostToolUse` always `{}` (warnings buffered in `state.pendingContext` and flushed via `PreInvocation` `injectSteps`); sandboxed read-only `HARNESS_AGY_BRAIN_DIR` transcript fallback; `Stop` returns `continue` only when `executionNum<=1 && terminationReason==='NO_TOOL_CALL'` |
| Codex | `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PreCompact`, `PostCompact`, `Stop`, `SessionEnd` + Git `pre-commit` | Codex `0.167.0` native 8 events (`--event <EventName>`) + `exec_command`/`read_file`/`write_file`/`edit_file`/`apply_patch` | `hooks.json` uses `matcher: ".*"` on `SessionStart`/`PreToolUse`/`PostToolUse`, `SessionEnd` timeout=3s; strict `additionalProperties: false` schema; `git-pre-commit.{sh,cmd}` fallback |
| Pi Agent | `session_start`, `before_agent_start`, `tool_call`, `tool_result`, `session_before_compact`, `session_compact`, `agent_end`, `session_shutdown` | Native Pi extension API (`pi.on(...)`) + `read`/`write`/`edit`/`bash`/`grep`/`find` | `tool_call` block → `{block:true,reason}`; context events → `{message:{customType,content,display},additionalContext}`; installed to `~/.pi/agent/{AGENTS.md,extensions/boring-harness.js}` |

## Data Directory Layout

Default: `~/.local/share/boring-harness/` (overridable via `HARNESS_DATA_DIR` or `--home <dir>`):
- `sessions/<projectHash>/latest-session.md` and timestamped history (30-day retention)
- `vault/{project/<projectHash>,user}/` (Markdown + YAML frontmatter, secret-scanned before write)
- `instincts/{projects/<projectHash>,global}/` (`observations.jsonl` + promoted instincts)
- `evolve/proposals/<id>.json` (candidate, promoted, rejected, or rolled-back proposals)
- `evolve/snapshots/<id>.json` (pre-promotion snapshots for deterministic rollback)
- `evolve/overrides.json` (promoted `guard-tuning` and `skill-route` overrides, never mutating repo files)
- `evolve/telemetry.json` (latest Eval-Gate summary & promotion history)
- `runtime/<sessionId>.json` (atomic per-session runtime state, 14-day retention)
- `backups/<ts>/` and `install-state.json` (for exact `rollback`)

## Governed RSI Specification (`core/evolve/`)

1. **Observe & Cluster (`cluster.js`)**:
   - Ingests `guard-block`, `guard-warn`, `tool-failure`, `silent-failure`, `user-correction` across the active project (or `--all-projects` for cross-project clustering).
   - Normalizes paths, line numbers, quoted literals, and rule IDs (`H08`–`H15`, `SF01`–`SF04`) into stable cluster keys with `evidenceCount`, `distinctSessions`, `distinctProjects`, and recent evidence samples.
   - `Stop` hook only observes (`observations.jsonl`); it does **not** silently promote or write active instincts.
2. **Propose (`proposals.js`)**:
   - Generates structured proposals when clusters meet threshold (default `count >= 2`, configurable via `--min-count <n>`):
     - `instinct` (`project` or `global` scope when seen across `>= 2` projects or high confidence `>= 0.8`)
     - `guard-tuning` (e.g., recommending strict enforcement or custom pattern alert in `overrides.json`)
     - `skill-route` (adding bilingual/domain trigger synonyms to `overrides.json` for `skill-router.js`)
   - Every proposal records `id`, `kind`, `scope`, `status` (`pending` | `promoted` | `rejected` | `rolled_back`), `evidenceCount`, `sessions`, `projects`, `expectedGain`, `estimatedTokenDelta`, `payload`, and `createdAt`.
3. **Eval-Gate (`gate.js`)**:
   - Mandatory before `promote` (and runnable standalone via `harness evolve eval <id>`):
     - **Secret Gate**: rejects any proposal payload containing potential secrets (`findPotentialSecrets`).
     - **Budget Gate**: enforces `core/rules/global.core.md <= 75` lines, proposal `estimatedTokenDelta <= 120` tokens, active instincts count cap (`<= 24` per scope), and total SessionStart instinct budget (`<= 1200` chars).
     - **Regression & FPR Gate**: runs deterministic baseline safety/quality + benign control checks under the proposed effective state, requiring **100% pass (zero regression)** on protected safety cases and **0% FPR increase** on benign cases.
   - Failed gate blocks promotion with structured `reasons[]` and persists telemetry to `evolve/telemetry.json`.
4. **Promote & Rollback (`index.js`)**:
   - `promote <id>` runs `evaluateProposalGate`; on pass, writes a snapshot to `evolve/snapshots/<id>.json`, applies the change (instinct file or `overrides.json`), marks proposal `promoted`, and updates `evolve/telemetry.json`.
   - `rollback <id>` restores the exact pre-promotion state from `evolve/snapshots/<id>.json` and marks proposal `rolled_back`.

## CLI Interface (`bin/harness.js`)

- `harness status [--home <dir>] [--targets claude,antigravity,codex] [--rules en|zh-CN|<path>] [--json]`
- `harness diff [--home <dir>] [--targets ...] [--rules en|zh-CN|<path>] [--json]`
- `harness install [--dry-run | --apply] [--home <dir>] [--targets ...] [--rules en|zh-CN|<path>] [--json]`
- `harness rollback [--home <dir>] [--json]`
- `harness doctor [--home <dir>] [--targets ...] [--rules en|zh-CN|<path>] [--json]`
- `harness hud [--home <dir>] [--targets ...] [--json]` (includes Governed RSI metrics: total observations, high-risk blocks, pending/promoted proposals, latest Eval-Gate pass rate)
- `harness evolve observe --type <type> --summary <text> [--rule <id>] [--pattern <key>] [--fix <hint>] [--home <dir>] [--json]`
- `harness evolve propose [--min-count <n>] [--all-projects] [--home <dir>] [--json]`
- `harness evolve list [--status <all|pending|promoted|rejected|rolled_back>] [--home <dir>] [--json]`
- `harness evolve diff <id> [--home <dir>] [--json]`
- `harness evolve eval <id> [--home <dir>] [--json]`
- `harness evolve promote <id> [--home <dir>] [--json]`
- `harness evolve reject <id> [--reason <text>] [--home <dir>] [--json]`
- `harness evolve rollback <id> [--home <dir>] [--json]`
- `harness skills dedupe [--home <dir>] [--apply] [--force] [--json]`
- `harness git-pre-commit`
- `harness memory <init|save|search|read|handoff|ack|doctor|instincts|promote|prune>`

## Verification Criteria

1. `npm test` passes 100% with 0 failures and 0 skips.
2. `npm run eval` passes and generates `evals/results/latest.json` and `evals/results/latest.md`.
3. `npm run audit:release` passes all desensitization, security, silent-failure, line-budget, test, and eval gates.
4. Sandbox `--home <tmp>` completes `install --dry-run` (zero writes) → `install --apply` → `doctor` → `hud` → `rollback` without touching real `$HOME`.
