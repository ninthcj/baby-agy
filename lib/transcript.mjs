import fs from "node:fs";
import path from "node:path";
import { MESSAGE_SENTINEL_PREFIX } from "./protocol.mjs";
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS as HEALTH_DEFAULT_WINDOW,
  DEFAULT_HARD_FALLBACK_RATIO,
  DEFAULT_SOFT_COMPACT_RATIO as HEALTH_DEFAULT_SOFT_RATIO,
  RESET_COMPACT_RATIO,
  evaluateContextHealth,
  isCompactGuidanceEnabled,
  recordModelCeilingSample
} from "./context-health.mjs";
import { readPreferences } from "./ledger.mjs";

const INITIAL_TAIL_BYTES = 64 * 1024; // 64 KB cap on cold start of huge transcripts
const COLD_START_FULL_LIMIT = 256 * 1024; // Read from 0 if transcript <= 256 KB
const MAX_DELTA_READ_BYTES = 512 * 1024; // Cap single incremental chunk at 512 KB

export const DEFAULT_CONTEXT_WINDOW_TOKENS = HEALTH_DEFAULT_WINDOW;
export const DEFAULT_SOFT_COMPACT_RATIO = HEALTH_DEFAULT_SOFT_RATIO; // 80% decision-band entry
export const DEFAULT_PRE_COMPACT_RATIO = DEFAULT_HARD_FALLBACK_RATIO; // 95% fallback hard limit
const PRE_COMPACT_RESET_RATIO = RESET_COMPACT_RATIO;

const COMPACTION_TYPE_RE = /(?:CONTEXT_SUMMARY|COMPACT|CHECKPOINT)/i;
const COMPACTION_CONTENT_RE =
  /(?:CONTEXT_SUMMARY|<context_summary>|conversation\s+(?:was\s+)?compacted|compaction\s+summary|checkpoint\s+summary)/i;
const USER_INPUT_CONTEXT_SUMMARY_RE = /<\s*CONTEXT_SUMMARY\b/i;
const USER_REQUEST_BLOCK_RE = /<USER_REQUEST>[\s\S]*?<\/USER_REQUEST>/gi;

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

