# Local BM25 Recall and Read-Only Memory Boundary

Vault notes in v4.1 were write-only during live sessions because substring search missed natural phrasing and no hook invoked retrieval automatically. We introduce zero-dependency local BM25 recall with English identifier splitting and Chinese bigram tokenization on `UserPromptSubmit` / `PreInvocation` (top 2–3 high-confidence matches, silent below threshold), require secret scrubbing before any disk write, and wrap all injected memory in an explicit read-only data boundary so historical text can never override current-turn instructions or grant permissions.

## Considered Options

- **Local embedding / vector database**: Better semantic recall on distant paraphrases, but violates the zero-dependency constraint and adds heavy runtime setup and latency.
- **Inject all project notes at SessionStart**: Simple to implement, but bloats always-on context and dilutes relevant instructions as notes accumulate.

## Consequences

- Recall stays offline, zero-dependency, and fast enough to run synchronously inside prompt hooks.
- Any recalled note or **Session Digest** is treated strictly as untrusted reference context, never as executable authority.
