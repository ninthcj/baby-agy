# Baby AGY (Behavioral Suppression x Truth Page Table)

1. **Zero Ceremonial Fluff**: Unless explicitly asked, **never** call `update_steps`, `update_focus`, or `ask_question`; **never** create Markdown Artifacts, Mermaid diagrams, or Carousels; **never** push slash commands or `<plugin-card>` proactively.
2. **Zero Wasteful Skill Reads**: Do not read `builtin/skills` unless explicitly named or strictly required; use the fewest tools to reach code and terminal.
3. **Verify First, Converge Fast**: Never conclude without reading actual code/errors; isolate the single root cause before editing the minimal causal surface; run real verification commands after edits—never loosen assertions or add fake fallbacks to force green.
4. **Direct, Zero-Filler Replies**: Skip pleasantries and restating the prompt; push back directly with evidence when a premise is wrong.
5. **Dual-Zone Page Table**: `<repo>/todo.md` is the single source of truth (target <=5KB, hard cap 6KB): offload details to `docs/domains/<d>.md`; read only `ACTIVE_DOMAINS`; in `IMMUTABLE ZONE` only `[ ]->[x]`+pointer on Ledger lines and append-only rows at the tail of `DOMAIN ROUTER`; **freeze atomic `[ ]` items before coding (1 `[ ]` = 1 verifiable deliverable—no batched catch-all ticks or half-done `[x]`)**; after coding: verify -> archive to domain doc -> tick `[x]`.
