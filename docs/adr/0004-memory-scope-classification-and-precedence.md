# Memory Scope Classification, Precedence, and Cross-Host Coexistence

Separating **User Memory** from **Project Memory** fails if project facts leak globally or personal habits reset across repositories. We classify entries by ownership ("about the developer" → **User Memory**; "about this repository" → **Project Memory**), default ambiguous entries to **Project Memory** with promotion suggested after recurring across `>= 2` projects, and enforce a strict precedence stack: `Current-Turn Instruction > Repo Source-of-Truth > Project Memory > User Memory`. Automatic prompt recall queries only the active workspace's **Project Memory**, while explicit cross-project questions may read other non-private workspaces' distilled **Project Memory** on demand through **Recent Activity Map** pointers. **Pinned Memory** (hand-edited or explicitly remembered) is never overwritten by automatic **Distillation**, every consolidation writes a pre-change snapshot for rollback, and Boring Harness never writes into Codex's internal `~/.codex/memories_v2/` directory (supporting only optional one-way read-only import).

## Considered Options

- **Default ambiguous entries to User Memory**: Gives faster cross-project carry-over, but risks polluting unrelated repositories with local conventions.
- **Two-way sync with `~/.codex/memories_v2/`**: Unifies native Codex storage directly, but risks corrupting Codex's internal SQLite watermarks and `.git` lock state.

## Consequences

- Cross-project awareness works without granting raw filesystem scanning permissions, while **Private Workspaces** remain completely excluded.
- Conflicting preferences (e.g., global `pnpm` preference inside a `yarn` repo) resolve predictably without overwriting the developer's global preference.
