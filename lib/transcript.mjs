import fs from "node:fs";
import path from "node:path";
import { MAX_TODO_BYTES, MESSAGE_SENTINEL_PREFIX } from "./protocol.mjs";

const INITIAL_TAIL_BYTES = 64 * 1024; // 64 KB cap on cold start of huge transcripts
const COLD_START_FULL_LIMIT = 256 * 1024; // Read from 0 if transcript <= 256 KB
const MAX_DELTA_READ_BYTES = 512 * 1024; // Cap single incremental chunk at 512 KB

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 512_000; // AGY default 512K window (empirically verified: median 515K)
// Empirically calibrated across 32 real AGY compactions (manual /compact 442K-489K, auto median 515K):
// 90% (~460.8K) leaves 1-2 warm-cache steps of headroom before auto-compaction and covers pre-/compact flushes.
export const DEFAULT_PRE_COMPACT_RATIO = 0.90;
// Aligned with existing cli/statusline.mjs yellow context band (>=65%); 待校准 (TBD-calibrate).
export const GOLDEN_COMPACT_WINDOW_RATIO = 0.65;
const PRE_COMPACT_RESET_RATIO = 0.75; // Hysteresis reset floor below DEFAULT_PRE_COMPACT_RATIO (待校准)
const MIN_EMPIRICAL_WINDOW_TOKENS = 64_000; // Smallest modern coding-LLM context tier (64K protocol floor)
const MAX_RECENT_STEP_DELTAS = 3; // Sliding burn-rate sample window (待校准)

export function resolvePreCompactMode(env = process.env) {
  const raw = String(env?.BABY_AGY_PRE_COMPACT_MODE || "").trim().toLowerCase();
  if (raw === "manual" || raw === "off") return raw;
  return "auto";
}

// Verbatim User Intent Spine bounds:
// Total byte budget derived directly from protocol MAX_TODO_BYTES (1/4 = 1536B, matching wip-checkpoint.mjs).
// Mechanical tape recorder only: never filter by char length or guess semantic importance.
const MAX_USER_SPINE_BYTES = Math.floor(MAX_TODO_BYTES / 4);
const MAX_USER_SPINE_ENTRIES = 10; // Display count cap within MAX_USER_SPINE_BYTES (待校准)
const MAX_USER_SPINE_ITEM_CHARS = 220; // Per-entry truncation cap (待校准)

const COMPACTION_TYPE_RE = /(?:CONTEXT_SUMMARY|COMPACT|CHECKPOINT)/i;
const COMPACTION_CONTENT_RE =
  /(?:CONTEXT_SUMMARY|<context_summary>|conversation\s+(?:was\s+)?compacted|compaction\s+summary|checkpoint\s+summary)/i;
const USER_INPUT_CONTEXT_SUMMARY_RE = /<\s*CONTEXT_SUMMARY\b/i;
const USER_REQUEST_BLOCK_RE = /<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/gi;
const USER_REQUEST_EXTRACT_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i;
const STRIP_USER_WRAPPER_RE =
  /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE)\b[^>]*>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY|SYSTEM_MESSAGE)>/gi;
const SLASH_COMMAND_RE = /^\/[a-z0-9_-]+(?:\s|$)/i;

