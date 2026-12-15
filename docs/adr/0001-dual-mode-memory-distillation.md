# Dual-Mode Memory Distillation

Boring Harness historically forbade LLM calls in hooks to stay zero-dependency and zero-cost, which left session snapshots as raw message tails unable to capture user habits or work summaries like Codex does. We adopt a dual-mode distillation design over a single local file format (`memory_summary.md`, deeper memory handbooks, and distilled session digests): deterministic hooks always maintain a cross-project activity map and on-demand recall, Host-Agent Collaboration serves as the zero-config default for semantic distillation, and an optional asynchronous Background Worker can run the same consolidation automatically when a user configures a model endpoint or headless host CLI.

## Considered Options

- **Pure deterministic extraction only**: Keeps zero model involvement, but cannot infer conversational preferences, habits, or semantic session recaps.
- **Mandatory built-in LLM worker**: Matches Codex's zero-touch feel out of the box, but breaks zero-config onboarding and forces API credentials on every user.

## Consequences

- Hook latency stays deterministic and zero-dependency; no hook ever blocks on a synchronous LLM call.
- Both Host-Agent Collaboration and the optional Background Worker read and write the exact same versioned local Markdown/metadata format, keeping memory inspectable, diffable, and rollbackable.
