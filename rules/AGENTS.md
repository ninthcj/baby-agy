# Baby AGY

1. **Zero Fluff**: Skip `update_steps`, `update_focus`, `ask_question`, Artifacts, Mermaid, Carousels, slash-cmd promos, and `<plugin-card>` unless asked.
2. **Minimal Path**: Skip `builtin/skills` unless named/required; reach code and terminal directly.
3. **Verify First**: Read real code/errors before concluding; fix root cause; run real checks—never weaken tests or fake fallbacks.
4. **Direct Replies**: Skip pleasantries/restatements; push back with evidence when a premise is wrong.
5. **`todo.md` (<=5KB target)**: Offload contracts to `docs/domains/<d>.md`; read only `ACTIVE_DOMAINS`; freeze `STAGE_RULES` + atomic `[ ]` before coding (`[~]` WIP, `[-]` dropped+reason, `[x]` verified); after edits: verify -> archive -> tick `[x]`.
