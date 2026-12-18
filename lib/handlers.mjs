import fs from "node:fs";
import path from "node:path";
import {
  MAX_TODO_BYTES,
  TODO_SOFT_TARGET_BYTES,
  allowStop,
  allowTool,
  continueStop,
  defaultResponseForEvent,
  denyTool,
  emptyResponse,
  extractCommandLineArg,
  extractFilePathArg,
  injectSystemMessage,
  isBypassEnabled,
  resolveToolPath,
  resolveWorkspace,
  toRepoRelativePath
} from "./protocol.mjs";
import { loadConversationState, saveConversationState } from "./state.mjs";
import { formatCompactNextText, isDomainEntryActive, parseTodoMd } from "./parser.mjs";
import {
  commandHitsBashInterceptor,
  commandHitsDenyPaths,
  commandHitsGitGuard,
  commandOverwritesTodo,
  commandWritesBusinessFile,
  detectHardcodedSecrets,
  isDocOnlyPath,
  isSensitiveSecretFilePath,
  matchDenyPath,
  matchDomainRouterEntry,
  simulateTodoEdit,
  userExplicitlyRequestedDomain,
  validateTodoMutation
} from "./guard.mjs";
import {
  backfillUserSpineFromTail,
  buildRetrievableTranscriptIndex,
  detectEmptyPlannerReply,
  detectRecentTranscriptCheckFailure,
  formatRetrievableTranscriptIndex,
  formatUserIntentSpine,
  getTranscriptFileSize,
  scanTranscriptForCompaction
} from "./transcript.mjs";
import { isRepoIgnored, recordActiveWorkspace } from "./workspace-bridge.mjs";
import { detectSurface, formatCliUserCard } from "./surface.mjs";
import {
  extractAgyFastReadPaths,
  extractAgyFastReadRanges,
  extractAgyFastRunChecks,
  inspectAgyFastApplyEdits,
  simulateAgyFastFileEdit,
  unwrapAgyFastTool
} from "./agy-fast-compat.mjs";
import {
  captureGitWorktreeFingerprint,
  diffGitWorktreeChanges,
  snapshotChecklist,
  syncTodoFromDisk
} from "./fs-sync.mjs";
import { appendLedgerEntry, buildOptInAgentContext } from "./ledger.mjs";
import { createCheckpoint } from "./checkpoint.mjs";
import { checkFileSyntaxFast } from "./syntax-check.mjs";
import { findBrokenDocPaths, resolveAffectedDocsForFiles } from "./doc-sync.mjs";
import {
  checkUnverifiedTodoTick,
  clearResolvedDeadEnds,
  detectTestRatchetViolation,
  formatDeadEndsForCompaction,
  inspectCommandOutcome,
  isVerificationCommand,
  recordDeadEnd,
  recordFailureForDoomLoop,
  recordFileHashForOscillation
} from "./ratchet.mjs";
import {
  clearWipCheckpoint,
  isWipCheckpointTarget,
  readGitDiffStat,
  readWipCheckpoint,
  resolveWipCheckpointPath
} from "./wip-checkpoint.mjs";

function checkReadPathFirewall(relPath, parsed, payload, env) {
  if (!relPath) return null;

  const deniedPrefix = matchDenyPath(relPath, parsed.denyPaths);
  if (deniedPrefix) {
    return denyTool(`[baby-agy:deny-path] ${relPath} matches DENY_PATHS (${deniedPrefix}); read blocked.`);
  }

  if (isSensitiveSecretFilePath(relPath)) {
    const stateCtx = loadConversationState(payload, env);
    if (!stateCtx.state.warnedSecretFiles[relPath]) {
      stateCtx.state.warnedSecretFiles[relPath] = Date.now();
      saveConversationState(stateCtx);
      return denyTool(
        `[baby-agy:secret-file] ${relPath} may contain plaintext credentials; avoid pulling secrets into LLM context (retry once if explicitly needed).`
      );
    }
  }

  const entry = matchDomainRouterEntry(relPath, parsed.domainRouter);
  if (entry && !isDomainEntryActive(entry, parsed.activeDomains)) {
    if (userExplicitlyRequestedDomain(payload.lastUserInput, entry)) {
      return null;
    }
    const stateCtx = loadConversationState(payload, env);
    if (stateCtx.state.warnedInactiveDomains[entry.path]) {
      return null;
    }
    stateCtx.state.warnedInactiveDomains[entry.path] = Date.now();
    saveConversationState(stateCtx);
    const activeList = parsed.activeDomains.length > 0 ? parsed.activeDomains.join(",") : "none";
    return denyTool(
      `[baby-agy:domain-gate] ${entry.path} is inactive (ACTIVE_DOMAINS: ${activeList}). Add to ACTIVE_DOMAINS or retry once to read.`
    );
  }

  return null;
}

const GENERIC_MODULE_STEMS = new Set([
  "index",
  "main",
  "init",
  "__init__",
  "mod",
  "app",
  "cli",
  "utils",
  "util",
  "helper",
  "helpers",
  "common",
  "types",
  "constants",
  "config"
]);

function isTestFilePath(relPath) {
  const norm = String(relPath || "").replace(/\\/g, "/").toLowerCase();
  if (!norm) return false;
  if (/^(?:tests?|__tests__)\//.test(norm) || /\/(?:tests?|__tests__)\//.test(norm)) {
    return true;
  }
  const base = path.basename(norm);
  return /(?:^test_|\.(?:test|spec)\.|_test\.)/.test(base);
}

function isFileMentionedInOverwriteZone(relPath, parsed) {
  if (!relPath || !parsed) return false;
  const text = (parsed.overwriteLines || []).join("\n").toLowerCase();
  if (!text) return false;
  const norm = String(relPath).replace(/\\/g, "/").toLowerCase();
  if (text.includes(norm)) return true;
  const base = path.basename(norm);
  if (base && text.includes(base)) return true;
  const stem = base.replace(/\.[^.]+$/, "");
  if (stem.length >= 3 && !GENERIC_MODULE_STEMS.has(stem) && text.includes(stem)) {
    return true;
  }
  return false;
}

const MAX_SEEN_FILES = 200;
const MAX_SEEN_RANGES_PER_FILE = 32;
const MAX_SESSION_FILES = 25;
// AGY `read_file` tool contract limits (800 lines or 46080 bytes per call)
const AGY_READ_FILE_MAX_LINES = 800;
const AGY_READ_FILE_MAX_BYTES = 46080;
// Cognitive science baseline (Cowan's working-memory capacity: 4 distinct chunks/files)
const COWAN_WORKING_MEMORY_CHUNKS = 4;

function normalizeRange(range, fallbackOffset = 0, fallbackMs = 0) {
  if (!Array.isArray(range) || !Number.isFinite(Number(range[0]))) {
    return [1, null, fallbackOffset, fallbackMs];
  }
  const start = Math.max(1, Math.trunc(Number(range[0])));
  const end =
    range[1] === null || range[1] === undefined
      ? null
      : Math.max(start, Math.trunc(Number(range[1])));
  const atOffset =
    typeof range[2] === "number" && Number.isFinite(range[2]) && range[2] >= 0
      ? Math.trunc(range[2])
      : fallbackOffset;
  const atMs =
    typeof range[3] === "number" && Number.isFinite(range[3]) && range[3] >= 0
      ? Math.trunc(range[3])
      : fallbackMs;
  return [start, end, atOffset, atMs];
}

function mergeGeometricRanges(ranges = []) {
  if (!Array.isArray(ranges) || ranges.length === 0) return [];
  const sorted = ranges
    .map((r) => normalizeRange(r))
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of sorted) {
    if (merged.length === 0) {
      merged.push([s, e]);
      continue;
    }
    const last = merged[merged.length - 1];
    if (last[1] === null) continue;
    if (s <= last[1] + 1) {
      last[1] = e === null ? null : Math.max(last[1], e);
    } else {
      merged.push([s, e]);
    }
  }
  return merged;
}

/**
 * Append a new seen range while preserving per-range transcript birth offsets
 * so POST_COMPACTION never falsely wipes fresh reads performed right after CHECKPOINT.
 * Ranges with identical atOffset merge cleanly; older ranges fully covered by the
 * fresh read are replaced so the fresher offset wins.
 */
function addSeenRangeEntry(existing = [], incoming = [1, null], { atOffset = 0, atMs = 0 } = {}) {
  const fresh = normalizeRange(incoming, atOffset, atMs);
  const kept = [];
  for (const raw of existing) {
    const cur = normalizeRange(raw);
    // Drop older/same-offset entry completely covered by the incoming range
    const coveredByFresh = fresh[0] <= cur[0] && (fresh[1] === null || (cur[1] !== null && fresh[1] >= cur[1]));
    if (coveredByFresh && fresh[2] >= cur[2]) {
      continue;
    }
    kept.push(cur);
  }
  kept.push(fresh);
  kept.sort((a, b) => a[0] - b[0] || a[2] - b[2]);

  const compact = [];
  for (const item of kept) {
    const last = compact[compact.length - 1];
    if (last && last[2] === item[2]) {
      if (last[1] === null) continue;
      if (item[0] <= last[1] + 1) {
        last[1] = item[1] === null ? null : Math.max(last[1], item[1]);
        last[3] = Math.max(last[3], item[3]);
        continue;
      }
    }
    compact.push(item);
  }
  return compact.slice(-MAX_SEEN_RANGES_PER_FILE);
}

/**
 * On compaction, prune ONLY ranges read at or before the CHECKPOINT byte offset
 * (preserving fresh reads executed right after CHECKPOINT before the next PreInvocation).
 */
function pruneSeenFilesBeforeCompaction(state, compactionOffset, compactionAtMs) {
  if (!state.seenFiles || typeof state.seenFiles !== "object") return false;
  const keys = Object.keys(state.seenFiles);
  if (keys.length === 0) return false;

  let changed = false;
  const nextMap = {};
  for (const relPath of keys) {
    const ranges = Array.isArray(state.seenFiles[relPath]) ? state.seenFiles[relPath] : [];
    const surviving = [];
    for (const raw of ranges) {
      const [s, e, atOffset, atMs] = normalizeRange(raw);
      const isFreshAfterCompaction =
        (typeof compactionOffset === "number" && compactionOffset > 0 && atOffset > compactionOffset) ||
        (typeof compactionOffset === "number" &&
          compactionOffset > 0 &&
          atOffset === compactionOffset &&
          typeof compactionAtMs === "number" &&
          compactionAtMs > 0 &&
          atMs > compactionAtMs);
      if (isFreshAfterCompaction) {
        surviving.push([s, e, atOffset, atMs]);
      } else {
        changed = true;
      }
    }
    if (surviving.length > 0) {
      nextMap[relPath] = surviving;
    }
  }
  if (changed) {
    state.seenFiles = nextMap;
  }
  return changed;
}

function isRangeCovered(ranges, targetStart, targetEnd) {
  const merged = mergeGeometricRanges(ranges);
  for (const [s, e] of merged) {
    if (s <= targetStart && (e === null || e >= targetEnd)) {
      return true;
    }
  }
  return false;
}

function formatSeenRanges(ranges) {
  const merged = mergeGeometricRanges(ranges);
  if (merged.length === 0) return "none";
  return merged
    .map(([s, e]) => (e === null ? (s === 1 ? "whole file" : `L${s}-EOF`) : `L${s}-${e}`))
    .join(", ");
}

function locateTargetLineRange(fileContent, targetText, { startLine = null, endLine = null } = {}) {
  if (typeof fileContent !== "string" || typeof targetText !== "string" || !targetText) return null;
  const normFile = fileContent.replace(/\r\n/g, "\n");
  const normTarget = targetText.replace(/\r\n/g, "\n");

  let searchStart = 0;
  let searchEnd = normFile.length;
  if (Number.isInteger(startLine) && startLine >= 1) {
    const lines = normFile.split("\n");
    const sLine = Math.min(startLine, lines.length);
    const eLine = Number.isInteger(endLine) && endLine >= sLine ? Math.min(endLine, lines.length) : lines.length;
    let off = 0;
    for (let i = 0; i < sLine - 1; i++) off += lines[i].length + 1;
    searchStart = off;
    let endOff = off;
    for (let i = sLine - 1; i < eLine; i++) endOff += lines[i].length + (i < lines.length - 1 ? 1 : 0);
    searchEnd = endOff;
  }

  let matchIdx = normFile.slice(searchStart, searchEnd).indexOf(normTarget);
  if (matchIdx >= 0) {
    matchIdx += searchStart;
  } else {
    matchIdx = normFile.indexOf(normTarget);
    if (matchIdx < 0) return null;
  }

  let lineStart = 1;
  for (let i = 0; i < matchIdx; i++) {
    if (normFile.charCodeAt(i) === 10) lineStart++;
  }
  let targetNewlines = 0;
  for (let i = 0; i < normTarget.length; i++) {
    if (normTarget.charCodeAt(i) === 10) targetNewlines++;
  }
  return [lineStart, lineStart + targetNewlines];
}

