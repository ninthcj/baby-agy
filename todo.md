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
## S6 (Adaptive Dual-Mode Timing: Auto Lookahead/Ceiling + Manual Golden-Window HUD — Complete)
- **ACTIVE_DOMAINS:** `transcript-and-compaction`, `hooks-and-state`
- [x] `S6.1` Upgrade `lib/state.mjs` and `lib/transcript.mjs` (`BABY_AGY_PRE_COMPACT_MODE=auto|manual|off`, 3-step lookahead, empirical ceiling calibration, epoch-scoped doom-loop state, `editOpsSinceTodo`)
- [x] `S6.2` Wire human-side `contextUsage` & `>=65%` golden `/compact` window into `lib/handlers.mjs`, `lib/surface.mjs`, `lib/workspace-bridge.mjs`, `lib/sidecar-service.mjs`, `cli/statusline.mjs`; add `mid-run-nudge` 2-op + priority gating
- [x] `S6.3` Add tests in `tests/timing.test.mjs`, align existing tests, run `node --test` (63/63 pass), archive docs, and push to GitHub
