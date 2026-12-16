# Transcript & Compaction

Scope: `lib/transcript.mjs`, `lib/wip-checkpoint.mjs`, plus compaction/recovery hooks in `lib/handlers.mjs`.

## O(1) Tail Scanner (`lib/transcript.mjs`)
- `SessionStart` sets `transcriptOffset = getTranscriptFileSize(transcriptPath)` so prior history is skipped.
- `scanTranscriptForCompaction(payload, state, env)` runs on `PreInvocation`, reading only new bytes via `fs.openSync`+`fs.readSync`:
  - Caps: `INITIAL_TAIL_BYTES = 64 KB`, `COLD_START_FULL_LIMIT = 256 KB`, `MAX_DELTA_READ_BYTES = 512 KB`.
  - Drops cut first line on mid-file seek; rewinds `effectiveEndOffset` if trailing non-`\n` line fails `JSON.parse`.
  - Ignores own `SYSTEM_MESSAGE` with `[baby-agy:`, never real `CHECKPOINT`/`COMPACTION` steps quoting it.

## Compaction Signals & Re-Anchoring
- 3 signals:
  1. `steps-reset`: `initialNumSteps < lastInitialNumSteps`.
  2. `line:<step>:<tag>:<ts>`: `CONTEXT_SUMMARY|COMPACT|CHECKPOINT` in `type|source|event|kind`, boolean `compaction|isCompaction`, matching `SYSTEM_MESSAGE`, or `USER_INPUT` with `<CONTEXT_SUMMARY` outside `<USER_REQUEST>`.
  3. `ctx-drop`: `prevContextTokens >= 200_000` drops `<=45%` (`input_tokens|prompt_tokens + cache_read_tokens`).
- Dedupe & epoch reset: skips identical `lastCompactionMarker` and paired `steps-reset`/`line`/`ctx-drop` within `|step delta| <= 4`; compaction/CHECKPOINT lines discard pre-compaction summarizer tokens (`latestObservedTokens = null`) and explicit compaction resets `lastContextTokens = 0` when no post-compaction step has arrived yet, preventing `line: -> ctx-drop:` double-fire regardless of parallel tool-step count.
- On `compactionDetected` (or `pendingCompactionReanchor` set by `PreToolUse` Page Fault): prunes `seenFiles` only for `atOffset <= compactionOffset` (keeps post-`CHECKPOINT` reads), sets `postCompactionNeedsSync = true`, clears `preCompactNeedsFlush`, backfills `userSpine` from tail if empty (<=4 MB backward chunked scan preferring compact `transcript.jsonl`), logs `compaction` ledger entry, injects `[baby-agy:post-compaction]` with pre-digested header (`NEXT`, `READ`, `VERIFY`, `DENY`, `FILES`, `USER_INTENT_SPINE`, `WIP_CHECKPOINT`, `GIT_DIFF_STAT`, `RETRIEVABLE_HISTORY`), compact `todo.md`, and opt-in context.
- **Verbatim User Intent Spine**: O(1) incremental `USER_INPUT` mechanical tape recorder (filters ONLY empty & slash cmds, zero char-length/ack guessing, collapses consecutive exact/substring restatements with zero magic similarity thresholds, budget `Math.floor(MAX_TODO_BYTES/4) = 1536B`) injected ONLY on compaction (0 steady-state cache cost) as authoritative 1st-order truth over AGY's lossy summary; semantic distillation of active user constraints belongs to the hot 90% LLM brain in `wip_checkpoint.md`.

## 90% Adaptive WIP Checkpoint & Dual-Mode Timing (`lib/wip-checkpoint.mjs`, `lib/transcript.mjs`)
- Mode: `BABY_AGY_PRE_COMPACT_MODE=auto|manual|off` (default `auto`). Budget defaults to `512_000` (`BABY_AGY_CONTEXT_WINDOW_TOKENS` overrides), and self-calibrates `observedContextWindow` from real non-`/compact` auto-`CHECKPOINT` tokens (`>=64K`) for 200K/1M models.
- `auto`: fires 1-shot `[baby-agy:pre-compact]` at `>=90%` (`BABY_AGY_FLUSH_RATIO`) OR via physical 1-step ceiling inequality (`tokens >= resetThreshold && tokens + maxRecentDelta >= contextWindow`), setting `preCompactNeedsFlush = true`; resets `<75%`.
- `manual` / `off`: stays silent to the model (0 pre-compact interrupts), while `active_workspace.json` surfaces `contextUsage` so CLI `statusline` & milestone cards quietly show `ctx N% · /compact OK` at `>=65%` (0 model token noise).
- Ephemeral `<dirname(statePath)>/wip_checkpoint.md` (0 Git noise, 0 `todo.md` 6 KB tax; inject cap `1536B`). Always writable in `PreToolUse`, clears `preCompactNeedsFlush`, auto-deleted on `[x]` tick or `stageCutover`. `readGitDiffStat` runs `git diff --stat HEAD` (1.2s).

## Ghost-Stop, Failure Scan & Retrievable Index
- `detectEmptyPlannerReply`: scans last 64 KB backwards, skips `SYSTEM_MESSAGE`, matches latest `PLANNER_RESPONSE` (`status==="DONE"` or unset, whitespace `content`, `output_tokens > 0 || thinking`) -> 1-shot `continueStop([baby-agy:empty-reply])`.
- `detectRecentTranscriptCheckFailure`: scans last 64 KB back to `USER_INPUT`, inspects only `GENERIC` tool results (skips `read_file` & empty exit-1 probes) for unrecovered `exit N` / `VERIFY FAIL` / `Checks: N failed`.
- `buildRetrievableTranscriptIndex`: scans last 256 KB scoped to the latest active/just-compacted epoch (drops prior-epoch entries before an earlier compaction boundary), prefers sibling `transcript_full.jsonl`, clears resolved `[verify-fail]` entries once a subsequent `CHECK_PASS_PATTERNS` result appears, computes 1-based lines, and emits <=4 pointers (unresolved `verify-fail`, `truncated_fields`, + 1 `last-response`).