function markSeenFileRange(state, relPath, range = [1, null], { atOffset = 0, atMs = Date.now() } = {}) {
  if (!relPath || isDocOnlyPath(relPath)) return false;
  if (!state.seenFiles || typeof state.seenFiles !== "object") {
    state.seenFiles = {};
  }
  const prev = Array.isArray(state.seenFiles[relPath]) ? state.seenFiles[relPath] : [];
  const next = addSeenRangeEntry(prev, range, { atOffset, atMs });
  const changed = JSON.stringify(prev) !== JSON.stringify(next);
  state.seenFiles[relPath] = next;
  const keys = Object.keys(state.seenFiles);
  if (keys.length > MAX_SEEN_FILES) {
    for (const k of keys.slice(0, keys.length - MAX_SEEN_FILES)) {
      if (k !== relPath) delete state.seenFiles[k];
    }
  }
  return changed;
}

function extractReadFileRange(args = {}, absTarget = null) {
  const rawStart = args.StartLine ?? args.startLine;
  const rawEnd = args.EndLine ?? args.endLine;
  const hasStart = Number.isFinite(Number(rawStart)) && Number(rawStart) >= 1;
  const hasEnd = Number.isFinite(Number(rawEnd)) && Number(rawEnd) >= 1;
  const start = hasStart ? Math.trunc(Number(rawStart)) : 1;

  if (hasEnd) {
    const end = Math.max(start, Math.min(Math.trunc(Number(rawEnd)), start + AGY_READ_FILE_MAX_LINES - 1));
    return [start, end];
  }

  // When EndLine is omitted, check actual file size/line count against AGY read_file protocol limits:
  // if the entire remainder fits within 800 lines & 46080 bytes, mark [start, null] (through EOF).
  if (absTarget) {
    try {
      const stat = fs.statSync(absTarget);
      if (stat.isFile() && stat.size <= AGY_READ_FILE_MAX_BYTES) {
        const content = fs.readFileSync(absTarget, "utf8");
        const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
        if (totalLines - start + 1 <= AGY_READ_FILE_MAX_LINES) {
          return [start, null];
        }
      }
    } catch {
      // Fallback to protocol line cap
    }
  }

  return [start, start + AGY_READ_FILE_MAX_LINES - 1];
}

function countTextNewlines(text) {
  const norm = String(text || "").replace(/\r\n/g, "\n");
  let n = 0;
  for (let i = 0; i < norm.length; i++) {
    if (norm.charCodeAt(i) === 10) n++;
  }
  return n;
}

function extractEditDeltas(toolName, args = {}) {
  if (toolName !== "edit_file") return [];
  const rawEdits = Array.isArray(args.Edits)
    ? args.Edits
    : Array.isArray(args.edits)
      ? args.edits
      : typeof args.Target === "string" || typeof args.target === "string"
        ? [{ Target: args.Target ?? args.target, Replacement: args.Replacement ?? args.replacement ?? "" }]
        : [];
  return rawEdits
    .map((e) => ({
      target: e?.Target ?? e?.target ?? "",
      replacement: e?.Replacement ?? e?.replacement ?? ""
    }))
    .filter((e) => typeof e.target === "string" && e.target.length > 0);
}

/**
 * Shift/expand recorded seen line ranges by the exact line-count delta introduced
 * by a successful partial edit, preventing false `[baby-agy:unseen-lines]` blocks
 * when inserting lines pushes previously-read code further down the file.
 */
function shiftSeenRangesAfterEdit(state, relPath, edits, absTarget = null) {
  if (!relPath || !Array.isArray(edits) || edits.length === 0) return false;
  const ranges = state.seenFiles?.[relPath];
  if (!Array.isArray(ranges) || ranges.length === 0) return false;
  // Whole-file [1, null] already covers EOF regardless of insertions
  if (ranges.length === 1 && ranges[0][0] === 1 && ranges[0][1] === null) return false;

  let diskContent = null;
  if (absTarget) {
    try {
      diskContent = fs.readFileSync(absTarget, "utf8");
    } catch {
      diskContent = null;
    }
  }

  let updated = ranges.map((r) => normalizeRange(r));
  let changed = false;

  for (const ed of edits) {
    const delta = countTextNewlines(ed.replacement) - countTextNewlines(ed.target);
    if (delta === 0) continue;

    // Locate where the replacement sits on disk now to identify which seen range was edited
    let editStartLine = null;
    if (diskContent && typeof ed.replacement === "string" && ed.replacement.length > 0) {
      const loc = locateTargetLineRange(diskContent, ed.replacement, {
        startLine: ed.startLine ?? null,
        endLine: ed.endLine ?? null
      });
      if (loc) editStartLine = loc[0];
    }

    let matchedIdx = -1;
    if (editStartLine !== null) {
      matchedIdx = updated.findIndex(([s, e]) => s <= editStartLine && (e === null || editStartLine <= e + Math.max(0, delta)));
    }
    if (matchedIdx < 0) {
      // Fallback: adjust the first finite range (cannot shift unknown earlier ranges blindly)
      matchedIdx = updated.findIndex(([, e]) => e !== null);
    }
    if (matchedIdx < 0) continue;

    for (let i = matchedIdx; i < updated.length; i++) {
      const [s, e, atOffset, atMs] = updated[i];
      if (i === matchedIdx) {
        if (e !== null) {
          updated[i] = [s, Math.max(s, e + delta), atOffset, atMs];
        }
      } else {
        const nextS = Math.max(1, s + delta);
        const nextE = e === null ? null : Math.max(nextS, e + delta);
        updated[i] = [nextS, nextE, atOffset, atMs];
      }
    }
    changed = true;
  }

  if (changed) {
    state.seenFiles[relPath] = updated;
  }
  return changed;
}

function recordFileEditedSinceTodo(state, relPath) {
  if (!relPath || isDocOnlyPath(relPath)) return false;
  if (!Array.isArray(state.filesEditedSinceTodo)) {
    state.filesEditedSinceTodo = [];
  }
  if (state.filesEditedSinceTodo.includes(relPath)) return false;
  state.filesEditedSinceTodo.push(relPath);
  return true;
}

function extractEditTargets(toolName, args = {}) {
  if (toolName !== "edit_file") return [];
  const rawEdits = Array.isArray(args.Edits)
    ? args.Edits
    : Array.isArray(args.edits)
      ? args.edits
      : typeof args.Target === "string" || typeof args.target === "string"
        ? [{ Target: args.Target ?? args.target }]
        : [];
  return rawEdits
    .map((e) => ({ target: e?.Target ?? e?.target }))
    .filter((e) => typeof e.target === "string" && e.target.length > 0);
}

function extractWritePayloadsForSecretScan(toolName, args = {}) {
  if (toolName === "write_file") {
    const content = typeof args.Content === "string" ? args.Content : typeof args.content === "string" ? args.content : "";
    return content ? [content] : [];
  }
  if (toolName === "edit_file") {
    const rawEdits = Array.isArray(args.Edits)
      ? args.Edits
      : Array.isArray(args.edits)
        ? args.edits
        : typeof args.Replacement === "string" || typeof args.replacement === "string"
          ? [{ Replacement: args.Replacement ?? args.replacement }]
          : [];
    return rawEdits
      .map((e) => e?.Replacement ?? e?.replacement ?? "")
      .filter((s) => typeof s === "string" && s.length > 0);
  }
  return [];
}

function extractAgyFastSecretPayloads(edit) {
  if (!edit || typeof edit !== "object") return [];
  if (typeof edit.create === "string" && edit.create.length > 0) return [edit.create];
  if (Array.isArray(edit.hunks)) {
    return edit.hunks
      .map((h) => h?.replacement ?? "")
      .filter((s) => typeof s === "string" && s.length > 0);
  }
  return [];
}

function recordSessionFileAccess(state, relPath, mode) {
  if (!relPath || relPath === "todo.md") return false;
  if (!state.sessionFiles || typeof state.sessionFiles !== "object") {
    state.sessionFiles = {};
  }
  const prev = state.sessionFiles[relPath];
  const next =
    prev === "RW" || (prev === "R" && mode === "W") || (prev === "W" && mode === "R")
      ? "RW"
      : mode;
  if (prev === next) return false;
  state.sessionFiles[relPath] = next;

  const entries = Object.entries(state.sessionFiles);
  if (entries.length > MAX_SESSION_FILES) {
    // Evict oldest read-only entries first, keeping RW/W hot
    const dropKey = entries.find(([, m]) => m === "R")?.[0] || entries[0]?.[0];
    if (dropKey && dropKey !== relPath) {
      delete state.sessionFiles[dropKey];
    }
  }
  return true;
}

export function formatSessionFilesFold(sessionFiles, { hasGitDiffStat = false } = {}) {
  if (hasGitDiffStat || !sessionFiles || typeof sessionFiles !== "object") return "";
  const rw = [];
  const w = [];
  for (const [p, mode] of Object.entries(sessionFiles)) {
    if (mode === "RW") rw.push(p);
    else if (mode === "W") w.push(p);
  }
  const segs = [];
  if (rw.length > 0) segs.push(`(RW) ${rw.slice(0, 6).join(",")}`);
  if (w.length > 0) segs.push(`(W) ${w.slice(0, 6).join(",")}`);
  return segs.length > 0 ? `FILES: ${segs.join(" | ")}` : "";
}

/**
 * Anti-bypass gate before any business code write when todo.md already exists:
 * 1. todo-fix-pending: if a prior todo.md write was denied (size-lock/immutable-lock), must fix todo.md first.
 * 2. no-active-task: if OVERWRITE ZONE has 0 unchecked [ ]/[~] items, must add atomic [ ] checklist before coding.
 * 3. post-compaction-sync: right after compaction, must update todo.md before editing code.
 * 4. unread-file (enforceSeenLines): editing an existing business file before reading it (reset on compaction) is denied.
 * 5. new-module-unplanned (1-shot): creating a brand-new non-test business file not mentioned in OVERWRITE ZONE
 *    without updating todo.md this turn blocks once to enforce plan-before-code.
 */
function checkBusinessWritePreconditions(
  relPath,
  parsed,
  payload,
  env,
  {
    todoUpdatedInBatch = false,
    simulatedTodoParsed = null,
    isNewFile = false,
    existsOnDisk = false,
    absTarget = null,
    editTargets = []
  } = {}
) {
  if (!relPath || isDocOnlyPath(relPath)) return null;

  const stateCtx = loadConversationState(payload, env);
  const state = stateCtx.state;

  if (!todoUpdatedInBatch && state.todoFixPending) {
    return denyTool(
      `[baby-agy:todo-fix-pending] Prior todo.md write was rejected; fix todo.md before editing ${relPath} (${state.todoFixPending})`
    );
  }

  const effectiveParsed = simulatedTodoParsed || parsed;
  if (effectiveParsed.hasOverwriteZone && effectiveParsed.pendingItems.length === 0) {
    return denyTool(
      `[baby-agy:no-active-task] No pending [ ] items in todo.md; add atomic [ ] checklist in OVERWRITE ZONE before editing ${relPath} (if prior stage is done, tick Ledger and replace OVERWRITE ZONE).`
    );
  }

  const nextTaskText = effectiveParsed.nextItem?.text || effectiveParsed.pendingItems?.[0]?.text || null;

  if (!todoUpdatedInBatch && state.postCompactionNeedsSync) {
    const nextHint = nextTaskText ? `NEXT: ${nextTaskText}` : "verify current stage";
    return denyTool(
      `[baby-agy:post-compaction-sync] Post-compaction lock: reconcile and update todo.md (${nextHint}) before editing ${relPath}.`
    );
  }

  // 1-shot pre-compaction flush fuse: ensures >=90% warning isn't ignored before editing more business code
  if (!todoUpdatedInBatch && state.preCompactNeedsFlush) {
    state.preCompactNeedsFlush = false;
    saveConversationState(stateCtx);
    const wipPath = resolveWipCheckpointPath(payload, env);
    const stepHint = nextTaskText ? ` (${nextTaskText.slice(0, 72)})` : "";
    return denyTool(
      `[baby-agy:pre-compact-flush] Context >=90% — before editing ${relPath}, write 3-5 lines of live WIP${stepHint} (user constraints, finding, blocker, next micro-step) to ${wipPath} via write_file (or retry once).`
    );
  }

  if (existsOnDisk) {
    const seenRanges = Array.isArray(state.seenFiles?.[relPath]) ? state.seenFiles[relPath] : [];
    if (seenRanges.length === 0) {
      return denyTool(
        `[baby-agy:unread-file] Read existing file (${relPath}) with read_file before editing; never edit blindly from memory or summaries.`
      );
    }

    if (absTarget && Array.isArray(editTargets) && editTargets.length > 0) {
      let diskContent = null;
      try {
        diskContent = fs.readFileSync(absTarget, "utf8");
      } catch {
        diskContent = null;
      }
      if (diskContent !== null) {
        for (const item of editTargets) {
          const range = locateTargetLineRange(diskContent, item.target, {
            startLine: item.startLine ?? null,
            endLine: item.endLine ?? null
          });
          if (range && !isRangeCovered(seenRanges, range[0], range[1])) {
            return denyTool(
              `[baby-agy:unseen-lines] Target in ${relPath} is at L${range[0]}-${range[1]}, but you only read ${formatSeenRanges(seenRanges)}. Read those lines with read_file before editing.`
            );
          }
        }
      }
    }
  }

  if (
    isNewFile &&
    !isTestFilePath(relPath) &&
    !todoUpdatedInBatch &&
    !state.turn.updatedTodo &&
    effectiveParsed.hasOverwriteZone &&
    !isFileMentionedInOverwriteZone(relPath, effectiveParsed) &&
    !state.turn.warnedUnplannedFiles.includes(relPath)
  ) {
    state.turn.warnedUnplannedFiles.push(relPath);
    saveConversationState(stateCtx);
    const nextHint = nextTaskText ? `NEXT: ${nextTaskText}` : "register task first";
    return denyTool(
      `[baby-agy:new-module-unplanned] New file ${relPath} is not listed in OVERWRITE ZONE (${nextHint}). Register an atomic [ ] item in todo.md first (or retry to confirm it belongs to the current item).`
    );
  }

  return null;
}

