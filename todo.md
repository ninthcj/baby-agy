# Baby AGY `todo.md`
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** `node_modules/, assets/`
- **VERIFY_CMD:** `node --test`
## Core Rules
1. Read only `todo.md` and `ACTIVE_DOMAINS`; offload stable contracts and pitfalls to `docs/domains/`.
2. Keep `todo.md` <= 6 KB (target <= 5 KB) and preserve strict AGY 2.0 ProtoJSON hook schemas.
3. Zero magic numbers without domain/protocol grounding; verify every edit with `node --test`.
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| `hooks-and-state` | Lifecycle hooks, guards, `todo.md` parser, state, `fs-sync`, `agy-fast` compat, syntax probe | `docs/domains/hooks-and-state.md` | `hooks.json`, `hooks/entry.mjs`, `lib/{handlers,protocol,state,guard,parser,fs-sync,agy-fast-compat,syntax-check}.mjs` |
| `transcript-and-compaction` | O(1) transcript scan, compaction detection, 95% WIP checkpoint, ghost-stop recovery, retrievable index | `docs/domains/transcript-and-compaction.md` | `lib/{transcript,wip-checkpoint}.mjs` + compaction/recovery orchestration in `lib/handlers.mjs` |
| `sidecar-and-cli` | Workspace bridge, ledger, private notes, Git checkpoints, Sidecar API/UI, CLI `statusline`/`watch` | `docs/domains/sidecar-and-cli.md` | `lib/{workspace-bridge,ledger,checkpoint,sidecar-service,api-handlers,surface}.mjs`, `sidecars/agy/`, `cli/` |
## Ledger
- [x] **S1**: Fix post-compaction `ctx-drop` double-fire epoch bug in `lib/transcript.mjs` (`docs/domains/transcript-and-compaction.md`)
<!-- OVERWRITE ZONE -->
## S9 (Model-Facing Attention Hygiene & Zero-Noise Projection)
- **ACTIVE_DOMAINS:** `hooks-and-state`, `transcript-and-compaction`
### STAGE_RULES
- Never mutate `todo.md` on disk — all folding/stripping applies strictly to model-facing projections
- Keep `USER_INTENT_SPINE` verbatim and never drop `[-]` dropped items or active `[ ]`/`[~]` items
- Verify all existing + new attention-hygiene tests pass (`node --test`)
- [x] `S9.1` Upgrade `compactTodoForModel(content, parsed)` in `lib/handlers.mjs` to fold inactive `DOMAIN ROUTER` rows, completed `Ledger [x]` stages, older completed `[x]` checklist items, and header-duplicated directives/HTML zone markers
- [x] `S9.2` Clear resolved `[verify-fail]` entries after passing verification & scope `buildRetrievableTranscriptIndex` in `lib/transcript.mjs` to post-last-compaction unresolved failures + last response
- [x] `S9.3` Omit read-only `(R)` from `formatSessionFilesFold` (and skip `FILES:` when `GIT_DIFF_STAT` already covers edits) and tighten `pre-compact` / `post-compaction` / `rules/AGENTS.md` prose to telegraphic imperatives
- [x] `S9.4` Update tests & domain docs (`docs/domains/{hooks-and-state,transcript-and-compaction}.md`), verify `node --test` all pass (69/69 pass)
