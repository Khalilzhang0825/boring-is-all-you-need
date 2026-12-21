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

## Output & Communication

**Output Contract**:
The cross-host behavioral agreement governing how the agent structures, scopes, and verifies conversation replies so humans can scan conclusions, progress, and blocking questions within seconds.
_Avoid_: Tone guide, verbosity flag, output style

**Decision Budget**:
The sizing principle inside the **Output Contract** stating that reply length scales strictly with the number of user decisions, required actions, and unexpected outcomes—never with the volume of routine work completed.
_Avoid_: Word cap, token limit, length budget

**Escape Hatch**:
The automatic exemption in the **Output Contract** that suspends reply brevity for high-risk confirmations, safety warnings, persisted **Deliverables**, or single-turn user requests for deeper explanation.
_Avoid_: Override flag, verbose mode, bypass

**Deliverable**:
Any durable artifact written outside the chat turn—such as source code, comments, documentation, commits, PR descriptions, handoff records, or memory entries—which remains complete and exempt from chat-level compression via the **Escape Hatch**.
_Avoid_: Output, file write, chat artifact

## Reasoning & Loop Recovery

**First-Principles Gate**:
The selective activation rule that keeps routine work on fast reuse and switches to goal-first, fact-versus-assumption decomposition only when stuck, making high-stakes or irreversible choices, or confronting unexplained inherited conventions.
_Avoid_: Always-on first principles, deep-thinking mode, reasoning prompt

**Minimum Baseline**:
The simplest viable solution derived solely from verified facts and a solution-free goal, used to expose how much of a proposed design is genuine need versus inherited habit.
_Avoid_: MVP, quick hack, boilerplate

**Stuck-Circuit Breaker**:
The non-blocking runtime safeguard that detects repeated tool or edit-failure thrashing, prompts a one-shot reset from verified facts and a minimal diagnostic test, and resets immediately upon verified progress.
_Avoid_: Retry limit, loop blocker, watchdog