function readTodoSafe(todoPath) {
  try {
    return fs.readFileSync(todoPath, "utf8");
  } catch {
    return null;
  }
}

const MODEL_STRIP_COMMENT_RE =
  /^\s*<!--(?:\s*[=\-*_~#\s]{4,}\s*|.*(?:IMMUTABLE[\s_-]*ZONE|不可覆盖区|OVERWRITE[\s_-]*ZONE|当前阶段进度区|ACTIVE[\s_-]*STAGE).*)-->\s*$/i;
const HEADER_DUP_DIRECTIVE_RE =
  /^\s*(?:[-*>]?\s*)?(?:\*\*|__)?(?:DENY_PATHS|VERIFY_CMD|ACTIVE_DOMAINS|ACTIVE_PLAN)(?:\*\*|__)?\s*[:：]/i;
const STAGE_RULES_HEADING_STRIP_RE =
  /^\s*#{2,6}\s+.*(?:stage[\s_-]*(?:rules|gates|guardrails|notes|caveats)|阶段(?:注意事项|红线|约束|守则|验收|铁律)|本阶段(?:注意|红线|约束))/i;
const STAGE_RULES_DIRECTIVE_STRIP_RE =
  /^\s*(?:[-*>]?\s*)?(?:\*\*|__)?(?:STAGE_RULES|STAGE_GATES|STAGE_GUARDRAILS|STAGE_NOTES|阶段注意事项|阶段红线|阶段约束)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?(.*)$/i;

function extractShortItemLabel(text) {
  const s = String(text || "").trim();
  const idMatch = /^(?:\*\*|__)?`?([A-Za-z]+\d+(?:[._-][A-Za-z0-9]+)*)`?(?:\*\*|__)?(?=$|[\s:：—\-—(（])/.exec(s);
  if (idMatch) return idMatch[1];
  return s.replace(/[*_`]/g, "").slice(0, 24);
}

/**
 * Build a low-noise model-facing projection of todo.md (never mutates disk):
 * - Strips decorative banners & parser-only HTML zone markers
 * - Folds inactive DOMAIN ROUTER rows into a 1-line name index (prevents pink-elephant distraction)
 * - Folds completed Ledger [x] stages into 1 summary line while keeping pending [ ] stages verbatim
 * - Folds older completed [x] items (>2) into 1 ID line while keeping latest [x] + all [ ]/[~]/[-] verbatim
 * - Optionally strips directives/STAGE_RULES already elevated into buildPreDigestedHeader (zero double-echo)
 */
export function compactTodoForModel(content, parsed = null, { stripHeaderDuplicates = false } = {}) {
  const raw = String(content || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (!raw.trim()) return "";

  const p = parsed || parseTodoMd(raw);
  const lines = raw.split("\n");
  const dropLines = new Set();
  const replaceLines = new Map();

  // 1. Fold DOMAIN ROUTER tables: drop separator rows, fold inactive rows when ACTIVE_DOMAINS is set
  const hasActiveFilter = Array.isArray(p.activeDomains) && p.activeDomains.length > 0;
  let routerEntryCursor = 0;
  for (const bound of p.routerTableBounds || []) {
    const absHeader = p.immutableStart + bound.headerRowIdx;
    const absSep = p.immutableStart + bound.sepRowIdx;
    const absFirst = p.immutableStart + bound.firstDataRowIdx;
    const absEnd = p.immutableStart + bound.endRowIdx;
    dropLines.add(absSep);

    if (!hasActiveFilter) {
      routerEntryCursor += Math.max(0, absEnd - absFirst);
      continue;
    }

    const inactiveNames = [];
    let activeCount = 0;
    for (let absIdx = absFirst; absIdx < absEnd; absIdx++) {
      const entry = p.domainRouter[routerEntryCursor++];
      if (!entry) continue;
      if (isDomainEntryActive(entry, p.activeDomains)) {
        activeCount++;
      } else {
        dropLines.add(absIdx);
        inactiveNames.push(entry.domain);
      }
    }
    if (activeCount === 0) {
      dropLines.add(absHeader);
    }
    if (inactiveNames.length > 0 && absEnd > absFirst) {
      const anchorIdx = absEnd - 1;
      const summary = `OTHER_DOMAINS (inactive): ${inactiveNames.join(", ")}`;
      if (dropLines.has(anchorIdx)) {
        dropLines.delete(anchorIdx);
        replaceLines.set(anchorIdx, summary);
      } else {
        replaceLines.set(anchorIdx, `${lines[anchorIdx]}\n${summary}`);
      }
    }
  }

  // 2. Fold completed Ledger [x] stages into 1 compact line (keep all pending [ ] stages intact)
  const doneLedger = (p.ledgerItems || []).filter((item) => item.checked);
  if (doneLedger.length > 0) {
    const labels = doneLedger.map((item) => extractShortItemLabel(item.text));
    replaceLines.set(doneLedger[0].lineIndex, `- [x] Done stages (${doneLedger.length}): ${labels.join(", ")}`);
    for (let i = 1; i < doneLedger.length; i++) {
      dropLines.add(doneLedger[i].lineIndex);
    }
  }

  // 3. Fold older completed [x] items inside OVERWRITE ZONE when >2 done (keep latest 1 [x] + all [ ]/[~]/[-])
  const doneChecklist = (p.completedItems || []);
  if (doneChecklist.length > 2) {
    const older = doneChecklist.slice(0, -1);
    const labels = older.map((item) => extractShortItemLabel(item.text));
    replaceLines.set(older[0].lineIndex, `- [x] Earlier done (${older.length}): ${labels.join(", ")}`);
    for (let i = 1; i < older.length; i++) {
      dropLines.add(older[i].lineIndex);
    }
  }

  // 4. Optionally strip STAGE_RULES block inside OVERWRITE ZONE when already elevated to buildPreDigestedHeader
  if (stripHeaderDuplicates && p.hasOverwriteZone && p.stageRules?.length > 0) {
    let inStageRulesHeading = false;
    let headingLevel = 0;
    let inStageRulesBullets = false;
    let parentIndent = -1;
    for (let rel = 0; rel < p.overwriteLines.length; rel++) {
      const absIdx = p.overwriteStart + rel;
      const line = lines[absIdx];
      const trimmed = line.trim();
      const indent = line.length - line.trimStart().length;

      if (STAGE_RULES_HEADING_STRIP_RE.test(line)) {
        const hm = /^\s*(#{1,6})\s+/.exec(line);
        inStageRulesHeading = true;
        headingLevel = hm ? hm[1].length : 3;
        inStageRulesBullets = false;
        dropLines.add(absIdx);
        continue;
      }
      const dm = STAGE_RULES_DIRECTIVE_STRIP_RE.exec(line);
      if (dm) {
        inStageRulesHeading = false;
        dropLines.add(absIdx);
        if (!dm[1].trim()) {
          inStageRulesBullets = true;
          parentIndent = indent;
        } else {
          inStageRulesBullets = false;
        }
        continue;
      }
      if (inStageRulesHeading) {
        if (!trimmed) {
          dropLines.add(absIdx);
          continue;
        }
        const hm = /^\s*(#{1,6})\s+/.exec(line);
        if (/^\s*[-*]\s+\[[ xX~-]\]\s+/.test(line) || HEADER_DUP_DIRECTIVE_RE.test(line) || (hm && hm[1].length <= headingLevel)) {
          inStageRulesHeading = false;
        } else if (/^(?:[-*•]\s+|\d+[.)、]\s+)/.test(trimmed)) {
          dropLines.add(absIdx);
          continue;
        }
      }
      if (inStageRulesBullets) {
        if (!trimmed) {
          dropLines.add(absIdx);
          continue;
        }
        if (indent <= parentIndent || /^\s*[-*]\s+\[[ xX~-]\]\s+/.test(line) || /^\s*#{1,6}\s+/.test(line) || HEADER_DUP_DIRECTIVE_RE.test(line)) {
          inStageRulesBullets = false;
        } else if (/^(?:[-*•]\s+|\d+[.)、]\s+)/.test(trimmed)) {
          dropLines.add(absIdx);
          continue;
        }
      }
    }
  }

  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (dropLines.has(i)) continue;
    const line = replaceLines.has(i) ? replaceLines.get(i) : lines[i];
    if (MODEL_STRIP_COMMENT_RE.test(line)) continue;
    if (stripHeaderDuplicates && HEADER_DUP_DIRECTIVE_RE.test(line)) continue;
    out.push(line);
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function resolveActiveDomainDocPaths(parsed) {
  if (!parsed || !Array.isArray(parsed.domainRouter) || !Array.isArray(parsed.activeDomains)) {
    return [];
  }
  return parsed.domainRouter
    .filter((entry) => isDomainEntryActive(entry, parsed.activeDomains))
    .map((entry) => entry.path);
}

function resolveReadDocPaths(parsed) {
  if (!parsed) return [];
  const docs = [];
  if (parsed.activePlan) {
    docs.push(parsed.activePlan);
  }
  for (const d of resolveActiveDomainDocPaths(parsed)) {
    if (!docs.includes(d)) docs.push(d);
  }
  return docs;
}

/**
 * Pre-digest the mechanical state (NEXT / READ / VERIFY / DENY) in code
 * so the model spends zero attention hunting through markdown.
 */
function buildPreDigestedHeader(
  parsed,
  {
    sessionFiles = null,
    userSpine = null,
    retrievableIndex = null,
    wipCheckpoint = null,
    gitDiffStat = "",
    deadEnds = null
  } = {}
) {
  if (!parsed) return "";
  const lines = [];
  const nextItem = parsed.nextItem || parsed.pendingItems?.[0] || null;
  if (parsed.stageAllDone) {
    const archiveCue = parsed.activePlan ? `, archive ${parsed.activePlan} to docs/plans/archive/` : "";
    lines.push(`NEXT: Stage complete -> tick Ledger [x]${archiveCue} and replace OVERWRITE ZONE`);
  } else if (nextItem) {
    const compactNext = formatCompactNextText(nextItem.text);
    lines.push(nextItem.inProgress ? `NEXT [~]: ${compactNext}` : `NEXT: ${compactNext}`);
  }
  const leafWipCount = Array.isArray(parsed.leafInProgressItems) ? parsed.leafInProgressItems.length : 0;
  if (leafWipCount > 1) {
    lines.push(
      `WIP_FOCUS: ${leafWipCount} concurrent [~] items; close [x] or drop [-] stale ones to keep focus sharp.`
    );
  }
  if (parsed.byteLength >= TODO_SOFT_TARGET_BYTES) {
    const pct = Math.round((parsed.byteLength / MAX_TODO_BYTES) * 100);
    lines.push(
      `TODO_BUDGET: ${parsed.byteLength}/${MAX_TODO_BYTES}B (${pct}%) — refresh \` → \` progress tails in-place or fold [x]/[-] items before hitting 6KB lock.`
    );
  }
  const meta = [];
  const readDocs = resolveReadDocPaths(parsed);
  if (readDocs.length > 0) meta.push(`READ:${readDocs.join(",")}`);
  if (parsed.verifyCmd) meta.push(`VERIFY:${parsed.verifyCmd}`);
  if (parsed.denyPaths?.length > 0) meta.push(`DENY:${parsed.denyPaths.join(",")}`);
  if (meta.length > 0) {
    lines.push(meta.join(" | "));
  }
  if (parsed.stageRules?.length > 0) {
    lines.push(`STAGE_RULES: ${parsed.stageRules.join(" ; ")}`);
  }
  const filesLine = sessionFiles
    ? formatSessionFilesFold(sessionFiles, { hasGitDiffStat: Boolean(gitDiffStat) })
    : "";
  if (filesLine) {
    lines.push(filesLine);
  }
  const spineBlock = userSpine ? formatUserIntentSpine(userSpine) : "";
  if (spineBlock) {
    lines.push(spineBlock);
  }
  if (wipCheckpoint?.text) {
    lines.push(`WIP_CHECKPOINT (pre-compaction mental state — auto-clears when [x] is ticked):\n${wipCheckpoint.text}`);
  }
  if (gitDiffStat) {
    lines.push(`GIT_DIFF_STAT:\n${gitDiffStat}`);
  }
  const deadEndsBlock = deadEnds ? formatDeadEndsForCompaction(deadEnds) : "";
  if (deadEndsBlock) {
    lines.push(deadEndsBlock);
  }
  const retBlock = retrievableIndex ? formatRetrievableTranscriptIndex(retrievableIndex) : "";
  if (retBlock) {
    lines.push(retBlock);
  }
  return lines.join("\n");
}

function isTurnStateClean(turn) {
  return (
    turn &&
    Array.isArray(turn.modifiedBusinessFiles) &&
    turn.modifiedBusinessFiles.length === 0 &&
    turn.updatedTodo === false &&
    turn.stopBlockedOnce === false &&
    (!Array.isArray(turn.warnedUnplannedFiles) || turn.warnedUnplannedFiles.length === 0) &&
    turn.gitBaseline !== null &&
    !turn.lastCheckFailed &&
    turn.verifiedAfterLastEdit === false &&
    (!Array.isArray(turn.warnedTestRatchet) || turn.warnedTestRatchet.length === 0) &&
    !turn.doomLoopAlert &&
    (!turn.syntaxErrors || Object.keys(turn.syntaxErrors).length === 0) &&
    (!Array.isArray(turn.docDriftIssues) || turn.docDriftIssues.length === 0)
  );
}

/**
 * 1. SessionStart
 */
export function handleSessionStart(payload = {}, env = process.env) {
  const ws = resolveWorkspace(payload);
  if (!ws.active) {
    return emptyResponse();
  }

  const surface = detectSurface(payload, env);
  if (isRepoIgnored(ws.repoRoot, env)) {
    recordActiveWorkspace(
      {
        repoRoot: ws.repoRoot,
        todoPath: ws.todoPath,
        hasTodo: ws.hasTodo,
        conversationId: payload.conversationId,
        surface,
        lastEvent: "SessionStart",
        statusBadge: { kind: "paused", label: "Paused", at: Date.now() }
      },
      env
    );
    return emptyResponse();
  }
  const stateCtx = loadConversationState(payload, env);
  stateCtx.state.transcriptOffset = getTranscriptFileSize(payload.transcriptPath);
  stateCtx.state.transcriptInitialized = true;
  stateCtx.state.filesEditedSinceTodo = [];
  stateCtx.state.editOpsSinceTodo = 0;
  stateCtx.state.midRunNudgeSent = false;
  stateCtx.state.recentFailures = [];
  stateCtx.state.deadEnds = [];
  stateCtx.state.fileHashHistory = {};
  stateCtx.state.turn = {
    modifiedBusinessFiles: [],
    updatedTodo: false,
    stopBlockedOnce: false,
    warnedUnplannedFiles: [],
    gitBaseline: captureGitWorktreeFingerprint(ws.repoRoot),
    lastCheckFailed: null,
    verifiedAfterLastEdit: false,
    warnedTestRatchet: [],
    doomLoopAlert: null,
    syntaxErrors: {},
    docDriftIssues: []
  };

  if (ws.hasTodo) {
    const sync = syncTodoFromDisk(ws.todoPath, stateCtx.state, {
      markTurnUpdated: false,
      forceRead: true
    });
    if (sync.exists && sync.content !== null) {
      const content = sync.content;
      const parsed = sync.parsed;
      saveConversationState(stateCtx);
      recordActiveWorkspace(
        {
          repoRoot: ws.repoRoot,
          todoPath: ws.todoPath,
          hasTodo: true,
          conversationId: payload.conversationId,
          surface,
          lastEvent: "SessionStart",
          statusBadge: { kind: "session_anchor", label: "Anchor Loaded", at: Date.now() }
        },
        env
      );
      const cliMeta =
        surface === "cli"
          ? {
              user_markdown: formatCliUserCard({
                repoRoot: ws.repoRoot,
                parsed,
                badgeLabel: "Anchor Loaded",
                eventKind: "anchor"
              })
            }
          : null;
      const focus = buildPreDigestedHeader(parsed);
      const compactBody = compactTodoForModel(content, parsed, { stripHeaderDuplicates: true });
      const optIn = buildOptInAgentContext(ws.repoRoot, env);
      return injectSystemMessage(
        `[baby-agy:session-anchor]\n${focus ? `${focus}\n\n` : ""}${compactBody}${optIn ? `\n\n${optIn}` : ""}`,
        cliMeta
      );
    }
  }

  saveConversationState(stateCtx);
  recordActiveWorkspace(
    {
      repoRoot: ws.repoRoot,
      todoPath: ws.todoPath,
      hasTodo: false,
      conversationId: payload.conversationId,
      surface,
      lastEvent: "SessionStart",
      statusBadge: { kind: "bootstrap_required", label: "Bootstrap Needed", at: Date.now() }
    },
    env
  );
  const cliBootstrapMeta =
    surface === "cli"
      ? {
          user_markdown: formatCliUserCard({
            repoRoot: ws.repoRoot,
            parsed: null,
            badgeLabel: "Bootstrap Needed",
            eventKind: "bootstrap"
          })
        }
      : null;
  return injectSystemMessage(
    `[baby-agy:bootstrap] Missing todo.md: before editing code, spawn a subagent to create docs/domains/*.md, then create a dual-zone todo.md (<=6KB). Run /baby-agy.`,
    cliBootstrapMeta
  );
}

/**
 * O(1) PreToolUse compaction Page Fault: catches mid-turn AGY auto-compactions that skip
 * PreInvocation before the first post-compaction tool call. Prunes stale seenFiles, arms
 * postCompactionNeedsSync, and sets pendingCompactionReanchor so the very next PreInvocation
 * still delivers the full [baby-agy:post-compaction] re-anchor without being swallowed.
 */
function syncCompactionPageFaultInPreToolUse(payload, ws, env) {
  if (!payload?.transcriptPath) return false;
  const stateCtx = loadConversationState(payload, env);
  const state = stateCtx.state;
  const scan = scanTranscriptForCompaction(payload, state, env);
  let dirty = scan.dirty;
  if (scan.compactionDetected) {
    if (pruneSeenFilesBeforeCompaction(state, scan.compactionOffset, scan.compactionAtMs)) {
      dirty = true;
    }
    if (state.preCompactNeedsFlush) {
      state.preCompactNeedsFlush = false;
      dirty = true;
    }
    if (Array.isArray(state.recentFailures) && state.recentFailures.length > 0) {
      state.recentFailures = [];
      dirty = true;
    }
    if (state.fileHashHistory && Object.keys(state.fileHashHistory).length > 0) {
      state.fileHashHistory = {};
      dirty = true;
    }
    if (ws.hasTodo) {
      state.postCompactionNeedsSync = true;
      dirty = true;
    }
    if (!state.pendingCompactionReanchor) {
      state.pendingCompactionReanchor = true;
      dirty = true;
    }
  }
  if (dirty) {
    saveConversationState(stateCtx);
  }
  return scan.compactionDetected;
}

/**
 * 2. PreToolUse
 */
export function handlePreToolUse(payload = {}, env = process.env) {
  if (isBypassEnabled(env)) {
    return allowTool();
  }

  const ws = resolveWorkspace(payload);
  if (!ws.active || isRepoIgnored(ws.repoRoot, env)) {
    return allowTool();
  }

  const toolName = payload.toolCall?.name || "";
  const args = payload.toolCall?.args || {};
  const fastCall = unwrapAgyFastTool(toolName, args);

  // Destructive Git / Shell fuse (runs even before todo.md exists)
  if (toolName === "run_command") {
    const cmd = extractCommandLineArg(args);
    const guardHit = commandHitsGitGuard(cmd, ws.repoRoot);
    if (guardHit) {
      return denyTool(
        `[baby-agy:git-guard] Blocked destructive command (${guardHit}). Ask the user before destructive git/rm operations.`
      );
    }
  } else if (fastCall && fastCall.op === "run_checks") {
    const { commands } = extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot);
    for (const cmd of commands) {
      const guardHit = commandHitsGitGuard(cmd, ws.repoRoot);
      if (guardHit) {
        return denyTool(
          `[baby-agy:git-guard] Blocked destructive run_checks command (${guardHit}). Ask the user before destructive git/rm operations.`
        );
      }
    }
  } else if (fastCall && fastCall.op === "apply_edits") {
    const { verifyCmd } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    if (verifyCmd) {
      const guardHit = commandHitsGitGuard(verifyCmd, ws.repoRoot);
      if (guardHit) {
        return denyTool(
          `[baby-agy:git-guard] Blocked destructive verify command (${guardHit}). Ask the user before destructive git/rm operations.`
        );
      }
    }
  }

  // Hardcoded secret leak guard on all file writes inside the repo (runs even before todo.md exists)
  if (toolName === "write_file" || toolName === "edit_file") {
    const rawTarget = extractFilePathArg(args);
    const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);
    const relPath = toRepoRelativePath(absTarget, ws.repoRoot);
    if (relPath) {
      for (const snippet of extractWritePayloadsForSecretScan(toolName, args)) {
        const hit = detectHardcodedSecrets(snippet);
        if (hit) {
          return denyTool(
            `[baby-agy:secret-guard] Blocked hardcoded ${hit.kind} in ${relPath}. Load credentials from environment variables instead.`
          );
        }
      }
    }
  } else if (fastCall && fastCall.op === "apply_edits") {
    const { entries } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    for (const { relPath, edit } of entries) {
      for (const snippet of extractAgyFastSecretPayloads(edit)) {
        const hit = detectHardcodedSecrets(snippet);
        if (hit) {
          return denyTool(
            `[baby-agy:secret-guard] Blocked hardcoded ${hit.kind} in ${relPath}. Load credentials from environment variables instead.`
          );
        }
      }
    }
  }

  // Mechanism 2: Bootstrap Gate (Git repo without todo.md)
  if (!ws.hasTodo) {
    if (fastCall && fastCall.op === "apply_edits") {
      const { entries } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
      for (const { relPath, edit } of entries) {
        if (relPath === "todo.md") {
          const sim = simulateAgyFastFileEdit(null, edit);
          if (sim.ok) {
            const check = validateTodoMutation(null, sim.nextContent);
            if (!check.ok) {
              return denyTool(check.reason);
            }
          }
          continue;
        }
        if (relPath !== "docs" && !relPath.startsWith("docs/")) {
          return denyTool(
            `[baby-agy:bootstrap-gate] Missing todo.md; cannot edit ${relPath} -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB).`
          );
        }
      }
      return allowTool();
    }
    if (toolName === "write_file" || toolName === "edit_file") {
      const rawTarget = extractFilePathArg(args);
      const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);
      const relPath = toRepoRelativePath(absTarget, ws.repoRoot);
      if (!relPath) {
        return allowTool(); // Outside repoRoot (artifacts/scratch/etc.)
      }
      if (relPath === "todo.md") {
        const sim = simulateTodoEdit(null, toolName, args);
        if (sim.ok) {
          const check = validateTodoMutation(null, sim.nextContent);
          if (!check.ok) {
            return denyTool(check.reason);
          }
        }
        return allowTool();
      }
      if (relPath === "docs" || relPath.startsWith("docs/")) {
        return allowTool();
      }
      return denyTool(
        `[baby-agy:bootstrap-gate] Missing todo.md; cannot edit ${relPath} -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB).`
      );
    }
    if (toolName === "run_command") {
      const cmd = extractCommandLineArg(args);
      if (commandWritesBusinessFile(cmd, ws.repoRoot)) {
        return denyTool(
          `[baby-agy:bootstrap-gate] Missing todo.md; cannot write business code via shell -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB).`
        );
      }
      const bashIntercept = commandHitsBashInterceptor(cmd, env);
      if (bashIntercept) {
        return denyTool(`[baby-agy:bash-interceptor] Avoid shell \`${bashIntercept.cmd}\`. ${bashIntercept.suggestion}`);
      }
    }
    if (fastCall && fastCall.op === "run_checks") {
      const { commands } = extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot);
      for (const cmd of commands) {
        if (commandWritesBusinessFile(cmd, ws.repoRoot)) {
          return denyTool(
            `[baby-agy:bootstrap-gate] Missing todo.md; cannot write business code via run_checks -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB).`
          );
        }
      }
    }
    return allowTool();
  }

  // todo.md exists: parse once for Mechanisms 3 & 4
  const currentTodo = readTodoSafe(ws.todoPath);
  if (currentTodo === null) {
    return allowTool();
  }
  const parsed = parseTodoMd(currentTodo);

  // Mechanism 3: IMMUTABLE ZONE physical lock + 6 KB cap on write_file / edit_file
  if (toolName === "write_file" || toolName === "edit_file") {
    const rawTarget = extractFilePathArg(args);
    const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);

    // Writing to the ephemeral per-session WIP checkpoint slot is always allowed & clears pre-compact flush latch
    if (isWipCheckpointTarget(absTarget, payload, env)) {
      const stateCtx = loadConversationState(payload, env);
      if (stateCtx.state.preCompactNeedsFlush) {
        stateCtx.state.preCompactNeedsFlush = false;
        saveConversationState(stateCtx);
      }
      return allowTool();
    }

    syncCompactionPageFaultInPreToolUse(payload, ws, env);
    const relPath = toRepoRelativePath(absTarget, ws.repoRoot);

    if (relPath === "todo.md") {
      const sim = simulateTodoEdit(currentTodo, toolName, args);
      if (sim.ok) {
        const check = validateTodoMutation(currentTodo, sim.nextContent);
        if (!check.ok) {
          const stateCtx = loadConversationState(payload, env);
          stateCtx.state.todoFixPending = check.reason;
          saveConversationState(stateCtx);
          return denyTool(check.reason);
        }
        const stateCtxCheck = loadConversationState(payload, env);
        const unverified = checkUnverifiedTodoTick(parsed, sim.nextContent, stateCtxCheck.state);
        if (unverified) {
          return denyTool(unverified);
        }
      }
      // Snapshot pre-edit checklist & clear pending todo/flush locks
      const stateCtx = loadConversationState(payload, env);
      stateCtx.state.lastTodoChecklist = snapshotChecklist(parsed);
      stateCtx.state.todoFixPending = null;
      stateCtx.state.postCompactionNeedsSync = false;
      stateCtx.state.preCompactNeedsFlush = false;
      saveConversationState(stateCtx);
      return allowTool();
    }

    const existsOnDisk = Boolean(absTarget) && fs.existsSync(absTarget);
    const isNewFile = toolName === "write_file" && Boolean(absTarget) && !existsOnDisk;
    const editTargets = extractEditTargets(toolName, args);
    const blocked = checkBusinessWritePreconditions(relPath, parsed, payload, env, {
      isNewFile,
      existsOnDisk,
      absTarget,
      editTargets
    });
    if (blocked) return blocked;

    // 1-shot Test Ratchet guard on existing test files
    if (existsOnDisk && relPath && isTestFilePath(relPath)) {
      const stateCtx = loadConversationState(payload, env);
      if (!stateCtx.state.turn.warnedTestRatchet.includes(relPath)) {
        let ratchetReason = null;
        if (toolName === "edit_file") {
          ratchetReason = detectTestRatchetViolation(relPath, { hunks: extractEditDeltas(toolName, args) });
        } else if (toolName === "write_file") {
          const nextText = typeof args.Content === "string" ? args.Content : typeof args.content === "string" ? args.content : null;
          let prevText = null;
          try {
            prevText = fs.readFileSync(absTarget, "utf8");
          } catch {
            prevText = null;
          }
          ratchetReason = detectTestRatchetViolation(relPath, { prevText, nextText });
        }
        if (ratchetReason) {
          stateCtx.state.turn.warnedTestRatchet.push(relPath);
          saveConversationState(stateCtx);
          return denyTool(ratchetReason);
        }
      }
    }
    return allowTool();
  }

  // Mechanism 3 & 4 for agy-fast MCP calls (eager + lazy)
  if (fastCall) {
    if (fastCall.op === "apply_edits") {
      syncCompactionPageFaultInPreToolUse(payload, ws, env);
      const { entries, verifyCmd } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
      let touchesTodo = false;
      let simulatedTodo = currentTodo;
      let simulatedTodoParsed = null;

      // Pass 1: validate todo.md edits first so atomic (todo.md + code) batches work seamlessly
      for (const { relPath, edit } of entries) {
        if (relPath !== "todo.md") continue;
        touchesTodo = true;
        const sim = simulateAgyFastFileEdit(simulatedTodo, edit);
        if (sim.ok) {
          const check = validateTodoMutation(currentTodo, sim.nextContent);
          if (!check.ok) {
            const stateCtx = loadConversationState(payload, env);
            stateCtx.state.todoFixPending = check.reason;
            saveConversationState(stateCtx);
            return denyTool(check.reason);
          }
          const stateCtxCheck = loadConversationState(payload, env);
          const unverified = checkUnverifiedTodoTick(parsed, sim.nextContent, stateCtxCheck.state, {
            hasAtomicVerify: Boolean(verifyCmd)
          });
          if (unverified) {
            return denyTool(unverified);
          }
          simulatedTodo = sim.nextContent;
          simulatedTodoParsed = parseTodoMd(simulatedTodo);
        }
      }

      // Pass 2: validate business/other files against DENY_PATHS and anti-bypass preconditions
      for (const { relPath, edit } of entries) {
        if (relPath === "todo.md") continue;
        const deniedPrefix = matchDenyPath(relPath, parsed.denyPaths);
        if (deniedPrefix) {
          return denyTool(`[baby-agy:deny-path] ${relPath} matches DENY_PATHS (${deniedPrefix}); access blocked.`);
        }
        const absFile = path.join(ws.repoRoot, relPath);
        const existsOnDisk = fs.existsSync(absFile);
        const isNewFile = typeof edit?.create === "string" && !existsOnDisk;
        const editTargets = Array.isArray(edit?.hunks)
          ? edit.hunks
              .filter((h) => typeof h?.target === "string" && h.target.length > 0)
              .map((h) => ({ target: h.target, startLine: h.startLine ?? null, endLine: h.endLine ?? null }))
          : [];
        const blocked = checkBusinessWritePreconditions(relPath, parsed, payload, env, {
          todoUpdatedInBatch: touchesTodo,
          simulatedTodoParsed,
          isNewFile,
          existsOnDisk,
          absTarget: absFile,
          editTargets
        });
        if (blocked) return blocked;

        // 1-shot Test Ratchet guard on existing test files
        if (existsOnDisk && isTestFilePath(relPath)) {
          const stateCtx = loadConversationState(payload, env);
          if (!stateCtx.state.turn.warnedTestRatchet.includes(relPath)) {
            let ratchetReason = null;
            if (Array.isArray(edit?.hunks) && edit.hunks.length > 0) {
              ratchetReason = detectTestRatchetViolation(relPath, {
                hunks: edit.hunks.map((h) => ({ target: h?.target ?? "", replacement: h?.replacement ?? "" }))
              });
            } else if (typeof edit?.create === "string") {
              let prevText = null;
              try {
                prevText = fs.readFileSync(absFile, "utf8");
              } catch {
                prevText = null;
              }
              ratchetReason = detectTestRatchetViolation(relPath, { prevText, nextText: edit.create });
            }
            if (ratchetReason) {
              stateCtx.state.turn.warnedTestRatchet.push(relPath);
              saveConversationState(stateCtx);
              return denyTool(ratchetReason);
            }
          }
        }
      }
      if (verifyCmd) {
        if (commandOverwritesTodo(verifyCmd, ws.repoRoot)) {
          return denyTool("[baby-agy:immutable-lock] Cannot overwrite/delete todo.md via verify command.");
        }
        const deniedPrefix = commandHitsDenyPaths(verifyCmd, parsed.denyPaths, ws.repoRoot);
        if (deniedPrefix) {
          return denyTool(`[baby-agy:deny-path] verify command hits DENY_PATHS (${deniedPrefix}); blocked.`);
        }
      }
      if (touchesTodo) {
        const stateCtx = loadConversationState(payload, env);
        stateCtx.state.lastTodoChecklist = snapshotChecklist(parsed);
        stateCtx.state.todoFixPending = null;
        stateCtx.state.postCompactionNeedsSync = false;
        stateCtx.state.preCompactNeedsFlush = false;
        saveConversationState(stateCtx);
      }
      return allowTool();
    }

    if (fastCall.op === "run_checks") {
      const { commands, cwdRelPaths } = extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot);
      for (const relPath of cwdRelPaths) {
        const deniedPrefix = matchDenyPath(relPath, parsed.denyPaths);
        if (deniedPrefix) {
          return denyTool(`[baby-agy:deny-path] run_checks cwd (${relPath}) hits DENY_PATHS (${deniedPrefix}); blocked.`);
        }
      }
      for (const cmd of commands) {
        if (commandOverwritesTodo(cmd, ws.repoRoot)) {
          return denyTool("[baby-agy:immutable-lock] Cannot overwrite/delete todo.md via run_checks; use write_file/edit_file.");
        }
        const deniedPrefix = commandHitsDenyPaths(cmd, parsed.denyPaths, ws.repoRoot);
        if (deniedPrefix) {
          return denyTool(`[baby-agy:deny-path] run_checks hits DENY_PATHS (${deniedPrefix}); blocked.`);
        }
      }
      return allowTool();
    }

    // batch_search / read_slices / quick_outline
    const readPaths = extractAgyFastReadPaths(fastCall.op, fastCall.fastArgs, payload, ws.repoRoot);
    for (const relPath of readPaths) {
      const blocked = checkReadPathFirewall(relPath, parsed, payload, env);
      if (blocked) return blocked;
    }
    return allowTool();
  }

  // Mechanism 4: Declarative Context Firewall on read_file / view_file
  if (toolName === "read_file" || toolName === "view_file") {
    const rawTarget = extractFilePathArg(args);
    const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);
    const relPath = toRepoRelativePath(absTarget, ws.repoRoot);
    const blocked = checkReadPathFirewall(relPath, parsed, payload, env);
    if (blocked) return blocked;
    return allowTool();
  }

  // Mechanism 3 & 4 on run_command
  if (toolName === "run_command") {
    const cmd = extractCommandLineArg(args);
    if (!cmd) return allowTool();

    if (commandOverwritesTodo(cmd, ws.repoRoot)) {
      return denyTool("[baby-agy:immutable-lock] Cannot overwrite/delete todo.md via shell; use write_file/edit_file.");
    }

    const deniedPrefix = commandHitsDenyPaths(cmd, parsed.denyPaths, ws.repoRoot);
    if (deniedPrefix) {
      return denyTool(`[baby-agy:deny-path] Command hits DENY_PATHS (${deniedPrefix}); blocked.`);
    }

    const bashIntercept = commandHitsBashInterceptor(cmd, env);
    if (bashIntercept) {
      return denyTool(`[baby-agy:bash-interceptor] Avoid shell \`${bashIntercept.cmd}\`. ${bashIntercept.suggestion}`);
    }

    return allowTool();
  }

  return allowTool();
}

