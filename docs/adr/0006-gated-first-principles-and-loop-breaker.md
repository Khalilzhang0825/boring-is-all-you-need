# Gated First-Principles Protocol and Deterministic Stuck-Circuit Breaker

To counter AI regression to generic "average" designs and symptom-patching retry loops without adding per-turn prompt overhead or slowing routine work, we keep everyday tasks on **Search-First** reuse and activate a **First-Principles Gate** inside `§2` of the static bilingual global rules (`core/rules/global.{core,zh-CN}.md`, staying strictly `<= 50` lines) only when stuck, making high-stakes/irreversible decisions, or confronting unexplained inherited conventions. At runtime, we upgrade hook `H03` into a non-blocking, deterministic **Stuck-Circuit Breaker** that catches semantic edit/failure thrashing (`>= 3` failures or `>= 3` same-file edit-failure cycles without verified progress) alongside the existing 5-repeat check, injecting a concise English 3-line first-principles reset prompt with zero token cost on healthy turns.

## Considered Options

- **Per-turn `UserPromptSubmit` first-principles prompt injection**: Ensures every turn reasons from first principles, but violates ADR-0005 (recurring input-token tax and prompt-cache churn) and causes over-engineering on routine tasks ("boiling an egg").
- **Hard-blocking `PreToolUse` edits on loop detection**: Forces compliance from stubborn models, but risks deadlocking legitimate iterative TDD red-red-green debugging and breaks `H03`'s non-blocking contract.
- **Runtime LLM-as-a-Judge anti-average / loop evaluator**: Adds latency, API dependency, and non-determinism, violating Boring Harness's zero-dependency sub-millisecond core.
- **Dedicated global Skill or `core/evolve/` loop-event schema expansion**: Consumes scarce global skill slots or widens blast radius into `observations.jsonl` clustering when `H20` already logs underlying `tool-failure` events.

## Consequences

- Smooth everyday coding incurs zero extra prompt tokens, zero runtime latency overhead, and zero friction with `§3.1 Search-First` reuse.
- `§1 Output Contract` and `PostCompact` remain orthogonal and untouched (`v5.1.0` governs how the agent communicates; `v5.2.0` governs gated problem framing and loop recovery).
- Starter templates (`core/templates/docs/{PRD,DECISIONS}.md`) carry zero-idle-cost prompts for solution-free goals, **Minimum Baseline** comparison, and cheapest crux-assumption tests without migrating existing project docs.
- Normal TDD workflows (1–2 expected red runs followed by a passing verification command) remain zero-false-positive, verified by deterministic unit tests and Layer 1 scenarios in `evals/scenarios.js`.
