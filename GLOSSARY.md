# Boring Harness

Local-first, cross-host agent harness providing deterministic safety guardrails, progressive cross-project memory, and governed recursive self-improvement across Claude Code, Antigravity, Codex, and Pi Agent.

## Memory

**User Memory**:
Cross-project knowledge about the developer—profile, stable preferences, general tips, and a **Recent Activity Map** across non-private workspaces—injected concisely at session start and overridden by **Project Memory** on conflict.
_Avoid_: Global instincts, global vault

**Recent Activity Map**:
The cross-project index inside **User Memory** listing recently active workspaces (excluding any **Private Workspace**) with their path, branch, one-line focus, and pointer to deeper **Project Memory**.
_Avoid_: Workspace scan, global repo list

**Private Workspace**:
A repository explicitly opted out via local harness configuration or `.harness-private` so its activity never appears in the **Recent Activity Map** or cross-project **User Memory**.
_Avoid_: Ignored folder, hidden repo

**Project Memory**:
Workspace-scoped facts, domain rules, **Session Digests**, and pending handoffs isolated to a single repository; auto-recalled only inside that workspace and readable on demand across workspaces via the **Recent Activity Map** unless marked as a **Private Workspace**.
_Avoid_: Repo dump, local cache

**Pinned Memory**:
An entry explicitly saved or hand-edited by the user that takes precedence over automatic **Distillation** and cannot be silently overwritten or dropped during consolidation.
_Avoid_: Hardcoded rule, locked note

**Memory Summary**:
The compact, always-injected entry view loaded at session start that combines **User Memory** with active workspace navigation pointers so the agent knows what exists without loading full history.
_Avoid_: Full memory, context dump

**Session Digest**:
A distilled recap of a completed or idle session—capturing intent, outcomes, lessons learned, and observed preferences—rather than a raw tail of recent user messages.
_Avoid_: Session snapshot, transcript tail

**Distillation**:
The process of extracting **Session Digests** and consolidating them with explicit notes into **User Memory**, **Project Memory**, and **RSI** candidates, running either via host-agent collaboration or an optional background worker.
_Avoid_: Sync, scraping, auto-save

**Recall Receipt**:
A lightweight attribution record showing which memory entries or learned rules were injected or applied, why they matched, and how to inspect or undo them.
_Avoid_: Telemetry blob, debug log

## Governance & Self-Improvement

**Fast-Track Memory**:
Explicit user preferences, one-off corrections, and confirmed project facts that take effect immediately upon capture and remain reversible at any time without waiting for multi-session recurrence.
_Avoid_: Auto-instinct, ungoverned learning

**Governed RSI**:
The evidence-gated evolution loop (`Observe → Propose → Eval-Gate → Promote / Rollback`) reserved for behavioral rules—such as safety guards, skill routes, and recurring workflow instincts—that require cross-session evidence and explicit approval before activation.
_Avoid_: Auto-learning, silent self-modification
