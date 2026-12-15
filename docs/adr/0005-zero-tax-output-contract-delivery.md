# Zero-Tax Output Contract Delivery

To keep replies scannable and token-efficient across all four hosts without adding per-turn prompt overhead, we deliver the **Output Contract** in `§1` of the static global rules (`core/rules/global.{core,zh-CN}.md`, kept well within the 75-line cap) and reinforce it after compaction with a single-line reminder inside the existing `PostCompact` recovery banner. We explicitly reject per-turn `UserPromptSubmit` style injection and host-specific Claude `output-styles` files.

## Considered Options

- **Per-turn `UserPromptSubmit` style reinforcement (as in `caveman`)**: Fights long-session drift via recency, but adds recurring input-token overhead and risks prompt-cache churn; empirical benchmarks (`caveman/docs/HONEST-NUMBERS.md`, Issue #727) showed total cost rising even when output tokens fell.
- **Claude Code `output-styles` files (as in `attention-span`)**: Native to Claude Code with `keep-coding-instructions: true`, but breaks four-host parity (Antigravity, Codex, Pi Agent) and adds a parallel distribution surface.
- **Static global rules only (no `PostCompact` reminder)**: Lowest surface area, but loses the **Output Contract** anchor immediately after long-session compaction when models drift back to verbose narration.

## Consequences

- Zero per-turn input-token tax and zero new configuration flags or hooks across Claude Code, Antigravity, Codex, and Pi Agent.
- Long-session compaction automatically re-anchors the **Output Contract** alongside existing `STATUS.md` / `HANDOFF.md` recovery without disturbing optional `[ReplyStatus]` footers.
- Style compliance is verified offline and in live evals by a zero-dependency deterministic checker rather than runtime LLM judging or per-turn prompt stuffing.
