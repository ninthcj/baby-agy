# Hooks & State

Scope: `hooks.json`, `hooks/entry.mjs`, `lib/{handlers,protocol,state,guard,parser,fs-sync,agy-fast-compat,syntax-check,doc-sync,ratchet}.mjs`.

## Entrypoints & Protocol
- `hooks.json`: binds `SessionStart`, `PreToolUse`, `PostToolUse`, `PreInvocation`, `Stop` -> `node ./hooks/entry.mjs` (5s). Matcher: `write_file|edit_file|read_file|view_file|run_command|call_mcp_tool|mcp_agy-fast_fast_.*`.
- `entry.mjs` -> `handleEvent(payload, env)`: camelCase ProtoJSON, fail-open (`allow` on `PreToolUse`/`Stop`, `{}` else).
- `protocol.mjs`: `MAX_TODO_BYTES=6144`, sentinel `"[baby-agy:"`, bypass `BABY_AGY_BYPASS=1`/`AGY_TODO_BYPASS=1`. `resolveWorkspace` walks <=8 dirs up (before `$HOME`/`tmpdir`); active only with `.git` or `todo.md`.

## State (`state.mjs`)
- Atomic `.baby_agy_state.json` (64-conv LRU): `<artifactDirectoryPath>/scratch/` -> `$PLUGIN_DATA/` -> `/tmp/baby-agy-state.json`; key `conversationId||"__default__"`.
- Stores `seenFiles` (`[start,end|null,atOffset,atMs]`, max 200/32), `sessionFiles` (`R|W|RW`, max 25), `userSpine` (`[{text,step}]`, max 10/1600B), `observedContextWindow`, `recentStepDeltas` (max 3), `pendingCompactionReanchor`, `filesEditedSinceTodo`, `editOpsSinceTodo`, `recentFailures` (epoch-scoped), `fileHashHistory` (epoch-scoped), `todoStat`, `lastTodoChecklist`, `milestoneTransition`, `lastActiveStageTitle`, `turn.{modifiedBusinessFiles,updatedTodo,stopBlockedOnce,warnedUnplannedFiles,gitBaseline,lastCheckFailed,verifiedAfterLastEdit,warnedTestRatchet,doomLoopAlert,syntaxErrors,docDriftIssues}`.

## Parser & Guards (`parser.mjs`, `guard.mjs`, `doc-sync.mjs`)
- `parseTodoMd`: `IMMUTABLE ZONE`/`OVERWRITE ZONE`, `DENY_PATHS` (unions global + stage-level `stageDenyPaths`), `STAGE_RULES` (inline/heading/indented bullets in `OVERWRITE ZONE`), `VERIFY_CMD` (stage override + fallback `验收入口`), `DOMAIN ROUTER`, `ACTIVE_DOMAINS`, optional `ACTIVE_PLAN` (`none`->`null`), `ledgerItems`, `overwriteChecklist` (`[ ]|[~]|[x]|[-]`; `nextItem` prefers `[~]`).
- `doc-sync.mjs`: `resolveAffectedDocsForFiles` matches modified files against `DOMAIN ROUTER` boundaries (exact, dir prefix, `{a,b}` brace expansion) + prepends `ACTIVE_PLAN` for targeted `Stop`/`milestone-transition` cues; `findBrokenDocPaths` runs a <10ms `fs.existsSync` dead-path probe on `DOMAIN ROUTER` + `ACTIVE_DOMAINS` docs after `todo.md` updates (1-shot `[baby-agy:doc-drift]`, never scans planned future files in `OVERWRITE ZONE`/`ACTIVE_PLAN`).
- `validateTodoMutation`: `<=6144B` (`size-lock`) + `immutable-lock` (Ledger `[ ]->[x]`+pointer or `DOMAIN ROUTER` tail append only) + same-stage anti-shortcutting ratchet while unfinished `[ ]`/`[~]` remain (`premature-ledger-tick`, append-only `stage-rule-lock` for `STAGE_RULES`/stage `DENY_PATHS`, `scope-cut` blocking silent delete or bare `[-]` without reason, `checklist-rewrite` preserving original item text while allowing tail append or `>=2` sub-item splits; unlocked on `stageAllDone`; Sidecar UI passes `allowHumanToggle: true`).
- `PreToolUse`:
  - Always: `commandHitsGitGuard` (`reset --hard`, `checkout .`, `restore .`, `clean -f`, `push --force`, `rm -rf`), `detectHardcodedSecrets`.
  - Pre-bootstrap: blocks non-`docs/` & shell writes; allows `docs/*` + validated `todo.md`.
  - Post-bootstrap: WIP slot allowed; write tools (`write_file`/`edit_file`/`apply_edits`) run O(1) `syncCompactionPageFaultInPreToolUse` (catches mid-turn auto-compaction without swallowing next `PreInvocation` re-anchor); `todo.md` simulated+validated; business writes gate `todo-fix-pending`, `no-active-task`, `post-compaction-sync`, `pre-compact-flush`, `unread-file`/`unseen-lines` (line-shifted), `new-module-unplanned`.
  - Reads: `DENY_PATHS`, 1-shot `secret-file`, 1-shot inactive `domain-gate`.
  - Shell: `commandOverwritesTodo`, `commandHitsDenyPaths`, `commandHitsBashInterceptor` (`cat|head|nl|less|more|sed -n`).

## Sync, Compat, Syntax & Stop
- `fs-sync.mjs`: O(1) `mtimeMs+size` `syncTodoFromDisk` catches any `todo.md` edit -> milestone+ledger+`stageCutover`; `captureGitWorktreeFingerprint` catches unhooked edits.
- `agy-fast-compat.mjs`: unwraps eager (`mcp_agy-fast_fast_*`) & lazy (`call_mcp_tool`) ops.
- `syntax-check.mjs`: `.json` (no JSONC), `.js/.mjs/.cjs` (`node --check`, no JSX), `.py` (`ruff check --no-fix --select E9,F821,F822,F823,F811` ~15ms when installed, silent fallback to `python3 -B ast.parse`) -> 1-shot `[baby-agy:syntax-error]`.
- `ratchet.mjs`: `checkUnverifiedTodoTick` blocks ticking `[x]` after business edits until a passing verification command runs (when `VERIFY_CMD` set); `detectTestRatchetViolation` 1-shot blocks adding skip/trivial-pass markers or net-reducing test cases/assertions; `recordFailureForDoomLoop` (3 consecutive identical failures) & `recordFileHashForOscillation` (A->B->A hash rebound) trip 1-shot `[baby-agy:doom-loop]` on next `PreInvocation`.
- `PreInvocation`: silent `{}` steady; fires on compaction (or `pendingCompactionReanchor`, projecting compact `todo.md` via `compactTodoForModel` with inactive `DOMAIN ROUTER` rows, done `Ledger [x]` stages, older `[x]` items, and header-duplicated directives/HTML markers folded/stripped without touching disk), adaptive `auto` pre-compact alert, milestone (clean `(saved)`), syntax, doc-drift, doom-loop, or priority-gated `mid-run-nudge` (`>=4` files AND `>=2` edit ops, suppressed when higher-priority alerts fire). `formatSessionFilesFold` omits read-only `(R)` and hides `FILES:` whenever `GIT_DIFF_STAT` is present.
- `Stop`: anti-loop (`continuationActive`/non-`NO_TOOL_CALL` -> allow; `stopBlockedOnce` 1/turn); empty reply -> failed check -> unsynced `todo.md`.