function readByteRangeSync(filePath, startOffset, length) {
  if (length <= 0) return "";
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(length);
    let totalRead = 0;
    while (totalRead < length) {
      const bytesRead = fs.readSync(fd, buf, totalRead, length - totalRead, startOffset + totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    return buf.subarray(0, totalRead).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function parsePositiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function extractContextTokensFromObj(obj) {
  if (!obj || typeof obj !== "object") return null;
  const inTok = typeof obj.input_tokens === "number" && obj.input_tokens >= 0 ? obj.input_tokens : null;
  const cacheTok =
    typeof obj.cache_read_tokens === "number" && obj.cache_read_tokens >= 0 ? obj.cache_read_tokens : 0;
  if (inTok !== null) {
    return inTok + cacheTok;
  }
  if (typeof obj.prompt_tokens === "number" && obj.prompt_tokens >= 0) {
    return obj.prompt_tokens + cacheTok;
  }
  return null;
}

function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string" && raw.trim()) {
    const ms = Date.parse(raw.trim());
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function normalizeForDedup(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

/**
 * Deterministic consecutive restatement check (zero arbitrary similarity thresholds):
 * true iff normalized texts are equal or one is an exact verbatim substring of the other.
 */
function isNearDuplicateDirective(prevText, nextText) {
  const a = normalizeForDedup(prevText);
  const b = normalizeForDedup(nextText);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return longer.includes(shorter);
}

function extractUserDirectiveFromObj(obj) {
  if (!obj || obj.type !== "USER_INPUT" || typeof obj.content !== "string") return null;
  const raw = obj.content;
  const extracted = USER_REQUEST_EXTRACT_RE.exec(raw)?.[1] ?? raw.replace(STRIP_USER_WRAPPER_RE, "");
  const cleaned = extracted
    .replace(/```[\s\S]*?```/g, "[code]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return null;
  if (SLASH_COMMAND_RE.test(cleaned)) return null;

  const text =
    cleaned.length > MAX_USER_SPINE_ITEM_CHARS
      ? cleaned.slice(0, MAX_USER_SPINE_ITEM_CHARS - 1).trimEnd() + "…"
      : cleaned;
  const rawStep = obj.step_index ?? obj.stepIdx;
  const step = Number.isInteger(rawStep) && rawStep >= 0 ? rawStep : null;
  return { text, step };
}

function appendUserSpineEntry(state, entry) {
  if (!entry || !entry.text) return false;
  if (!Array.isArray(state.userSpine)) {
    state.userSpine = [];
  }
  const next = state.userSpine.map((e) => ({ text: e.text, step: e.step ?? null }));
  const last = next[next.length - 1];
  if (last && isNearDuplicateDirective(last.text, entry.text)) {
    if (last.text === entry.text && last.step === entry.step) return false;
    next[next.length - 1] = entry;
  } else {
    const dupIdx = next.findIndex((e) => normalizeForDedup(e.text) === normalizeForDedup(entry.text));
    if (dupIdx >= 0) {
      next.splice(dupIdx, 1);
    }
    next.push(entry);
  }

  while (next.length > MAX_USER_SPINE_ENTRIES) {
    next.shift();
  }
  while (
    next.length > 1 &&
    next.reduce((sum, e) => sum + Buffer.byteLength(e.text, "utf8") + 16, 0) > MAX_USER_SPINE_BYTES
  ) {
    next.shift();
  }

  const changed = JSON.stringify(state.userSpine) !== JSON.stringify(next);
  if (changed) {
    state.userSpine = next;
  }
  return changed;
}

const SPINE_BACKFILL_CHUNK_BYTES = COLD_START_FULL_LIMIT; // 256 KB step
const SPINE_BACKFILL_MAX_SCAN_BYTES = 16 * COLD_START_FULL_LIMIT; // 4 MB cap (~1-2 compaction cycles, 待校准)

/**
 * Cold-start fallback for pre-existing sessions: walks backwards in 256 KB chunks
 * (preferring compact sibling transcript.jsonl over transcript_full.jsonl) until
 * MAX_USER_SPINE_ENTRIES substantive directives are found or 4 MB scanned.
 */
export function backfillUserSpineFromTail(transcriptPath, state) {
  if (!transcriptPath || typeof transcriptPath !== "string") return false;
  if (Array.isArray(state.userSpine) && state.userSpine.length > 0) return false;

  let scanPath = transcriptPath;
  if (path.basename(transcriptPath) === "transcript_full.jsonl") {
    const compactSibling = path.join(path.dirname(transcriptPath), "transcript.jsonl");
    if (fs.existsSync(compactSibling)) {
      scanPath = compactSibling;
    }
  }

  let stat;
  try {
    stat = fs.statSync(scanPath);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size === 0) return false;

  const collectedReversed = [];
  let cursor = stat.size;
  let scanned = 0;

  while (cursor > 0 && scanned < SPINE_BACKFILL_MAX_SCAN_BYTES && collectedReversed.length < MAX_USER_SPINE_ENTRIES * 2) {
    const startOffset = Math.max(0, cursor - SPINE_BACKFILL_CHUNK_BYTES);
    const len = cursor - startOffset;
    const chunk = readByteRangeSync(scanPath, startOffset, len);
    const rawLines = chunk.split("\n");
    const startIdx = startOffset > 0 ? 1 : 0;

    for (let i = rawLines.length - 1; i >= startIdx; i--) {
      const line = rawLines[i].trim();
      if (!line || !line.includes("USER_INPUT")) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const directive = extractUserDirectiveFromObj(obj);
      if (directive) {
        collectedReversed.push(directive);
        if (collectedReversed.length >= MAX_USER_SPINE_ENTRIES * 2) break;
      }
    }

    scanned += len;
    cursor = startOffset;
  }

  collectedReversed.reverse();
  let changed = false;
  for (const directive of collectedReversed) {
    if (appendUserSpineEntry(state, directive)) {
      changed = true;
    }
  }
  return changed;
}

export function formatUserIntentSpine(userSpine) {
  if (!Array.isArray(userSpine) || userSpine.length === 0) return "";
  const lines = [
    "USER_INTENT_SPINE (verbatim user directives from disk — authoritative over compaction summary):"
  ];
  for (const item of userSpine) {
    if (!item?.text) continue;
    const prefix = Number.isInteger(item.step) ? `[step ${item.step}] ` : "";
    lines.push(`- ${prefix}${item.text}`);
  }
  return lines.length > 1 ? lines.join("\n") : "";
}

function isManualCompactCommandObj(obj) {
  if (!obj || obj.type !== "USER_INPUT" || typeof obj.content !== "string") return false;
  const extracted = USER_REQUEST_EXTRACT_RE.exec(obj.content)?.[1] ?? obj.content;
  return /^\/compact(?:\s|$)/i.test(extracted.trim());
}

function inspectJsonLine(line, fallbackOffset) {
  if (!line) {
    return { marker: null, contextTokens: null, createdAtMs: null, userDirective: null, isManualCompactCmd: false };
  }

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return { marker: null, contextTokens: null, createdAtMs: null, userDirective: null, isManualCompactCmd: false };
  }
  if (!obj || typeof obj !== "object") {
    return { marker: null, contextTokens: null, createdAtMs: null, userDirective: null, isManualCompactCmd: false };
  }

  // Ignore ONLY our own injected SYSTEM_MESSAGE steps to avoid self-triggering.
  // NEVER skip real CHECKPOINT/COMPACTION steps even if their summary quotes `[baby-agy:`.
  if (
    (obj.type === "SYSTEM_MESSAGE" || obj.role === "system") &&
    typeof obj.content === "string" &&
    obj.content.includes(MESSAGE_SENTINEL_PREFIX)
  ) {
    return { marker: null, contextTokens: null, createdAtMs: null, userDirective: null, isManualCompactCmd: false };
  }

  const contextTokens = extractContextTokensFromObj(obj);
  const createdAtMs = parseTimestampMs(obj.created_at ?? obj.timestamp);
  const userDirective = extractUserDirectiveFromObj(obj);
  const isManualCompactCmd = isManualCompactCommandObj(obj);

  let matched = false;
  let tag = "compact";

  if (typeof obj.type === "string" && COMPACTION_TYPE_RE.test(obj.type)) {
    matched = true;
    tag = obj.type;
  } else if (typeof obj.source === "string" && COMPACTION_TYPE_RE.test(obj.source)) {
    matched = true;
    tag = obj.source;
  } else if (typeof obj.event === "string" && COMPACTION_TYPE_RE.test(obj.event)) {
    matched = true;
    tag = obj.event;
  } else if (typeof obj.kind === "string" && COMPACTION_TYPE_RE.test(obj.kind)) {
    matched = true;
    tag = obj.kind;
  } else if (
    obj.compaction === true ||
    obj.isCompaction === true ||
    obj.metadata?.compaction === true ||
    obj.metadata?.isCompaction === true
  ) {
    matched = true;
    tag = obj.type || "compaction_flag";
  } else if (
    (obj.type === "SYSTEM_MESSAGE" || obj.role === "system") &&
    typeof obj.content === "string" &&
    COMPACTION_CONTENT_RE.test(obj.content)
  ) {
    matched = true;
    tag = "system_context_summary";
  } else if (
    obj.type === "USER_INPUT" &&
    typeof obj.content === "string" &&
    USER_INPUT_CONTEXT_SUMMARY_RE.test(obj.content.replace(USER_REQUEST_BLOCK_RE, ""))
  ) {
    matched = true;
    tag = "user_input_context_summary";
  }

  if (!matched) return { marker: null, contextTokens, createdAtMs, userDirective, isManualCompactCmd };

  const stepId = obj.step_index ?? obj.stepIdx ?? obj.index ?? "na";
  const ts = obj.created_at ?? obj.timestamp ?? fallbackOffset;
  return { marker: `line:${stepId}:${tag}:${ts}`, contextTokens, createdAtMs, userDirective, isManualCompactCmd };
}

/**
 * Initialize transcript offset to current EOF (used on SessionStart so historical lines aren't scanned).
 */
export function getTranscriptFileSize(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return 0;
  try {
    const stat = fs.statSync(transcriptPath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

/**
 * O(1) incremental tail reader for AGY transcript.jsonl.
 * Reads ONLY newly appended bytes since state.transcriptOffset via fs.openSync + fs.readSync.
 * Returns { compactionDetected, compactionMarker, dirty }.
 */
export function scanTranscriptForCompaction(payload = {}, state = {}, env = process.env) {
  const transcriptPath = typeof payload.transcriptPath === "string" ? payload.transcriptPath.trim() : "";
  const initialNumSteps =
    typeof payload.initialNumSteps === "number" && Number.isFinite(payload.initialNumSteps)
      ? payload.initialNumSteps
      : null;

  const preCompactMode = resolvePreCompactMode(env);
  const explicitWindow = parsePositiveNumber(env?.BABY_AGY_CONTEXT_WINDOW_TOKENS, 0);
  const explicitFlushRatio = parsePositiveNumber(env?.BABY_AGY_FLUSH_RATIO, 0);

  let dirty = false;
  let detectedMarker = null;
  let detectedCompactionOffset = null;
  let detectedCompactionAtMs = null;
  let detectedPreCompactTokens = null;
  let sawManualCompactCmd = false;
  let latestObservedTokens = null;

  // Signal 1: initialNumSteps rollback/reset
  if (
    initialNumSteps !== null &&
    typeof state.lastInitialNumSteps === "number" &&
    initialNumSteps < state.lastInitialNumSteps
  ) {
    const currentSize = getTranscriptFileSize(transcriptPath);
    detectedMarker = `steps-reset:${state.lastInitialNumSteps}->${initialNumSteps}@${currentSize}`;
  }

  if (initialNumSteps !== null && initialNumSteps !== state.lastInitialNumSteps) {
    state.lastInitialNumSteps = initialNumSteps;
    dirty = true;
  }

  // Signal 2: O(1) incremental tail scan of transcript.jsonl
  if (transcriptPath) {
    let stat = null;
    try {
      stat = fs.statSync(transcriptPath);
    } catch {
      stat = null;
    }

    if (stat && stat.isFile()) {
      const fileSize = stat.size;
      let prevOffset = typeof state.transcriptOffset === "number" && state.transcriptOffset >= 0 ? state.transcriptOffset : 0;

      if (!state.transcriptInitialized) {
        state.transcriptInitialized = true;
        dirty = true;
      }

      if (fileSize !== prevOffset) {
        let startOffset = prevOffset;
        let truncated = false;

        if (fileSize < prevOffset) {
          // Transcript truncated/rewritten
          truncated = true;
          startOffset = fileSize > INITIAL_TAIL_BYTES ? fileSize - INITIAL_TAIL_BYTES : 0;
        } else if (prevOffset === 0 && fileSize > COLD_START_FULL_LIMIT) {
          // Cold start on huge pre-existing transcript: only scan tail window
          startOffset = fileSize - INITIAL_TAIL_BYTES;
        } else if (fileSize - prevOffset > MAX_DELTA_READ_BYTES) {
          startOffset = fileSize - MAX_DELTA_READ_BYTES;
        }

        const bytesToRead = fileSize - startOffset;
        const chunk = readByteRangeSync(transcriptPath, startOffset, bytesToRead);
        const endsWithNewline = chunk.endsWith("\n");
        const rawLines = chunk.split("\n");

        // If we started mid-file from a capped tail, drop the first potentially cut line
        const firstLineCut = startOffset > 0 && startOffset !== prevOffset;
        const startIdx = firstLineCut ? 1 : 0;

        let effectiveEndOffset = fileSize;
        let endIdx = rawLines.length;
        if (!endsWithNewline && rawLines.length > 0) {
          const lastLine = rawLines[rawLines.length - 1];
          if (lastLine.trim()) {
            // Check if last line is valid complete JSON; if partial, rewind offset to re-read next call
            try {
              JSON.parse(lastLine);
            } catch {
              effectiveEndOffset = fileSize - Buffer.byteLength(lastLine, "utf8");
              endIdx = rawLines.length - 1;
            }
          }
        }

        let latestLineMarker = null;
        let latestLineCompactionOffset = null;
        let latestLineCompactionAtMs = null;
        let latestLinePreCompactTokens = null;
        let lineByteCursor = startOffset;
        if (startIdx === 1 && rawLines.length > 0) {
          lineByteCursor += Buffer.byteLength(rawLines[0], "utf8") + 1;
        }
        for (let i = startIdx; i < endIdx; i++) {
          const rawLine = rawLines[i];
          const lineBytes = Buffer.byteLength(rawLine, "utf8") + (i < rawLines.length - 1 ? 1 : 0);
          lineByteCursor += lineBytes;
          const line = rawLine.trim();
          if (!line) continue;
          const { marker, contextTokens, createdAtMs, userDirective, isManualCompactCmd } = inspectJsonLine(
            line,
            `${startOffset}:${i}`
          );
          if (isManualCompactCmd) {
            sawManualCompactCmd = true;
          }
          if (userDirective && appendUserSpineEntry(state, userDirective)) {
            dirty = true;
          }
          if (marker) {
            latestLineMarker = marker;
            latestLineCompactionOffset = lineByteCursor;
            latestLineCompactionAtMs = createdAtMs;
            latestLinePreCompactTokens = contextTokens;
            // Compaction / CHECKPOINT lines report the summarizer's pre-compaction input,
            // never the post-compaction live context; discard prior tokens and only sample steps after it.
            latestObservedTokens = null;
          } else if (contextTokens !== null) {
            latestObservedTokens = contextTokens;
          }
        }

        if (latestLineMarker) {
          detectedMarker = latestLineMarker;
          detectedCompactionOffset = latestLineCompactionOffset;
          detectedCompactionAtMs = latestLineCompactionAtMs;
          detectedPreCompactTokens = latestLinePreCompactTokens;
        } else if (truncated && !detectedMarker && prevOffset > 0) {
          // File shrank cleanly without explicit summary line — treat only if steps also reset (already handled above)
        }

        if (effectiveEndOffset !== state.transcriptOffset) {
          state.transcriptOffset = effectiveEndOffset;
          dirty = true;
        }
      }
    }
  }

  const prevContextTokens = typeof state.lastContextTokens === "number" ? state.lastContextTokens : 0;

  // Signal 3 (fallback): massive context cliff (>=200K dropping by >55% in one step) catches
  // compaction even if AGY renames CHECKPOINT step types in future releases.
  if (
    !detectedMarker &&
    latestObservedTokens !== null &&
    prevContextTokens >= 200_000 &&
    latestObservedTokens > 0 &&
    latestObservedTokens <= prevContextTokens * 0.45
  ) {
    detectedMarker = `ctx-drop:${prevContextTokens}->${latestObservedTokens}@${state.transcriptOffset}`;
  }

  if (latestObservedTokens !== null) {
    if (!detectedMarker && prevContextTokens > 0 && latestObservedTokens > prevContextTokens) {
      const delta = latestObservedTokens - prevContextTokens;
      if (!Array.isArray(state.recentStepDeltas)) state.recentStepDeltas = [];
      state.recentStepDeltas = [...state.recentStepDeltas, delta].slice(-MAX_RECENT_STEP_DELTAS);
      dirty = true;
    }
    if (latestObservedTokens !== state.lastContextTokens) {
      state.lastContextTokens = latestObservedTokens;
      dirty = true;
    }
  } else if (detectedMarker && state.lastContextTokens !== 0) {
    // Explicit compaction boundary invalidates the pre-compaction token high-water mark
    // so the first post-compaction PLANNER_RESPONSE can never falsely trigger ctx-drop,
    // regardless of how many parallel tool steps occur before the next PreInvocation.
    state.lastContextTokens = 0;
    dirty = true;
  }

  let compactionDetected = false;
  let compactionMarker = null;

  if (detectedMarker && detectedMarker !== state.lastCompactionMarker) {
    const prevMarker = state.lastCompactionMarker || "";
    const prevStep = typeof state.lastCompactionStep === "number" ? state.lastCompactionStep : null;
    const isPairedSameCompact =
      prevStep !== null &&
      initialNumSteps !== null &&
      Math.abs(initialNumSteps - prevStep) <= 4 &&
      ((prevMarker.startsWith("steps-reset:") && detectedMarker.startsWith("line:")) ||
        (prevMarker.startsWith("line:") && detectedMarker.startsWith("steps-reset:")) ||
        (prevMarker.startsWith("line:") && detectedMarker.startsWith("ctx-drop:")) ||
        (prevMarker.startsWith("ctx-drop:") && detectedMarker.startsWith("line:")));

    state.lastCompactionMarker = detectedMarker;
    if (initialNumSteps !== null) {
      state.lastCompactionStep = initialNumSteps;
    }
    if (state.preCompactWarned) {
      state.preCompactWarned = false;
    }
    if (Array.isArray(state.recentStepDeltas) && state.recentStepDeltas.length > 0) {
      state.recentStepDeltas = [];
    }
    // Self-calibrate real auto-compaction ceiling for non-512K models (200K / 1M) when not explicitly pinned
    if (
      !explicitWindow &&
      !sawManualCompactCmd &&
      typeof detectedPreCompactTokens === "number" &&
      detectedPreCompactTokens >= MIN_EMPIRICAL_WINDOW_TOKENS
    ) {
      state.observedContextWindow = Math.trunc(detectedPreCompactTokens);
    }
    dirty = true;

    if (!isPairedSameCompact) {
      compactionDetected = true;
      compactionMarker = detectedMarker;
    }
  }

  const contextWindow =
    explicitWindow ||
    (typeof state.observedContextWindow === "number" && state.observedContextWindow >= MIN_EMPIRICAL_WINDOW_TOKENS
      ? state.observedContextWindow
      : DEFAULT_CONTEXT_WINDOW_TOKENS);
  const flushRatio = explicitFlushRatio || DEFAULT_PRE_COMPACT_RATIO;
  const flushThreshold = Math.round(contextWindow * flushRatio);
  const resetThreshold = Math.round(contextWindow * PRE_COMPACT_RESET_RATIO);

  // Dual-mode pre-compaction flush alert (auto: 90% + physical 1-step ceiling lookahead; manual/off: silent to model)
  let preCompactAlert = null;
  const currentTokens = typeof state.lastContextTokens === "number" ? state.lastContextTokens : 0;
  const contextUsage = {
    tokens: currentTokens,
    windowTokens: contextWindow,
    percent: currentTokens > 0 ? Math.round((currentTokens / contextWindow) * 100) : 0
  };
  if (!compactionDetected) {
    if (state.preCompactWarned && currentTokens > 0 && currentTokens < resetThreshold) {
      state.preCompactWarned = false;
      dirty = true;
    } else if (preCompactMode === "auto" && !state.preCompactWarned && currentTokens > 0) {
      const maxRecentDelta =
        Array.isArray(state.recentStepDeltas) && state.recentStepDeltas.length > 0
          ? Math.max(...state.recentStepDeltas)
          : 0;
      const hitStatic = currentTokens >= flushThreshold;
      // Physical 1-step ceiling inequality: once above post-compaction hysteresis floor (resetThreshold),
      // trigger if 1 more step at the observed burn rate would hit contextWindow before another turn runs.
      const hitLookahead =
        !explicitFlushRatio &&
        maxRecentDelta > 0 &&
        currentTokens >= resetThreshold &&
        currentTokens + maxRecentDelta >= contextWindow;
      if (hitStatic || hitLookahead) {
        state.preCompactWarned = true;
        dirty = true;
        preCompactAlert = {
          tokens: currentTokens,
          windowTokens: contextWindow,
          percent: contextUsage.percent,
          viaLookahead: !hitStatic
        };
      }
    }
  }

  const compactionOffset = compactionDetected
    ? (detectedCompactionOffset ?? state.transcriptOffset ?? 0)
    : null;
  const compactionAtMs = compactionDetected ? detectedCompactionAtMs : null;

  return {
    compactionDetected,
    compactionMarker,
    compactionOffset,
    compactionAtMs,
    preCompactAlert,
    preCompactMode,
    contextUsage,
    dirty
  };
}

const TRANSCRIPT_CHECK_TAIL_BYTES = 64 * 1024;
const READ_FILE_OUTPUT_RE = /(?:^|\n)Showing lines \d+-\d+ of \d+/;
const CHECK_FAIL_PATTERNS = [
  /(?:^|\n)Command exited with code [1-9]\d*\b/i,
  /(?:^|\n)Applied edits to \d+ file\(s\):\s*\[VERIFY FAIL\b[^\n]{0,80}/i,
  /(?:^|\n)Verify \[FAIL \(exit [1-9]\d*\)[^\n]{0,60}/i,
  /(?:^|\n)Checks:[^\n]*\b[1-9]\d*\s+(?:failed|timed out)\b[^\n]{0,60}/i
];
const CHECK_PASS_PATTERNS = [
  /(?:^|\n)Command exited with code 0\b/i,
  /(?:^|\n)Verify \[PASS\b/i,
  /(?:^|\n)Checks:\s*\d+\s+passed\s+\(wall:/i
];

/**
 * O(1) tail scan of the last 64 KB of transcript.jsonl to catch unrecovered
 * command/verify failures in the current turn (especially MCP tools like
 * agy-fast run_checks / apply_edits(verify) that report failure text without
 * setting top-level PostToolUse payload.error).
 * Strictly inspects ONLY tool-result (GENERIC) steps and skips read_file output
 * so prose or source code quoting error strings never false-triggers.
 */
export function detectRecentTranscriptCheckFailure(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

  const startOffset = stat.size > TRANSCRIPT_CHECK_TAIL_BYTES ? stat.size - TRANSCRIPT_CHECK_TAIL_BYTES : 0;
  const chunk = readByteRangeSync(transcriptPath, startOffset, stat.size - startOffset);
  const rawLines = chunk.split("\n");
  const startIdx = startOffset > 0 ? 1 : 0;

  const turnObjs = [];
  for (let i = rawLines.length - 1; i >= startIdx; i--) {
    const line = rawLines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (obj.type === "USER_INPUT") break;
    // Ignore model prose (PLANNER_RESPONSE), checkpoints, and system messages
    if (obj.type !== "GENERIC") continue;
    turnObjs.push(obj);
  }

  turnObjs.reverse();
  let lastFailure = null;

  for (const obj of turnObjs) {
    const candidates = [obj.error, obj.content, obj.output, obj.result].filter(
      (v) => typeof v === "string" && v.length > 0
    );
    if (candidates.length === 0) continue;
    const text = candidates.join("\n");

    // Never misread source code returned by read_file / view_file as command output
    if (READ_FILE_OUTPUT_RE.test(text)) continue;

    // Ignore empty-output `Command exited with code 1.` (POSIX grep/rg/test "no match" probe)
    if (
      /(?:^|\n)Command exited with code 1\.?\s*(?:\n+Command output:\s*)?$/i.test(text.trim())
    ) {
      continue;
    }

    let matchedFail = null;
    for (const re of CHECK_FAIL_PATTERNS) {
      const m = re.exec(text);
      if (m) {
        matchedFail = m[0].trim().slice(0, 100);
        break;
      }
    }
    if (matchedFail) {
      lastFailure = matchedFail;
      continue;
    }

    if (lastFailure && CHECK_PASS_PATTERNS.some((re) => re.test(text))) {
      lastFailure = null;
    }
  }

  return lastFailure;
}

/**
 * O(1) tail check for thought-only ghost stops (e.g. model consumes thousands of
 * thinking tokens then emits only "\n" / whitespace with status DONE and stops).
 * Never triggers on user-canceled steps (status !== "DONE") or tool-call steps.
 */
export function detectEmptyPlannerReply(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }
  if (!stat.isFile() || stat.size === 0) return null;

  const startOffset = stat.size > TRANSCRIPT_CHECK_TAIL_BYTES ? stat.size - TRANSCRIPT_CHECK_TAIL_BYTES : 0;
  const chunk = readByteRangeSync(transcriptPath, startOffset, stat.size - startOffset);
  const rawLines = chunk.split("\n");
  const startIdx = startOffset > 0 ? 1 : 0;

  for (let i = rawLines.length - 1; i >= startIdx; i--) {
    const line = rawLines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    // Skip SDK/hook system notices; inspect the latest real turn step only
    if (obj.type === "SYSTEM_MESSAGE") continue;
    if (obj.type !== "PLANNER_RESPONSE") return null;

    if (obj.status && obj.status !== "DONE") return null;
    const content = typeof obj.content === "string" ? obj.content : "";
    if (content.trim().length > 0) return null;

    const outTok = typeof obj.output_tokens === "number" && obj.output_tokens > 0 ? obj.output_tokens : 0;
    const hasThinking = typeof obj.thinking === "string" && obj.thinking.trim().length > 0;
    if (outTok > 0 || hasThinking) {
      return {
        stepIndex: obj.step_index ?? obj.stepIdx ?? null,
        outputTokens: outTok
      };
    }
    return null;
  }

  return null;
}

const INDEX_TAIL_BYTES = COLD_START_FULL_LIMIT; // Reuse 256 KB tail window

function countNewlinesBeforeOffset(filePath, byteOffset) {
  if (byteOffset <= 0) return 0;
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.allocUnsafe(Math.min(65536, byteOffset));
    let pos = 0;
    let count = 0;
    while (pos < byteOffset) {
      const toRead = Math.min(buf.length, byteOffset - pos);
      const n = fs.readSync(fd, buf, 0, toRead, pos);
      if (n <= 0) break;
      for (let i = 0; i < n; i++) {
        if (buf[i] === 10) count++;
      }
      pos += n;
    }
    return count;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Retrievable shake index (inspired by omp's swap-to-disk artifact pointers):
 * Scans transcript.jsonl using AGY native protocol fields (verify failures,
 * `truncated_fields` pointers, and latest PLANNER_RESPONSE) and always computes
 * exact 1-based line numbers into transcript_full.jsonl for on-demand `read_file`.
 */
export function buildRetrievableTranscriptIndex(transcriptPath, { maxEntries = 4 } = {}) {
  if (!transcriptPath || typeof transcriptPath !== "string") {
    return { retrievalPath: null, entries: [] };
  }
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return { retrievalPath: null, entries: [] };
  }
  if (!stat.isFile() || stat.size === 0) {
    return { retrievalPath: null, entries: [] };
  }

  // Prefer sibling transcript_full.jsonl for untruncated retrieval when present
  let retrievalPath = transcriptPath;
  if (path.basename(transcriptPath) === "transcript.jsonl") {
    const fullSibling = path.join(path.dirname(transcriptPath), "transcript_full.jsonl");
    if (fs.existsSync(fullSibling)) {
      retrievalPath = fullSibling;
    }
  }

  const startOffset = stat.size > INDEX_TAIL_BYTES ? stat.size - INDEX_TAIL_BYTES : 0;
  const baseLineOffset = startOffset > 0 ? countNewlinesBeforeOffset(transcriptPath, startOffset) : 0;
  const chunk = readByteRangeSync(transcriptPath, startOffset, stat.size - startOffset);
  const rawLines = chunk.split("\n");
  const startIdx = startOffset > 0 ? 1 : 0;

  const parsedLines = [];
  const compactionPositions = [];
  for (let i = startIdx; i < rawLines.length; i++) {
    const line = rawLines[i].trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;
    if (
      (obj.type === "SYSTEM_MESSAGE" || obj.role === "system") &&
      typeof obj.content === "string" &&
      obj.content.includes(MESSAGE_SENTINEL_PREFIX)
    ) {
      continue;
    }
    const lineNo = baseLineOffset + i + 1;
    const isCompactionBoundary =
      (typeof obj.type === "string" && COMPACTION_TYPE_RE.test(obj.type)) ||
      obj.compaction === true ||
      obj.isCompaction === true;
    const pos = parsedLines.length;
    parsedLines.push({ obj, lineNo, isCompactionBoundary });
    if (isCompactionBoundary) {
      compactionPositions.push(pos);
    }
  }

  // Scope retrievable history strictly to the latest active/just-compacted epoch:
  // if a trailing CHECKPOINT just fired (no real steps after it), scan from the previous compaction boundary;
  // otherwise scan after the latest compaction boundary.
  let epochStartPos = 0;
  if (compactionPositions.length > 0) {
    const lastCompPos = compactionPositions[compactionPositions.length - 1];
    const hasStepsAfterLastComp = parsedLines.slice(lastCompPos + 1).some((e) => !e.isCompactionBoundary);
    if (hasStepsAfterLastComp) {
      epochStartPos = lastCompPos + 1;
    } else if (compactionPositions.length >= 2) {
      epochStartPos = compactionPositions[compactionPositions.length - 2] + 1;
    }
  }

  const toolCandidates = [];
  let lastPlannerEntry = null;

  for (let pIdx = epochStartPos; pIdx < parsedLines.length; pIdx++) {
    const { obj, lineNo, isCompactionBoundary } = parsedLines[pIdx];
    if (isCompactionBoundary) continue;
    const stepIdx = obj.step_index ?? obj.stepIdx ?? null;

    if (obj.type === "GENERIC") {
      const content = typeof obj.content === "string" ? obj.content : "";
      if (content && READ_FILE_OUTPUT_RE.test(content)) continue;

      const isFail = content && CHECK_FAIL_PATTERNS.some((re) => re.test(content));
      if (isFail) {
        const snippet = content
          .replace(/^Created At:.*\n?/gm, "")
          .replace(/^Completed At:.*\n?/gm, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 72);
        toolCandidates.push({
          lineNo,
          stepIdx,
          kind: "verify-fail",
          preview: snippet
        });
        continue;
      }

      // A passing check clears earlier resolved verify-fail entries so dead failures don't pollute post-compaction context
      if (content && CHECK_PASS_PATTERNS.some((re) => re.test(content))) {
        for (let k = toolCandidates.length - 1; k >= 0; k--) {
          if (toolCandidates[k].kind === "verify-fail") {
            toolCandidates.splice(k, 1);
          }
        }
      }

      if (Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) {
        const snippet = content
          .replace(/^Created At:.*\n?/gm, "")
          .replace(/^Completed At:.*\n?/gm, "")
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 68);
        toolCandidates.push({
          lineNo,
          stepIdx,
          kind: "truncated",
          preview: snippet || `truncated: ${obj.truncated_fields.join(",")}`
        });
      }
    } else if (obj.type === "PLANNER_RESPONSE" && typeof obj.content === "string") {
      const firstLine = obj.content
        .trim()
        .split(/\r?\n/)
        .find((l) => l.trim())
        ?.replace(/[#*`>]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 72);
      if (firstLine) {
        lastPlannerEntry = {
          lineNo,
          stepIdx,
          kind: "last-response",
          preview: firstLine
        };
      }
    }
  }

  const limit = Math.max(1, maxEntries);
  const reserveForPlanner = lastPlannerEntry && limit > 1 ? 1 : 0;
  const selected = toolCandidates.slice(-(limit - reserveForPlanner));
  if (lastPlannerEntry) {
    selected.push(lastPlannerEntry);
  }
  selected.sort((a, b) => a.lineNo - b.lineNo);

  return {
    retrievalPath,
    entries: selected.slice(-limit)
  };
}

export function formatRetrievableTranscriptIndex(index) {
  if (!index || !index.retrievalPath || !Array.isArray(index.entries) || index.entries.length === 0) {
    return "";
  }
  const lines = [`RETRIEVABLE_HISTORY (${index.retrievalPath} — page back via read_file on demand):`];
  for (const e of index.entries) {
    lines.push(`- L${e.lineNo} [${e.kind}] ${e.preview}`);
  }
  return lines.join("\n");
}