/**
 * 3. PostToolUse
 */
const UNIX_PROBE_CMDS = new Set(["rg", "grep", "egrep", "fgrep", "diff", "cmp", "which", "test", "["]);

function isUnixProbeExitOneCommand(cmd) {
  const firstWord = String(cmd || "")
    .trim()
    .split(/\s+/)[0];
  if (!firstWord) return false;
  return UNIX_PROBE_CMDS.has(path.basename(firstWord));
}

export function handlePostToolUse(payload = {}, env = process.env) {
  const ws = resolveWorkspace(payload);
  if (!ws.active || isRepoIgnored(ws.repoRoot, env)) {
    return emptyResponse();
  }

  const toolName = payload.toolCall?.name || "";
  const args = payload.toolCall?.args || {};
  const fastCall = unwrapAgyFastTool(toolName, args);

  // Track failing/passing shell or verification commands for unexpectedStopDetection, unverified-tick, doom-loop & dead-end tombstones
  if (toolName === "run_command" || (fastCall && fastCall.op === "run_checks")) {
    const isRunChecks = Boolean(fastCall && fastCall.op === "run_checks");
    const rawCmd =
      toolName === "run_command"
        ? extractCommandLineArg(args)
        : extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot).commands.join(" ; ");
    const cmdLabel = rawCmd.slice(0, 80);
    const outcome = inspectCommandOutcome(payload, { isRunChecks });

    // Backgrounded commands have neither passed nor failed yet
    if (outcome.backgrounded) {
      return emptyResponse();
    }

    const stateCtx = loadConversationState(payload, env);
    if (outcome.failed) {
      // POSIX grep/rg/diff return exit 1 for "no match", not a verification failure
      if (
        toolName === "run_command" &&
        isUnixProbeExitOneCommand(cmdLabel) &&
        (outcome.exitCode === null || outcome.exitCode === 1)
      ) {
        return emptyResponse();
      }
      stateCtx.state.turn.lastCheckFailed = {
        tool: toolName,
        cmd: cmdLabel,
        error: outcome.summary.slice(0, 140),
        at: Date.now()
      };
      stateCtx.state.turn.verifiedAfterLastEdit = false;
      recordFailureForDoomLoop(stateCtx.state, cmdLabel, outcome.summary);
      recordDeadEnd(stateCtx.state, {
        cmd: cmdLabel,
        error: outcome.summary,
        files: stateCtx.state.turn.modifiedBusinessFiles
      });
      saveConversationState(stateCtx);
    } else if (!(toolName === "run_command" && isUnixProbeExitOneCommand(cmdLabel))) {
      let changed = false;
      if (stateCtx.state.turn.lastCheckFailed) {
        stateCtx.state.turn.lastCheckFailed = null;
        changed = true;
      }
      if (Array.isArray(stateCtx.state.recentFailures) && stateCtx.state.recentFailures.length > 0) {
        stateCtx.state.recentFailures = [];
        changed = true;
      }
      const parsedVerifyCmd = ws.hasTodo ? parseTodoMd(readTodoSafe(ws.todoPath) || "").verifyCmd : null;
      const isVerify = isRunChecks || isVerificationCommand(rawCmd, parsedVerifyCmd);
      if (clearResolvedDeadEnds(stateCtx.state, { cmd: cmdLabel, isVerify })) {
        changed = true;
      }
      if (isVerify) {
        if (!stateCtx.state.turn.verifiedAfterLastEdit) {
          stateCtx.state.turn.verifiedAfterLastEdit = true;
          changed = true;
        }
        if (stateCtx.state.fileHashHistory && Object.keys(stateCtx.state.fileHashHistory).length > 0) {
          stateCtx.state.fileHashHistory = {};
          changed = true;
        }
      }
      if (changed) saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (fastCall && fastCall.op === "apply_edits" && payload.error) {
    const { verifyCmd, relPaths } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    if (verifyCmd) {
      const stateCtx = loadConversationState(payload, env);
      const summary = inspectCommandOutcome(payload).summary;
      stateCtx.state.turn.lastCheckFailed = {
        tool: toolName,
        cmd: verifyCmd.slice(0, 80),
        error: summary.slice(0, 140),
        at: Date.now()
      };
      stateCtx.state.turn.verifiedAfterLastEdit = false;
      recordFailureForDoomLoop(stateCtx.state, verifyCmd.slice(0, 80), summary);
      recordDeadEnd(stateCtx.state, {
        cmd: verifyCmd.slice(0, 80),
        error: summary,
        files: relPaths
      });
      saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (payload.error) {
    return emptyResponse();
  }

  // Track read files & exact line ranges for enforceSeenLines + compaction <files> folding
  if (toolName === "read_file" || toolName === "view_file") {
    const rawTarget = extractFilePathArg(args);
    const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);
    const relPath = toRepoRelativePath(absTarget, ws.repoRoot);
    if (relPath) {
      const stateCtx = loadConversationState(payload, env);
      const readRange = extractReadFileRange(args, absTarget);
      const readMeta = { atOffset: getTranscriptFileSize(payload.transcriptPath), atMs: Date.now() };
      const c1 = markSeenFileRange(stateCtx.state, relPath, readRange, readMeta);
      const c2 = recordSessionFileAccess(stateCtx.state, relPath, "R");
      if (c1 || c2) saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (fastCall && (fastCall.op === "read_slices" || fastCall.op === "quick_outline")) {
    const readPaths = extractAgyFastReadPaths(fastCall.op, fastCall.fastArgs, payload, ws.repoRoot);
    const readRanges =
      fastCall.op === "read_slices"
        ? extractAgyFastReadRanges(fastCall.fastArgs, payload, ws.repoRoot)
        : [];
    if (readPaths.length > 0 || readRanges.length > 0) {
      const stateCtx = loadConversationState(payload, env);
      const readMeta = { atOffset: getTranscriptFileSize(payload.transcriptPath), atMs: Date.now() };
      let changed = false;
      for (const { relPath, ranges } of readRanges) {
        for (const r of ranges) {
          if (markSeenFileRange(stateCtx.state, relPath, r, readMeta)) changed = true;
        }
      }
      for (const relPath of readPaths) {
        if (recordSessionFileAccess(stateCtx.state, relPath, "R")) changed = true;
      }
      if (changed) saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (fastCall && fastCall.op === "apply_edits") {
    if (fastCall.fastArgs?.dryRun) {
      return emptyResponse();
    }
    const { entries, relPaths, verifyCmd } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    const touchedTodo = relPaths.includes("todo.md");
    const businessFiles = relPaths.filter((p) => !isDocOnlyPath(p));
    const surface = detectSurface(payload, env);

    if (touchedTodo || relPaths.length > 0 || verifyCmd) {
      const stateCtx = loadConversationState(payload, env);
      const state = stateCtx.state;
      let changed = false;

      if (verifyCmd) {
        if (state.turn.lastCheckFailed) {
          state.turn.lastCheckFailed = null;
          changed = true;
        }
        if (Array.isArray(state.recentFailures) && state.recentFailures.length > 0) {
          state.recentFailures = [];
          changed = true;
        }
        if (clearResolvedDeadEnds(state, { cmd: verifyCmd, isVerify: true })) {
          changed = true;
        }
        if (state.fileHashHistory && Object.keys(state.fileHashHistory).length > 0) {
          state.fileHashHistory = {};
          changed = true;
        }
        if (!state.turn.verifiedAfterLastEdit) {
          state.turn.verifiedAfterLastEdit = true;
          changed = true;
        }
      } else if (businessFiles.length > 0 && state.turn.verifiedAfterLastEdit) {
        state.turn.verifiedAfterLastEdit = false;
        changed = true;
      }

      const writeMeta = { atOffset: getTranscriptFileSize(payload.transcriptPath), atMs: Date.now() };
      for (const { relPath, edit } of entries) {
        if (relPath === "todo.md") continue;
        // Creating/overwriting whole file marks full file seen; partial hunk edits shift seen line ranges by exact delta
        if (typeof edit?.create === "string") {
          if (markSeenFileRange(state, relPath, [1, null], writeMeta)) changed = true;
        } else if (Array.isArray(edit?.hunks) && edit.hunks.length > 0) {
          const hunks = edit.hunks
            .filter((h) => typeof h?.target === "string" && h.target.length > 0)
            .map((h) => ({
              target: h.target,
              replacement: h.replacement ?? "",
              startLine: h.startLine ?? null,
              endLine: h.endLine ?? null
            }));
          if (shiftSeenRangesAfterEdit(state, relPath, hunks, path.join(ws.repoRoot, relPath))) {
            changed = true;
          }
        }
        if (recordSessionFileAccess(state, relPath, "W")) changed = true;
      }

      if (!state.turn.syntaxErrors || typeof state.turn.syntaxErrors !== "object") {
        state.turn.syntaxErrors = {};
      }
      for (const relPath of businessFiles) {
        if (!state.turn.modifiedBusinessFiles.includes(relPath)) {
          if (state.turn.modifiedBusinessFiles.length < 50) {
            state.turn.modifiedBusinessFiles.push(relPath);
            changed = true;
          }
        }
        // Millisecond local syntax/ruff probe + A->B->A oscillation tracker
        const absBusinessFile = path.join(ws.repoRoot, relPath);
        const syntaxErr = checkFileSyntaxFast(absBusinessFile, relPath);
        if (syntaxErr) {
          state.turn.syntaxErrors[relPath] = syntaxErr.error;
          changed = true;
        } else if (state.turn.syntaxErrors[relPath]) {
          delete state.turn.syntaxErrors[relPath];
          changed = true;
        }
        if (recordFileHashForOscillation(state, relPath, absBusinessFile)) {
          changed = true;
        }
        if (!touchedTodo && recordFileEditedSinceTodo(state, relPath)) {
          changed = true;
        }
      }
      if (!touchedTodo && businessFiles.length > 0) {
        state.editOpsSinceTodo = (state.editOpsSinceTodo || 0) + 1;
        changed = true;
      }

      let badge = null;
      if (touchedTodo) {
        const sync = syncTodoFromDisk(ws.todoPath, state, {
          markTurnUpdated: true,
          forceRead: true
        });
        state.turn.updatedTodo = true;
        state.filesEditedSinceTodo = [];
        state.editOpsSinceTodo = 0;
        state.midRunNudgeSent = false;
        state.preCompactNeedsFlush = false;
        state.turn.docDriftIssues = sync.parsed ? findBrokenDocPaths(ws.repoRoot, sync.parsed) : [];
        changed = true;
        badge = sync.badge || { kind: "todo_updated", label: "Synced", at: Date.now() };
        if (sync.newlyCompleted.length > 0 || sync.stageCutover) {
          clearWipCheckpoint(resolveWipCheckpointPath(payload, env));
        }
        if (sync.stageCutover) {
          state.deadEnds = [];
        }
        if (sync.stageCutover && ws.hasGit) {
          createCheckpoint(
            { repoRoot: ws.repoRoot, label: `Auto: stage -> ${sync.parsed?.activeStageTitle || "next"}` },
            env
          );
        }
        if (sync.newlyCompleted.length > 0) {
          appendLedgerEntry(
            {
              repoRoot: ws.repoRoot,
              kind: sync.parsed?.stageAllDone ? "stage" : "milestone",
              text: sync.newlyCompleted.join("; "),
              files: state.turn.modifiedBusinessFiles,
              conversationId: payload.conversationId
            },
            env
          );
        }
      }

      if (changed) saveConversationState(stateCtx);
      recordActiveWorkspace(
        {
          repoRoot: ws.repoRoot,
          todoPath: ws.todoPath,
          hasTodo: touchedTodo ? true : ws.hasTodo,
          conversationId: payload.conversationId,
          surface,
          lastEvent: "PostToolUse",
          ...(badge ? { statusBadge: badge } : { throttle: true })
        },
        env
      );
    }
    return emptyResponse();
  }

  if (toolName !== "write_file" && toolName !== "edit_file") {
    return emptyResponse();
  }
  const rawTarget = extractFilePathArg(args);
  const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);

  // Ephemeral WIP checkpoint slot lives outside repoRoot (artifactDir/scratch): record for Sidecar & clear flush latch
  if (isWipCheckpointTarget(absTarget, payload, env)) {
    const surface = detectSurface(payload, env);
    const stateCtx = loadConversationState(payload, env);
    if (stateCtx.state.preCompactNeedsFlush) {
      stateCtx.state.preCompactNeedsFlush = false;
      saveConversationState(stateCtx);
    }
    recordActiveWorkspace(
      {
        repoRoot: ws.repoRoot,
        todoPath: ws.todoPath,
        hasTodo: ws.hasTodo,
        conversationId: payload.conversationId,
        surface,
        lastEvent: "PostToolUse",
        wipCheckpointPath: resolveWipCheckpointPath(payload, env),
        statusBadge: { kind: "wip_saved", label: "WIP Saved", at: Date.now() }
      },
      env
    );
    return emptyResponse();
  }

  const relPath = toRepoRelativePath(absTarget, ws.repoRoot);
  if (!relPath) {
    return emptyResponse();
  }

  const surface = detectSurface(payload, env);
  const stateCtx = loadConversationState(payload, env);
  const state = stateCtx.state;

  if (relPath === "todo.md") {
    const sync = syncTodoFromDisk(ws.todoPath, state, {
      markTurnUpdated: true,
      forceRead: true
    });
    state.turn.updatedTodo = true;
    state.filesEditedSinceTodo = [];
    state.editOpsSinceTodo = 0;
    state.midRunNudgeSent = false;
    state.preCompactNeedsFlush = false;
    state.turn.docDriftIssues = sync.parsed ? findBrokenDocPaths(ws.repoRoot, sync.parsed) : [];
    const badge = sync.badge || { kind: "todo_updated", label: "Synced", at: Date.now() };
    if (sync.newlyCompleted.length > 0 || sync.stageCutover) {
      clearWipCheckpoint(resolveWipCheckpointPath(payload, env));
    }
    if (sync.stageCutover && ws.hasGit) {
      createCheckpoint(
        { repoRoot: ws.repoRoot, label: `Auto: stage -> ${sync.parsed?.activeStageTitle || "next"}` },
        env
      );
    }
    if (sync.newlyCompleted.length > 0) {
      appendLedgerEntry(
        {
          repoRoot: ws.repoRoot,
          kind: sync.parsed?.stageAllDone ? "stage" : "milestone",
          text: sync.newlyCompleted.join("; "),
          files: state.turn.modifiedBusinessFiles,
          conversationId: payload.conversationId
        },
        env
      );
    }
    saveConversationState(stateCtx);
    recordActiveWorkspace(
      {
        repoRoot: ws.repoRoot,
        todoPath: ws.todoPath,
        hasTodo: true,
        conversationId: payload.conversationId,
        surface,
        lastEvent: "PostToolUse",
        statusBadge: badge
      },
      env
    );
    return emptyResponse();
  }

  let writeChanged = false;
  // Whole-file write marks [1, null]; partial edit shifts seen line ranges by exact delta
  if (toolName === "write_file") {
    const writeMeta = { atOffset: getTranscriptFileSize(payload.transcriptPath), atMs: Date.now() };
    if (markSeenFileRange(state, relPath, [1, null], writeMeta)) writeChanged = true;
  } else if (toolName === "edit_file") {
    if (shiftSeenRangesAfterEdit(state, relPath, extractEditDeltas(toolName, args), absTarget)) {
      writeChanged = true;
    }
  }
  if (recordSessionFileAccess(state, relPath, "W")) writeChanged = true;

  if (!isDocOnlyPath(relPath)) {
    if (state.turn.verifiedAfterLastEdit) {
      state.turn.verifiedAfterLastEdit = false;
      writeChanged = true;
    }
    if (recordFileEditedSinceTodo(state, relPath)) writeChanged = true;
    state.editOpsSinceTodo = (state.editOpsSinceTodo || 0) + 1;
    writeChanged = true;
    if (!state.turn.modifiedBusinessFiles.includes(relPath)) {
      if (state.turn.modifiedBusinessFiles.length < 50) {
        state.turn.modifiedBusinessFiles.push(relPath);
        writeChanged = true;
      }
    }
    if (!state.turn.syntaxErrors || typeof state.turn.syntaxErrors !== "object") {
      state.turn.syntaxErrors = {};
    }
    const syntaxErr = checkFileSyntaxFast(absTarget, relPath);
    if (syntaxErr) {
      state.turn.syntaxErrors[relPath] = syntaxErr.error;
      writeChanged = true;
    } else if (state.turn.syntaxErrors[relPath]) {
      delete state.turn.syntaxErrors[relPath];
      writeChanged = true;
    }
    if (recordFileHashForOscillation(state, relPath, absTarget)) {
      writeChanged = true;
    }
  }
  if (writeChanged) {
    saveConversationState(stateCtx);
  }

  recordActiveWorkspace(
    {
      repoRoot: ws.repoRoot,
      todoPath: ws.todoPath,
      hasTodo: ws.hasTodo,
      conversationId: payload.conversationId,
      surface,
      lastEvent: "PostToolUse",
      throttle: true
    },
    env
  );
  return emptyResponse();
}

/**
 * 4. PreInvocation
 * Strictly silent ({}) on normal calls (< 5ms, zero cache bust).
 * Fires ONLY on:
 * - State 1: POST_COMPACTION (newly detected compaction/checkpoint, deduped once)
 * - State 2B: MILESTONE_DONE transition (consumed immediately on next model call, strictly once)
 */
export function handlePreInvocation(payload = {}, env = process.env) {
  const ws = resolveWorkspace(payload);
  if (!ws.active || isRepoIgnored(ws.repoRoot, env)) {
    return emptyResponse();
  }

  const surface = detectSurface(payload, env);
  const stateCtx = loadConversationState(payload, env);
  const state = stateCtx.state;
  let dirty = false;

  const isTurnStart = payload.invocationNum === 0;
  if (isTurnStart) {
    const freshBaseline = captureGitWorktreeFingerprint(ws.repoRoot);
    if (!isTurnStateClean(state.turn) || JSON.stringify(state.turn.gitBaseline) !== JSON.stringify(freshBaseline)) {
      state.turn = {
        modifiedBusinessFiles: [],
        updatedTodo: false,
        stopBlockedOnce: false,
        warnedUnplannedFiles: [],
        gitBaseline: freshBaseline,
        lastCheckFailed: null,
        verifiedAfterLastEdit: false,
        warnedTestRatchet: [],
        doomLoopAlert: null,
        syntaxErrors: {},
        docDriftIssues: []
      };
      dirty = true;
    }
  }

  // Tool-agnostic O(1) disk sync for todo.md (catches edits from ANY plugin/MCP/shell/manual edit)
  let diskTodoSync = { changed: false, initialized: false, badge: null, newlyCompleted: [], parsed: null };
  if (ws.hasTodo) {
    diskTodoSync = syncTodoFromDisk(ws.todoPath, state, {
      markTurnUpdated: !isTurnStart
    });
    if (diskTodoSync.changed || diskTodoSync.initialized) {
      dirty = true;
    }
    if (diskTodoSync.changed && diskTodoSync.parsed) {
      state.turn.docDriftIssues = findBrokenDocPaths(ws.repoRoot, diskTodoSync.parsed);
      dirty = true;
    }
    if (diskTodoSync.newlyCompleted?.length > 0 || diskTodoSync.stageCutover) {
      clearWipCheckpoint(resolveWipCheckpointPath(payload, env));
      if (state.preCompactNeedsFlush) {
        state.preCompactNeedsFlush = false;
        dirty = true;
      }
    }
    if (diskTodoSync.stageCutover) {
      state.deadEnds = [];
      dirty = true;
    }
    if (diskTodoSync.stageCutover && ws.hasGit) {
      createCheckpoint(
        { repoRoot: ws.repoRoot, label: `Auto: stage -> ${diskTodoSync.parsed?.activeStageTitle || "next"}` },
        env
      );
    }
    if (diskTodoSync.newlyCompleted?.length > 0) {
      appendLedgerEntry(
        {
          repoRoot: ws.repoRoot,
          kind: diskTodoSync.parsed?.stageAllDone ? "stage" : "milestone",
          text: diskTodoSync.newlyCompleted.join("; "),
          files: state.turn.modifiedBusinessFiles,
          conversationId: payload.conversationId
        },
        env
      );
    }
  }

  // State 1: POST_COMPACTION & 90% pre-compaction flush O(1) incremental tail scan
  const scan = scanTranscriptForCompaction(payload, state, env);
  if (scan.dirty) {
    dirty = true;
  }
  if (scan.compactionDetected) {
    // Prune ONLY pre-compaction seenFiles so fresh reads executed right after CHECKPOINT are preserved
    if (pruneSeenFilesBeforeCompaction(state, scan.compactionOffset, scan.compactionAtMs)) {
      dirty = true;
    }
    if (state.preCompactNeedsFlush) {
      state.preCompactNeedsFlush = false;
      dirty = true;
    }
    if (Array.isArray(state.recentFailures) && state.recentFailures.length > 0) {
      state.recentFailures = [];
      dirty = true;
    }
    if (state.fileHashHistory && Object.keys(state.fileHashHistory).length > 0) {
      state.fileHashHistory = {};
      dirty = true;
    }
    if (ws.hasTodo) {
      state.postCompactionNeedsSync = true;
      dirty = true;
    }
  }
  const compactionTriggered = scan.compactionDetected || Boolean(state.pendingCompactionReanchor);
  if (state.pendingCompactionReanchor) {
    state.pendingCompactionReanchor = false;
    dirty = true;
  }
  if (compactionTriggered && (!Array.isArray(state.userSpine) || state.userSpine.length === 0)) {
    if (backfillUserSpineFromTail(payload.transcriptPath, state)) {
      dirty = true;
    }
  }
  if (scan.preCompactAlert && ws.hasTodo && !state.preCompactNeedsFlush) {
    state.preCompactNeedsFlush = true;
    dirty = true;
  }

  // State 2B: Consume one-shot milestoneTransition immediately on the next PreInvocation
  // (works both within a multi-milestone turn and across turns, strictly once per transition)
  let consumedTransition = null;
  if (state.milestoneTransition) {
    consumedTransition = state.milestoneTransition;
    state.milestoneTransition = null;
    dirty = true;
  }

  // Consume 1-shot syntax error alerts from recent edits (all failing files, zero silent overwrite)
  let consumedSyntaxErrors = [];
  if (state.turn.syntaxErrors && Object.keys(state.turn.syntaxErrors).length > 0) {
    consumedSyntaxErrors = Object.entries(state.turn.syntaxErrors).map(([file, error]) => ({ file, error }));
    state.turn.syntaxErrors = {};
    dirty = true;
  }

  // Consume 1-shot doc-drift broken-path alerts triggered after todo.md sync
  let consumedDocDrift = [];
  if (Array.isArray(state.turn.docDriftIssues) && state.turn.docDriftIssues.length > 0) {
    consumedDocDrift = [...state.turn.docDriftIssues];
    state.turn.docDriftIssues = [];
    dirty = true;
  }

  // Consume 1-shot doom-loop / oscillation circuit-breaker alert
  let consumedDoomLoop = null;
  if (state.turn.doomLoopAlert) {
    consumedDoomLoop = state.turn.doomLoopAlert;
    state.turn.doomLoopAlert = null;
    dirty = true;
  }

  // omp-style capped mid-run nudge grounded in Cowan's 4-file limit + >=2 separate edit ops
  // and strict priority gating (never stacks on top of higher-priority alerts).
  const rawNudgeThreshold = Number.parseInt(
    env?.BABY_AGY_MID_RUN_NUDGE_FILES ?? env?.BABY_AGY_MID_RUN_NUDGE_OPS ?? "",
    10
  );
  const nudgeThreshold =
    Number.isFinite(rawNudgeThreshold) && rawNudgeThreshold >= 0
      ? rawNudgeThreshold
      : COWAN_WORKING_MEMORY_CHUNKS;
  const distinctEditedFiles = Array.isArray(state.filesEditedSinceTodo) ? state.filesEditedSinceTodo.length : 0;
  const editOps = typeof state.editOpsSinceTodo === "number" ? state.editOpsSinceTodo : 0;
  const hasHigherPriorityAlert =
    compactionTriggered ||
    Boolean(scan.preCompactAlert && ws.hasTodo) ||
    Boolean(consumedTransition) ||
    consumedSyntaxErrors.length > 0 ||
    consumedDocDrift.length > 0 ||
    Boolean(consumedDoomLoop);
  let midRunNudgeCount = 0;
  if (
    ws.hasTodo &&
    nudgeThreshold > 0 &&
    !hasHigherPriorityAlert &&
    !state.midRunNudgeSent &&
    distinctEditedFiles >= nudgeThreshold &&
    editOps >= 2
  ) {
    state.midRunNudgeSent = true;
    midRunNudgeCount = distinctEditedFiles;
    dirty = true;
  }

  if (dirty) {
    saveConversationState(stateCtx);
  }

  const transitionBadge = compactionTriggered
    ? { kind: "post_compaction", label: "Re-anchored", at: Date.now() }
    : scan.preCompactAlert
      ? { kind: "pre_compact", label: `Ctx ${scan.preCompactAlert.percent}% · Flush WIP`, at: Date.now() }
      : consumedTransition
        ? {
            kind: "milestone_done",
            label: consumedTransition.stageAllDone ? "Stage Done" : "Milestone Done",
            at: Date.now()
          }
        : diskTodoSync.badge;

  const wipPath = resolveWipCheckpointPath(payload, env);
  recordActiveWorkspace(
    {
      repoRoot: ws.repoRoot,
      todoPath: ws.todoPath,
      hasTodo: ws.hasTodo,
      conversationId: payload.conversationId,
      surface,
      lastEvent: "PreInvocation",
      statusBadge: transitionBadge,
      wipCheckpointPath: wipPath,
      contextUsage: scan.contextUsage,
      throttle: !transitionBadge
    },
    env
  );

  const messages = [];
  let latestTodoContent = null;
  let latestParsed = null;
  const ensureParsedTodo = () => {
    if (latestTodoContent === null && ws.hasTodo) {
      latestTodoContent = readTodoSafe(ws.todoPath);
      if (latestTodoContent !== null) {
        latestParsed = parseTodoMd(latestTodoContent);
      }
    }
    return { content: latestTodoContent, parsed: latestParsed };
  };

  if (compactionTriggered) {
    if (ws.hasTodo) {
      const { content, parsed } = ensureParsedTodo();
      if (content !== null) {
        const retrievableIndex = buildRetrievableTranscriptIndex(payload.transcriptPath);
        const wipCheckpoint = readWipCheckpoint(wipPath);
        const gitDiffStat = readGitDiffStat(ws.repoRoot);
        const focus = buildPreDigestedHeader(parsed, {
          sessionFiles: state.sessionFiles,
          userSpine: state.userSpine,
          retrievableIndex,
          wipCheckpoint,
          gitDiffStat,
          deadEnds: state.deadEnds
        });
        const compactBody = compactTodoForModel(content, parsed, { stripHeaderDuplicates: true });
        const activeDocs = resolveActiveDomainDocPaths(parsed);
        const docsTarget = activeDocs.length > 0 ? activeDocs.join(",") : "docs/domains/";
        const optIn = buildOptInAgentContext(ws.repoRoot, env);
        const nextForLedger = parsed?.nextItem || parsed?.pendingItems?.[0] || null;
        appendLedgerEntry(
          {
            repoRoot: ws.repoRoot,
            kind: "compaction",
            text: `Compaction re-anchored todo.md${nextForLedger ? ` (NEXT: ${nextForLedger.text.slice(0, 60)})` : ""}`,
            conversationId: payload.conversationId
          },
          env
        );
        messages.push(
          `[baby-agy:post-compaction] Ground truth below overrides compaction summary. First output a <=3-line sync note grounded ONLY in todo.md/WIP/git/USER_INTENT_SPINE (never invent from memory): (1) Verified done, (2) Active constraints/breakpoint, (3) Immediate next step. Stop to confirm only on real contradiction; otherwise proceed immediately without pausing. Sync todo.md (${docsTarget}) and re-read files before editing:\n` +
            `${focus ? `${focus}\n\n` : ""}${compactBody}${optIn ? `\n\n${optIn}` : ""}`
        );
      }
    } else {
      const spineBlock = formatUserIntentSpine(state.userSpine);
      messages.push(
        `[baby-agy:post-compaction] Context compacted (no todo.md yet). First output a <=3-line sync note grounded ONLY in verified disk state/USER_INTENT_SPINE (never invent from memory): (1) Verified done, (2) Constraints, (3) Immediate next step; proceed without pausing unless contradicted. Before editing business code, spawn a subagent to create docs/domains/*.md and a dual-zone todo.md (<=6KB).${spineBlock ? `\n\n${spineBlock}` : ""}`
      );
    }
  }

  if (scan.preCompactAlert && ws.hasTodo) {
    const { parsed } = ensureParsedTodo();
    const activeDocs = resolveActiveDomainDocPaths(parsed);
    const docsTarget = activeDocs.length > 0 ? activeDocs.join(",") : "docs/domains/";
    const currentStep = parsed?.nextItem || parsed?.pendingItems?.[0] || null;
    const stepLabel = currentStep ? ` (${currentStep.text.slice(0, 80)})` : "";
    const usedK = Math.round(scan.preCompactAlert.tokens / 1000);
    const winK = Math.round(scan.preCompactAlert.windowTokens / 1000);
    messages.push(
      `[baby-agy:pre-compact] Context ${scan.preCompactAlert.percent}% (${usedK}K/${winK}K). Save 3-5 lines of live WIP state${stepLabel} to ${wipPath} via write_file: unrecorded user constraints, verified finding, blocker, exact next micro-step (no file lists; archive durable contracts to ${docsTarget}).`
    );
  }

  if (consumedTransition) {
    const doneSummary = consumedTransition.completed.join("; ");
    const { parsed } = ensureParsedTodo();
    const { docs: affectedDocs } = resolveAffectedDocsForFiles(state.turn.modifiedBusinessFiles, parsed);
    const docsHint = affectedDocs.length > 0 ? affectedDocs.join(",") : "docs/domains/";
    const archiveCue = parsed?.activePlan ? `, archive ${parsed.activePlan} to docs/plans/archive/` : "";
    const nextPart = consumedTransition.stageAllDone
      ? `All [ ] done -> tick Ledger [x]${archiveCue} and replace OVERWRITE ZONE`
      : `NEXT: ${consumedTransition.nextPending}`;
    const stageRulesGate =
      consumedTransition.stageAllDone && parsed?.stageRules?.length > 0
        ? ` | Verify STAGE_RULES: ${parsed.stageRules.join(" ; ")}`
        : "";
    const budgetWarn =
      parsed && parsed.byteLength >= TODO_SOFT_TARGET_BYTES
        ? ` | todo.md ${Math.round((parsed.byteLength / MAX_TODO_BYTES) * 100)}% (refresh → tails or fold [x]/[-])`
        : "";
    messages.push(
      `[baby-agy:milestone-transition] Done: ${doneSummary} | Docs: ${docsHint} | ${nextPart}${stageRulesGate}${budgetWarn} (saved)`
    );
  }

  if (consumedSyntaxErrors.length > 0) {
    const summary = consumedSyntaxErrors.map((e) => `${e.file}: ${e.error}`).join(" | ");
    messages.push(`[baby-agy:syntax-error] ${summary} — fix syntax before continuing.`);
  }

  if (consumedDocDrift.length > 0) {
    const summary = consumedDocDrift.map((d) => `${d.doc} -> ${d.brokenPath}`).join(" | ");
    messages.push(
      `[baby-agy:doc-drift] Stale file path refs in active docs (${summary}) — update or remove dead refs.`
    );
  }

  if (consumedDoomLoop) {
    messages.push(`[baby-agy:doom-loop] ${consumedDoomLoop}`);
  }

  if (midRunNudgeCount > 0) {
    messages.push(
      `[baby-agy:mid-run-nudge] ${midRunNudgeCount} distinct business files edited since last todo.md update — sync progress ([~]/[x]) to todo.md before drifting.`
    );
  }

  if (messages.length === 0) {
    return emptyResponse();
  }

  // CLI has no WebView Aux Pane: attach a compact omp-style inline user_markdown card
  // ONLY on these state transitions (zero extra model tokens, zero idle noise).
  // App/IDE already has the persistent Sidecar Aux Pane, so keep chat clean (metadata = null).
  let cliMeta = null;
  if (surface === "cli") {
    const { parsed } = ensureParsedTodo();
    const completedSummary = consumedTransition ? consumedTransition.completed.join("; ") : null;
    cliMeta = {
      user_markdown: formatCliUserCard({
        repoRoot: ws.repoRoot,
        parsed,
        badgeLabel: transitionBadge?.label || "",
        eventKind: compactionTriggered ? "post_compaction" : "milestone_done",
        completedSummary,
        contextUsage: scan.contextUsage
      })
    };
  }

  return injectSystemMessage(messages.join("\n\n---\n\n"), cliMeta);
}

/**
 * 5. Stop
 * State 2A: Milestone closeout gate (strictly guarded against loops and pure Q&A).
 */
export function handleStop(payload = {}, env = process.env) {
  // Hard anti-loop guard: always allow when continuationActive is true
  if (payload.continuationActive) {
    return allowStop();
  }

  if (isBypassEnabled(env)) {
    return allowStop();
  }

  const ws = resolveWorkspace(payload);
  if (!ws.active || isRepoIgnored(ws.repoRoot, env)) {
    return allowStop();
  }

  if (payload.terminationReason !== "NO_TOOL_CALL") {
    return allowStop();
  }

  const stateCtx = loadConversationState(payload, env);
  const state = stateCtx.state;

  // Auto-recover from thought-only ghost stops (model emitted only "\n"/whitespace after thinking)
  if (!state.turn.stopBlockedOnce) {
    const emptyReply = detectEmptyPlannerReply(payload.transcriptPath);
    if (emptyReply) {
      state.turn.stopBlockedOnce = true;
      saveConversationState(stateCtx);
      const tokHint = emptyReply.outputTokens > 0 ? ` (${emptyReply.outputTokens} output tokens)` : "";
      return continueStop(
        `[baby-agy:empty-reply] Previous step emitted only whitespace after thinking${tokHint} and stopped silently; output your complete response directly now.`
      );
    }
  }

  if (!ws.hasTodo) {
    return allowStop();
  }

  // Tool-agnostic O(1) disk sync: catches todo.md updates made by ANY unknown MCP/script/manual edit
  const todoSync = syncTodoFromDisk(ws.todoPath, state, { markTurnUpdated: true });
  let dirty = todoSync.changed || todoSync.initialized;

  let modifiedFiles = [...state.turn.modifiedBusinessFiles];
  if (!state.turn.stopBlockedOnce && state.turn.gitBaseline !== null) {
    const currentFp = captureGitWorktreeFingerprint(ws.repoRoot);
    const gitDelta = diffGitWorktreeChanges(state.turn.gitBaseline, currentFp);
    if (gitDelta.length > 0) {
      modifiedFiles = [...new Set([...modifiedFiles, ...gitDelta])];
    }
  }

  if (modifiedFiles.length > 0 && !state.turn.stopBlockedOnce) {
    const failedCheck =
      state.turn.lastCheckFailed || detectRecentTranscriptCheckFailure(payload.transcriptPath);
    const filesPreview = modifiedFiles.slice(0, 5).join(",");

    if (failedCheck) {
      state.turn.stopBlockedOnce = true;
      saveConversationState(stateCtx);
      const failHint =
        typeof failedCheck === "string"
          ? failedCheck
          : failedCheck.cmd || failedCheck.error || failedCheck.tool || "non-zero exit";
      return continueStop(
        `[baby-agy:unexpected-stop] Modified ${filesPreview} and latest check failed (${failHint}); fix, re-run verification, and update todo.md before stopping.`
      );
    }

    if (!state.turn.updatedTodo) {
      state.turn.stopBlockedOnce = true;
      saveConversationState(stateCtx);

      const todoContent = todoSync.content ?? readTodoSafe(ws.todoPath);
      const parsedTodo = todoSync.parsed ?? (todoContent ? parseTodoMd(todoContent) : null);
      const verifyCmd = parsedTodo?.verifyCmd || null;
      const { docs: affectedDocs } = resolveAffectedDocsForFiles(modifiedFiles, parsedTodo);
      const docsTarget = affectedDocs.length > 0 ? affectedDocs.join(",") : "docs/domains/";
      const verifyStep = verifyCmd ? `run ${verifyCmd}` : "verify";

      const stageRulesHint =
        parsedTodo?.stageRules?.length > 0 ? ` | STAGE_RULES: ${parsedTodo.stageRules.join(" ; ")}` : "";
      return continueStop(
        `[baby-agy:milestone-closeout] Modified ${filesPreview} without updating todo.md -> 1) ${verifyStep} 2) sync contracts/plan to ${docsTarget} 3) tick [x] (if stage complete, tick Ledger, archive ACTIVE_PLAN, and replace OVERWRITE ZONE)${stageRulesHint}`
      );
    }
  }

  if (dirty) {
    saveConversationState(stateCtx);
  }

  return allowStop();
}

/**
 * Unified dispatcher by payload.hookEventName.
 */
export function handleEvent(payload = {}, env = process.env) {
  const eventName = payload?.hookEventName || "";
  switch (eventName) {
    case "SessionStart":
      return handleSessionStart(payload, env);
    case "PreToolUse":
      return handlePreToolUse(payload, env);
    case "PostToolUse":
      return handlePostToolUse(payload, env);
    case "PreInvocation":
      return handlePreInvocation(payload, env);
    case "Stop":
      return handleStop(payload, env);
    default:
      return defaultResponseForEvent(eventName);
  }
}
