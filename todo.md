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
## S5 (Top-Harness Guardrails: Unverified-Tick, Test-Ratchet, Doom-Loop & Ruff Fast-Probe — Complete)
- **ACTIVE_DOMAINS:** `hooks-and-state`
- [x] `S5.1` Create `lib/ratchet.mjs` (`checkUnverifiedTodoTick`, `checkTestRatchet`, `recordFailureForDoomLoop`, `recordFileHashForOscillation`) and add turn fields in `lib/state.mjs`
- [x] `S5.2` Upgrade `lib/syntax-check.mjs` to use `ruff check --no-fix --select E9,F821,F822,F823,F811` (~15ms) for `.py` files with silent fallback to `python3 ast.parse`
- [x] `S5.3` Wire `lib/ratchet.mjs` into `lib/handlers.mjs` (`PreToolUse` unverified-tick & test-ratchet, `PostToolUse` verification/failure/hash tracking, `PreInvocation` 1-shot `[baby-agy:doom-loop]`)
- [x] `S5.4` Add tests in `tests/ratchet.test.mjs`, align `tests/lifecycle.test.mjs`, verify `node --test` (59/59 pass), archive docs, and push to GitHub
