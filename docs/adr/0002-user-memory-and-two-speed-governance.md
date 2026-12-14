# Global User Memory and Two-Speed Governance

Strict per-project isolation and a single slow multi-session recurrence gate caused users across 500+ sessions to experience zero visible memory or self-improvement, forcing manual authorization before an agent could know recent cross-project context or personal habits. We separate memory into a global **User Memory** layer (profile, preferences, general tips, and recent activity map, enabled by default with per-repo opt-out) plus strictly isolated **Project Memory**, and split learning into two speeds: **Fast-Track Memory** for explicit preferences and facts (immediate, reversible recall) versus **Governed RSI** for behavioral guards, skill routes, and recurring rules (cross-session evidence, Eval-Gate, and in-session lightweight approval).

## Considered Options

- **Keep strict per-project isolation everywhere**: Maximizes containment, but prevents the agent from knowing the developer's habits or recent work across workspaces.
- **Gate all user corrections behind multi-session recurrence**: Maximizes conservatism, but forces the user to repeat the same preference or correction across multiple sessions before the harness remembers it.

## Consequences

- Private or sensitive repositories must have a simple, explicit opt-out mechanism so they never appear in the global recent activity map.
- Behavioral guards and skill routes remain strictly project-scoped by default and still require passing Eval-Gate and explicit promotion before taking effect globally.