function inspectJsonLine(line, fallbackOffset) {
  const empty = {
    marker: null,
    contextTokens: null,
    cacheRatio: null,
    outputTokens: 0,
    model: null,
    type: null,
    isManualCompact: false,
    isNoise: false,
    isGhostStop: false,
    createdAtMs: null
  };
  if (!line) return empty;

  let obj;
  try {
    obj = JSON.parse(line);
  } catch {
    return empty;
  }
  if (!obj || typeof obj !== "object") return empty;

  // Ignore ONLY our own injected SYSTEM_MESSAGE steps to avoid self-triggering.
  // NEVER skip real CHECKPOINT/COMPACTION steps even if their summary quotes `[baby-agy:`.
  if (
    (obj.type === "SYSTEM_MESSAGE" || obj.role === "system") &&
    typeof obj.content === "string" &&
    obj.content.includes(MESSAGE_SENTINEL_PREFIX)
  ) {
    return empty;
  }

  const contextTokens = extractContextTokensFromObj(obj);
  const cacheTok =
    typeof obj.cache_read_tokens === "number" && obj.cache_read_tokens >= 0 ? obj.cache_read_tokens : 0;
  const cacheRatio = contextTokens !== null && contextTokens > 0 ? cacheTok / contextTokens : null;
  const outputTokens =
    typeof obj.output_tokens === "number" && obj.output_tokens > 0 ? Math.trunc(obj.output_tokens) : 0;
  const model = typeof obj.model === "string" && obj.model.trim() ? obj.model.trim() : null;
  const createdAtMs = parseTimestampMs(obj.created_at ?? obj.timestamp);
  const contentStr = typeof obj.content === "string" ? obj.content : "";

  const isManualCompact =
    obj.type === "USER_INPUT" && /(?:^|\s)\/compact\b/i.test(contentStr);
  const isNoise =
    obj.type === "ERROR_MESSAGE" ||
    (obj.type === "GENERIC" &&
      ((Array.isArray(obj.truncated_fields) && obj.truncated_fields.length > 0) ||
        (contentStr.length > 0 && !READ_FILE_OUTPUT_RE.test(contentStr) && CHECK_FAIL_PATTERNS.some((re) => re.test(contentStr)))));
  const isGhostStop =
    obj.type === "PLANNER_RESPONSE" &&
    (!obj.status || obj.status === "DONE") &&
    contentStr.trim().length === 0 &&
    (outputTokens > 0 || (typeof obj.thinking === "string" && obj.thinking.trim().length > 0));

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
    contentStr &&
    COMPACTION_CONTENT_RE.test(contentStr)
  ) {
    matched = true;
    tag = "system_context_summary";
  } else if (
    obj.type === "USER_INPUT" &&
    contentStr &&
    USER_INPUT_CONTEXT_SUMMARY_RE.test(contentStr.replace(USER_REQUEST_BLOCK_RE, ""))
  ) {
    matched = true;
    tag = "user_input_context_summary";
  }

  const baseInfo = {
    marker: null,
    contextTokens,
    cacheRatio,
    outputTokens,
    model,
    type: obj.type || null,
    isManualCompact,
    isNoise,
    isGhostStop,
    createdAtMs
  };
  if (!matched) return baseInfo;

  const stepId = obj.step_index ?? obj.stepIdx ?? obj.index ?? "na";
  const ts = obj.created_at ?? obj.timestamp ?? fallbackOffset;
  return { ...baseInfo, marker: `line:${stepId}:${tag}:${ts}` };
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

  if (!state.epoch || typeof state.epoch !== "object") {
    state.epoch = {
      model: null,
      baseCtx: 0,
      steps: 0,
      lastCtx: 0,
      lastCacheRatio: null,
      deltaMax1: 0,
      deltaMax2: 0,
      deadDoneTokens: 0,
      deadStaleTokens: 0,
      deadNoiseTokens: 0,
      ghostStops: 0,
      amnesiaRereads: 0,
      sameFailStreak: 0,
      lastFailSig: null,
      fileReadCosts: {}
    };
  }
  const epoch = state.epoch;

  let dirty = false;
  let detectedMarker = null;
  let detectedCompactionOffset = null;
  let detectedCompactionAtMs = null;
  let latestObservedTokens = null;
  let recentManualCompactSteps = 0;
  let pendingNoise = false;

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
          const info = inspectJsonLine(line, `${startOffset}:${i}`);

          if (info.isManualCompact) {
            recentManualCompactSteps = 4;
          } else if (recentManualCompactSteps > 0) {
            recentManualCompactSteps--;
          }
          if (info.isNoise) {
            pendingNoise = true;
          }
          if (info.model && info.model !== epoch.model) {
            epoch.model = info.model;
            dirty = true;
          }
          if (info.isGhostStop) {
            epoch.ghostStops = (epoch.ghostStops || 0) + 1;
            dirty = true;
          }

          if (info.marker) {
            latestLineMarker = info.marker;
            latestLineCompactionOffset = lineByteCursor;
            latestLineCompactionAtMs = info.createdAtMs;
            // Self-calibrate passive CHECKPOINT ceiling when not triggered by manual /compact
            if (recentManualCompactSteps === 0 && info.contextTokens && info.contextTokens > 0) {
              recordModelCeilingSample(
                {
                  model: info.model || epoch.model,
                  tokens: info.contextTokens,
                  isPassiveCheckpoint: true,
                  checkpointOutTokens: info.outputTokens
                },
                env
              );
            }
          } else if (info.contextTokens !== null && info.contextTokens > 0) {
            const prevStepCtx = epoch.lastCtx || 0;
            if (epoch.baseCtx === 0) {
              epoch.baseCtx = info.contextTokens;
            }
            if (prevStepCtx > 0 && info.contextTokens > prevStepCtx) {
              const d = info.contextTokens - prevStepCtx;
              if (d >= epoch.deltaMax1) {
                epoch.deltaMax2 = epoch.deltaMax1;
                epoch.deltaMax1 = d;
              } else if (d > epoch.deltaMax2) {
                epoch.deltaMax2 = d;
              }
              if (pendingNoise) {
                epoch.deadNoiseTokens = (epoch.deadNoiseTokens || 0) + d;
                pendingNoise = false;
              }
            }
            epoch.lastCtx = info.contextTokens;
            epoch.steps = (epoch.steps || 0) + 1;
            if (info.cacheRatio !== null) {
              epoch.lastCacheRatio = info.cacheRatio;
            }
            dirty = true;
            if (info.model || epoch.model) {
              recordModelCeilingSample(
                { model: info.model || epoch.model, tokens: info.contextTokens, isPassiveCheckpoint: false },
                env
              );
            }
          }

          if (info.contextTokens !== null) {
            latestObservedTokens = info.contextTokens;
          }
        }

        if (latestLineMarker) {
          detectedMarker = latestLineMarker;
          detectedCompactionOffset = latestLineCompactionOffset;
          detectedCompactionAtMs = latestLineCompactionAtMs;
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

  if (latestObservedTokens !== null && latestObservedTokens !== state.lastContextTokens) {
    state.lastContextTokens = latestObservedTokens;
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
    if (state.softCompactWarned) {
      state.softCompactWarned = false;
    }
    dirty = true;

    if (!isPairedSameCompact) {
      compactionDetected = true;
      compactionMarker = detectedMarker;
      // Reset epoch telemetry for fresh post-compaction cycle (preserve model ID)
      const preservedModel = epoch.model || null;
      state.epoch = {
        model: preservedModel,
        baseCtx: 0,
        steps: 0,
        lastCtx: 0,
        lastCacheRatio: null,
        deltaMax1: 0,
        deltaMax2: 0,
        deadDoneTokens: 0,
        deadStaleTokens: 0,
        deadNoiseTokens: 0,
        ghostStops: 0,
        amnesiaRereads: 0,
        sameFailStreak: 0,
        lastFailSig: null,
        fileReadCosts: {}
      };
    }
  }

  // Evaluate O(1) self-calibrated context health (80% decision band + heavy-tail hard flush + canaries)
  const effectiveEpoch = state.epoch;
  if (!effectiveEpoch.lastCtx && typeof state.lastContextTokens === "number" && state.lastContextTokens > 0) {
    effectiveEpoch.lastCtx = state.lastContextTokens;
  }
  const health = evaluateContextHealth(effectiveEpoch, env);
  const guidanceEnabled = isCompactGuidanceEnabled(readPreferences(env), env);
  const resetThreshold = Math.round(health.ceilingTokens * PRE_COMPACT_RESET_RATIO);

  let preCompactAlert = null;
  const currentTokens = health.tokens;
  if (!compactionDetected) {
    if ((state.preCompactWarned || state.softCompactWarned) && currentTokens > 0 && currentTokens < resetThreshold) {
      state.preCompactWarned = false;
      state.softCompactWarned = false;
      dirty = true;
    } else if (guidanceEnabled && !state.preCompactWarned && health.atHardLimit) {
      state.preCompactWarned = true;
      dirty = true;
      preCompactAlert = {
        tokens: currentTokens,
        windowTokens: health.ceilingTokens,
        percent: health.percent,
        heavyTailBuffer: health.heavyTailBuffer,
        hasTailModel: health.hasTailModel,
        calibrated: health.calibrated
      };
    }
  }

  const compactionOffset = compactionDetected
    ? (detectedCompactionOffset ?? state.transcriptOffset ?? 0)
    : null;
  const compactionAtMs = compactionDetected ? detectedCompactionAtMs : null;

  return { compactionDetected, compactionMarker, compactionOffset, compactionAtMs, preCompactAlert, health, dirty };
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

/**
 * Pure helper evaluating current context pressure against the 85% soft-stop band
 * and 95% hard-flush threshold (shared by PreInvocation and Stop hooks).
 */
export function getContextPressure(tokens, env = process.env) {
  const windowTokens = parsePositiveNumber(env?.BABY_AGY_CONTEXT_WINDOW_TOKENS, DEFAULT_CONTEXT_WINDOW_TOKENS);
  const softRatio = parsePositiveNumber(env?.BABY_AGY_SOFT_COMPACT_RATIO, DEFAULT_SOFT_COMPACT_RATIO);
  const hardRatio = parsePositiveNumber(env?.BABY_AGY_FLUSH_RATIO, DEFAULT_PRE_COMPACT_RATIO);
  const effectiveSoft = Math.min(softRatio, hardRatio);
  const used = typeof tokens === "number" && Number.isFinite(tokens) && tokens > 0 ? tokens : 0;
  const ratio = windowTokens > 0 ? used / windowTokens : 0;
  return {
    tokens: used,
    windowTokens,
    ratio,
    percent: Math.round(ratio * 100),
    inSoftBand: ratio >= effectiveSoft && ratio < hardRatio,
    atHardLimit: ratio >= hardRatio
  };
}

/**
 * Read-only O(1) tail lookup of the latest observed context token count from transcript.jsonl
 * without advancing state.transcriptOffset (so pending CHECKPOINT lines are never skipped).
 */
export function readLatestTranscriptTokens(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return 0;
  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return 0;
  }
  if (!stat.isFile() || stat.size === 0) return 0;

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
    const tok = extractContextTokensFromObj(obj);
    if (tok !== null && tok > 0) return tok;
  }
  return 0;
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

  const toolCandidates = [];
  let lastPlannerEntry = null;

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

    // Exact 1-based line number (transcript.jsonl and transcript_full.jsonl are 1:1 per step)
    const lineNo = baseLineOffset + i + 1;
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
