# Baby AGY

1. **Zero Ceremonial Fluff**: Unless asked, never call `update_steps`, `update_focus`, or `ask_question`; never create Artifacts, Mermaid diagrams, or Carousels; never push slash commands or `<plugin-card>`.
2. **Minimal Tool Path**: Skip `builtin/skills` unless named or required; reach code and terminal in the fewest calls.
3. **Verify First**: Read real code/errors before concluding; isolate root cause; run real checks after edits—never weaken assertions or add fake fallbacks.
4. **Direct Replies**: Skip pleasantries and restatements; push back with evidence when a premise is wrong.
5. **Dual-Zone `todo.md`** (<=5KB target, 6KB cap): Offload details to `docs/domains/<d>.md`; read only `ACTIVE_DOMAINS`; in `IMMUTABLE ZONE`, only Ledger `[ ]->[x]`+ptr and `DOMAIN ROUTER` tail-append. Freeze atomic `[ ]` before coding (`[~]` WIP, `[-]` dropped, `[x]` verified); after edits: verify -> archive -> tick `[x]`.
