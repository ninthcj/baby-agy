# Sidecar & CLI

Scope: `lib/{workspace-bridge,ledger,checkpoint,sidecar-service,api-handlers,surface}.mjs`, `sidecars/agy/`, `cli/{statusline,watch}.mjs`.

## Workspace Bridge & Pause (`workspace-bridge.mjs`)
- Atomic JSON `~/.gemini/antigravity/plugin_data/baby-agy/active_workspace.json` (`BABY_AGY_BRIDGE_PATH`): `active` + `recentRepos` (max 10); idle `PreInvocation` throttled 3s.
- `isRepoIgnored`/`setRepoIgnored`: pauses hooks via `<repo>/.baby-agy-ignore` or `<pluginData>/ignored_repos.json`.

## Ledger, Notes & History (`ledger.mjs`)
- Root = `dirname(resolveBridgePath(env))`:
  - `ledger/<YYYY-Www>.jsonl`: append-only `milestone|stage|compaction|note` (<=500 chars, <=12 files).
  - `notes/<slug>-<sha12>.md`: per-repo notes (`1024B` cap).
  - `preferences.json`: defaults `injectLedgerToAgent:false`, `injectPrivateNotesToAgent:false`, `ledgerInjectMaxItems:8` (1..20); `buildOptInAgentContext` injects only on opt-in at `SessionStart`/`POST_COMPACTION` (`900B` cap).
- RO history (`listTranscriptSessions`, `readTranscriptDigest`): scans `BABY_AGY_BRAIN_DIR` (`~/.gemini/antigravity/brain`), `mtime+size` cache (8MB cap, <=60 sessions, <=150 turns). `buildWeeklyExport` merges ledger + session digests.

## Git Checkpoints (`checkpoint.mjs`)
- <=15 snapshots/repo in `<pluginData>/checkpoints/<slug>-<sha12>.json`.
- `createCheckpoint`: temp `GIT_INDEX_FILE` + `git add -A` + `git write-tree` (4s) — zero index/branch/commit/stash pollution.
- `rewindCheckpoint`: verifies `treeSha`, auto-backups, `git add -A` -> `git read-tree --reset -u <treeSha>` -> `git reset --mixed HEAD` (keeps `.gitignore`d dirs).

## Sidecar Service, API & Server (`sidecar-service.mjs`, `api-handlers.mjs`, `sidecars/agy/`)
- `getSidecarState`: priority `manual` -> `hostUris` (`window`; `strictWindow` -> `window_empty`) -> `bridge.active` (`auto`) -> `recentRepos` -> `fallbackCwd`; `sinceSig` short-circuits polls.
- `toggleTodoChecklistItem`: fences `lineIndex>=overwriteStart`, `pending|in_progress|done|dropped`, optimistic `expectedText` (409), `validateTodoMutation` + atomic write.
- `readDomainDocPreview`: `realpathSync` containment + `DENY_PATHS` pre/post-symlink (`512KB` cap).
- `buildHandoffPrompt`: compact `todo.md`, active docs, `WIP_CHECKPOINT`, `git status --short`, `GIT_DIFF_STAT`, `RETRIEVABLE_HISTORY`.
- `createApiHandlers`/`dispatchApiRoute`: 15 routes (`GET /api/{health,state,doc,handoff,checkpoints,ledger,history,history/detail}`; `POST /api/{toggle,checkpoint,rewind,ignore,ledger/note,prefs,private-note}`).
- `server.mjs`: dynamic `sidecar_sdk` (0 deps) in Sidecar env, else `127.0.0.1` (`PORT=18765`, 128KB POST) + 3-tab `index.html`.

## Surface & CLI (`surface.mjs`, `cli/{statusline,watch}.mjs`)
- `detectSurface`: `cli|ide|app`; CLI transitions attach `metadata.user_markdown` (`formatCliUserCard`, 0 tokens).
- `statusline.mjs`: stdin JSON (150ms) -> 1-line ANSI bar (`NO_COLOR`/`BABY_TODO_NO_COLOR`).
- `watch.mjs`: `--once`/`--repo`/`--no-color` or TUI (`↑/↓`, `Space`, `l`, `r`, `v`, `p`, `f`, `w`; 1s poll).
