import fs from "node:fs";
import path from "node:path";
import {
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
import { isDomainEntryActive, parseTodoMd } from "./parser.mjs";
import {
  commandHitsDenyPaths,
  commandHitsGitGuard,
  commandOverwritesTodo,
  commandWritesBusinessFile,
  isDocOnlyPath,
  matchDenyPath,
  matchDomainRouterEntry,
  simulateTodoEdit,
  userExplicitlyRequestedDomain,
  validateTodoMutation
} from "./guard.mjs";
import {
  detectRecentTranscriptCheckFailure,
  getTranscriptFileSize,
  scanTranscriptForCompaction
} from "./transcript.mjs";
import { isRepoIgnored, recordActiveWorkspace } from "./workspace-bridge.mjs";
import { detectSurface, formatCliUserCard } from "./surface.mjs";
import {
  extractAgyFastReadPaths,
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

function checkReadPathFirewall(relPath, parsed, payload, env) {
  if (!relPath) return null;

  const deniedPrefix = matchDenyPath(relPath, parsed.denyPaths);
  if (deniedPrefix) {
    return denyTool(`[baby-agy:deny-path] ${relPath} matches DENY_PATHS (${deniedPrefix}); read blocked.`);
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
const MAX_SESSION_FILES = 25;

function markSeenFile(state, relPath) {
  if (!relPath || isDocOnlyPath(relPath)) return false;
  if (!state.seenFiles || typeof state.seenFiles !== "object") {
    state.seenFiles = {};
  }
  const existed = Boolean(state.seenFiles[relPath]);
  state.seenFiles[relPath] = Date.now();
  const keys = Object.keys(state.seenFiles);
  if (keys.length > MAX_SEEN_FILES) {
    keys.sort((a, b) => (state.seenFiles[a] || 0) - (state.seenFiles[b] || 0));
    for (const k of keys.slice(0, keys.length - MAX_SEEN_FILES)) {
      delete state.seenFiles[k];
    }
  }
  return !existed;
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

export function formatSessionFilesFold(sessionFiles) {
  if (!sessionFiles || typeof sessionFiles !== "object") return "";
  const rw = [];
  const w = [];
  const r = [];
  for (const [p, mode] of Object.entries(sessionFiles)) {
    if (mode === "RW") rw.push(p);
    else if (mode === "W") w.push(p);
    else if (mode === "R") r.push(p);
  }
  const segs = [];
  if (rw.length > 0) segs.push(`(RW) ${rw.slice(0, 6).join(",")}`);
  if (w.length > 0) segs.push(`(W) ${w.slice(0, 6).join(",")}`);
  if (r.length > 0) segs.push(`(R) ${r.slice(0, 6).join(",")}`);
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
  { todoUpdatedInBatch = false, simulatedTodoParsed = null, isNewFile = false, existsOnDisk = false } = {}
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

  if (existsOnDisk && !state.seenFiles?.[relPath]) {
    return denyTool(
      `[baby-agy:unread-file] Read existing file (${relPath}) with read_file before editing; never edit blindly from memory or summaries.`
    );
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

/**
 * Losslessly strip zero-entropy decorative comment banners (<!-- ===...=== -->)
 * and collapse excess blank lines for model injection only (never modifies disk).
 */
export function compactTodoForModel(content) {
  return String(content || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*<!--\s*[=\-*_~#\s]{4,}\s*-->\s*$/.test(line))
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

/**
 * Pre-digest the mechanical state (NEXT / READ / VERIFY / DENY) in code
 * so the model spends zero attention hunting through markdown.
 */
function buildPreDigestedHeader(parsed, { sessionFiles = null } = {}) {
  if (!parsed) return "";
  const lines = [];
  const nextItem = parsed.nextItem || parsed.pendingItems?.[0] || null;
  if (parsed.stageAllDone) {
    lines.push("NEXT: Stage complete -> tick Ledger [x] and replace OVERWRITE ZONE");
  } else if (nextItem) {
    lines.push(nextItem.inProgress ? `NEXT [~]: ${nextItem.text}` : `NEXT: ${nextItem.text}`);
  }
  const meta = [];
  const activeDocs = resolveActiveDomainDocPaths(parsed);
  if (activeDocs.length > 0) meta.push(`READ:${activeDocs.join(",")}`);
  if (parsed.verifyCmd) meta.push(`VERIFY:${parsed.verifyCmd}`);
  if (parsed.denyPaths?.length > 0) meta.push(`DENY:${parsed.denyPaths.join(",")}`);
  if (meta.length > 0) {
    lines.push(meta.join(" | "));
  }
  const filesLine = sessionFiles ? formatSessionFilesFold(sessionFiles) : "";
  if (filesLine) {
    lines.push(filesLine);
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
    !turn.lastCheckFailed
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
  stateCtx.state.turn = {
    modifiedBusinessFiles: [],
    updatedTodo: false,
    stopBlockedOnce: false,
    warnedUnplannedFiles: [],
    gitBaseline: captureGitWorktreeFingerprint(ws.repoRoot),
    lastCheckFailed: null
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
      const compactBody = compactTodoForModel(content);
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
        `[baby-agy:git-guard] Blocked destructive command (${guardHit}). Set BABY_AGY_BYPASS=1 if intentional.`
      );
    }
  } else if (fastCall && fastCall.op === "run_checks") {
    const { commands } = extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot);
    for (const cmd of commands) {
      const guardHit = commandHitsGitGuard(cmd, ws.repoRoot);
      if (guardHit) {
        return denyTool(
          `[baby-agy:git-guard] Blocked destructive run_checks command (${guardHit}). Set BABY_AGY_BYPASS=1 if intentional.`
        );
      }
    }
  } else if (fastCall && fastCall.op === "apply_edits") {
    const { verifyCmd } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    if (verifyCmd) {
      const guardHit = commandHitsGitGuard(verifyCmd, ws.repoRoot);
      if (guardHit) {
        return denyTool(
          `[baby-agy:git-guard] Blocked destructive verify command (${guardHit}). Set BABY_AGY_BYPASS=1 if intentional.`
        );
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
            `[baby-agy:bootstrap-gate] Missing todo.md; cannot edit ${relPath} -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB) (escape: BABY_AGY_BYPASS=1)`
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
        `[baby-agy:bootstrap-gate] Missing todo.md; cannot edit ${relPath} -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB) (escape: BABY_AGY_BYPASS=1)`
      );
    }
    if (toolName === "run_command") {
      const cmd = extractCommandLineArg(args);
      if (commandWritesBusinessFile(cmd, ws.repoRoot)) {
        return denyTool(
          `[baby-agy:bootstrap-gate] Missing todo.md; cannot write business code via shell -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB) (escape: BABY_AGY_BYPASS=1)`
        );
      }
    }
    if (fastCall && fastCall.op === "run_checks") {
      const { commands } = extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot);
      for (const cmd of commands) {
        if (commandWritesBusinessFile(cmd, ws.repoRoot)) {
          return denyTool(
            `[baby-agy:bootstrap-gate] Missing todo.md; cannot write business code via run_checks -> 1) spawn subagent to build docs/domains/*.md 2) create dual-zone todo.md (<=6KB) (escape: BABY_AGY_BYPASS=1)`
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
      }
      // Snapshot pre-edit checklist & clear pending todo locks
      const stateCtx = loadConversationState(payload, env);
      stateCtx.state.lastTodoChecklist = snapshotChecklist(parsed);
      stateCtx.state.todoFixPending = null;
      stateCtx.state.postCompactionNeedsSync = false;
      saveConversationState(stateCtx);
      return allowTool();
    }

    const existsOnDisk = Boolean(absTarget) && fs.existsSync(absTarget);
    const isNewFile = toolName === "write_file" && Boolean(absTarget) && !existsOnDisk;
    const blocked = checkBusinessWritePreconditions(relPath, parsed, payload, env, {
      isNewFile,
      existsOnDisk
    });
    if (blocked) return blocked;
    return allowTool();
  }

  // Mechanism 3 & 4 for agy-fast MCP calls (eager + lazy)
  if (fastCall) {
    if (fastCall.op === "apply_edits") {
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
        const blocked = checkBusinessWritePreconditions(relPath, parsed, payload, env, {
          todoUpdatedInBatch: touchesTodo,
          simulatedTodoParsed,
          isNewFile,
          existsOnDisk
        });
        if (blocked) return blocked;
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

  // Track failing/passing shell or verification commands for unexpectedStopDetection
  if (toolName === "run_command" || (fastCall && fastCall.op === "run_checks")) {
    const cmdLabel =
      toolName === "run_command"
        ? extractCommandLineArg(args).slice(0, 80)
        : extractAgyFastRunChecks(fastCall.fastArgs, payload, ws.repoRoot).commands.join(" ; ").slice(0, 80);
    const stateCtx = loadConversationState(payload, env);
    if (payload.error) {
      // POSIX grep/rg/diff return exit 1 for "no match", not a verification failure
      if (toolName === "run_command" && isUnixProbeExitOneCommand(cmdLabel)) {
        return emptyResponse();
      }
      stateCtx.state.turn.lastCheckFailed = {
        tool: toolName,
        cmd: cmdLabel,
        error: String(payload.error).slice(0, 140),
        at: Date.now()
      };
      saveConversationState(stateCtx);
    } else if (stateCtx.state.turn.lastCheckFailed && !(toolName === "run_command" && isUnixProbeExitOneCommand(cmdLabel))) {
      stateCtx.state.turn.lastCheckFailed = null;
      saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (fastCall && fastCall.op === "apply_edits" && payload.error) {
    const { verifyCmd } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    if (verifyCmd) {
      const stateCtx = loadConversationState(payload, env);
      stateCtx.state.turn.lastCheckFailed = {
        tool: toolName,
        cmd: verifyCmd.slice(0, 80),
        error: String(payload.error).slice(0, 140),
        at: Date.now()
      };
      saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (payload.error) {
    return emptyResponse();
  }

  // Track read files for enforceSeenLines + compaction <files> folding
  if (toolName === "read_file" || toolName === "view_file") {
    const rawTarget = extractFilePathArg(args);
    const absTarget = resolveToolPath(rawTarget, payload, ws.repoRoot);
    const relPath = toRepoRelativePath(absTarget, ws.repoRoot);
    if (relPath) {
      const stateCtx = loadConversationState(payload, env);
      const c1 = markSeenFile(stateCtx.state, relPath);
      const c2 = recordSessionFileAccess(stateCtx.state, relPath, "R");
      if (c1 || c2) saveConversationState(stateCtx);
    }
    return emptyResponse();
  }

  if (fastCall && (fastCall.op === "read_slices" || fastCall.op === "quick_outline")) {
    const readPaths = extractAgyFastReadPaths(fastCall.op, fastCall.fastArgs, payload, ws.repoRoot);
    if (readPaths.length > 0) {
      const stateCtx = loadConversationState(payload, env);
      let changed = false;
      for (const relPath of readPaths) {
        // Only actual code-body reads (read_slices) satisfy enforceSeenLines; quick_outline is outline-only
        if (fastCall.op === "read_slices" && markSeenFile(stateCtx.state, relPath)) changed = true;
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
    const { relPaths, verifyCmd } = inspectAgyFastApplyEdits(fastCall.fastArgs, payload, ws.repoRoot);
    const touchedTodo = relPaths.includes("todo.md");
    const businessFiles = relPaths.filter((p) => !isDocOnlyPath(p));
    const surface = detectSurface(payload, env);

    if (touchedTodo || relPaths.length > 0 || verifyCmd) {
      const stateCtx = loadConversationState(payload, env);
      const state = stateCtx.state;
      let changed = false;

      if (verifyCmd && state.turn.lastCheckFailed) {
        state.turn.lastCheckFailed = null;
        changed = true;
      }

      for (const relPath of relPaths) {
        if (relPath === "todo.md") continue;
        if (markSeenFile(state, relPath)) changed = true;
        if (recordSessionFileAccess(state, relPath, "W")) changed = true;
      }

      for (const relPath of businessFiles) {
        if (!state.turn.modifiedBusinessFiles.includes(relPath)) {
          if (state.turn.modifiedBusinessFiles.length < 50) {
            state.turn.modifiedBusinessFiles.push(relPath);
            changed = true;
          }
        }
      }

      let badge = null;
      if (touchedTodo) {
        const sync = syncTodoFromDisk(ws.todoPath, state, {
          markTurnUpdated: true,
          forceRead: true
        });
        state.turn.updatedTodo = true;
        changed = true;
        badge = sync.badge || { kind: "todo_updated", label: "Synced", at: Date.now() };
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
    const badge = sync.badge || { kind: "todo_updated", label: "Synced", at: Date.now() };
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
  if (markSeenFile(state, relPath)) writeChanged = true;
  if (recordSessionFileAccess(state, relPath, "W")) writeChanged = true;

  if (!isDocOnlyPath(relPath)) {
    if (!state.turn.modifiedBusinessFiles.includes(relPath)) {
      if (state.turn.modifiedBusinessFiles.length < 50) {
        state.turn.modifiedBusinessFiles.push(relPath);
        writeChanged = true;
      }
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
        lastCheckFailed: null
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

  // State 1: POST_COMPACTION & 95% pre-compaction flush O(1) incremental tail scan
  const scan = scanTranscriptForCompaction(payload, state, env);
  if (scan.dirty) {
    dirty = true;
  }
  if (scan.compactionDetected) {
    // Reset seenFiles on compaction so stale summary memory cannot bypass read-before-edit
    if (state.seenFiles && Object.keys(state.seenFiles).length > 0) {
      state.seenFiles = {};
      dirty = true;
    }
    if (ws.hasTodo) {
      state.postCompactionNeedsSync = true;
      dirty = true;
    }
  }

  // State 2B: Consume one-shot milestoneTransition immediately on the next PreInvocation
  // (works both within a multi-milestone turn and across turns, strictly once per transition)
  let consumedTransition = null;
  if (state.milestoneTransition) {
    consumedTransition = state.milestoneTransition;
    state.milestoneTransition = null;
    dirty = true;
  }

  if (dirty) {
    saveConversationState(stateCtx);
  }

  const transitionBadge = scan.compactionDetected
    ? { kind: "post_compaction", label: "Re-anchored", at: Date.now() }
    : scan.preCompactAlert
      ? { kind: "pre_compact_95", label: `Ctx ${scan.preCompactAlert.percent}% · Flush todo`, at: Date.now() }
      : consumedTransition
        ? {
            kind: "milestone_done",
            label: consumedTransition.stageAllDone ? "Stage Done" : "Milestone Done",
            at: Date.now()
          }
        : diskTodoSync.badge;

  recordActiveWorkspace(
    {
      repoRoot: ws.repoRoot,
      todoPath: ws.todoPath,
      hasTodo: ws.hasTodo,
      conversationId: payload.conversationId,
      surface,
      lastEvent: "PreInvocation",
      statusBadge: transitionBadge,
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

  if (scan.compactionDetected) {
    if (ws.hasTodo) {
      const { content, parsed } = ensureParsedTodo();
      if (content !== null) {
        const focus = buildPreDigestedHeader(parsed, { sessionFiles: state.sessionFiles });
        const compactBody = compactTodoForModel(content);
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
          `[baby-agy:post-compaction] Context compacted. Never trust summary details that conflict with todo.md; reconcile and update todo.md (tick completed [x], refresh atomic [ ], archive contracts to ${docsTarget}) before editing code:\n` +
            `${focus ? `${focus}\n\n` : ""}${compactBody}${optIn ? `\n\n${optIn}` : ""}`
        );
      }
    } else {
      messages.push(
        `[baby-agy:post-compaction] Context compacted and no todo.md exists yet: before editing business code, spawn a subagent to create docs/domains/*.md and a dual-zone todo.md (<=6KB).`
      );
    }
  }

  if (scan.preCompactAlert && ws.hasTodo) {
    const { parsed } = ensureParsedTodo();
    const activeDocs = resolveActiveDomainDocPaths(parsed);
    const docsTarget = activeDocs.length > 0 ? activeDocs.join(",") : "docs/domains/";
    const usedK = Math.round(scan.preCompactAlert.tokens / 1000);
    const winK = Math.round(scan.preCompactAlert.windowTokens / 1000);
    messages.push(
      `[baby-agy:pre-compact-95] Context at ${scan.preCompactAlert.percent}% (${usedK}K/${winK}K) — compaction imminent! Update todo.md now (tick completed [x], refresh pending [ ]) and archive key contracts/pitfalls to ${docsTarget} before context resets.`
    );
  }

  if (consumedTransition) {
    const doneSummary = consumedTransition.completed.join("; ");
    const { parsed } = ensureParsedTodo();
    const activeDocs = resolveActiveDomainDocPaths(parsed);
    const docsHint = activeDocs.length > 0 ? activeDocs.join(",") : "docs/domains/";
    const nextPart = consumedTransition.stageAllDone
      ? `All [ ] done -> tick Ledger [x] and replace OVERWRITE ZONE`
      : `NEXT: ${consumedTransition.nextPending}`;
    messages.push(
      `[baby-agy:milestone-transition] Done: ${doneSummary} | Docs: ${docsHint} | ${nextPart} (saved, safe to /compact)`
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
        eventKind: scan.compactionDetected ? "post_compaction" : "milestone_done",
        completedSummary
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
  if (!ws.active || !ws.hasTodo || isRepoIgnored(ws.repoRoot, env)) {
    return allowStop();
  }

  if (payload.terminationReason !== "NO_TOOL_CALL") {
    return allowStop();
  }

  const stateCtx = loadConversationState(payload, env);
  const state = stateCtx.state;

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
      const activeDocs = resolveActiveDomainDocPaths(parsedTodo);
      const docsTarget = activeDocs.length > 0 ? activeDocs.join(",") : "docs/domains/";
      const verifyStep = verifyCmd ? `run ${verifyCmd}` : "verify";

      return continueStop(
        `[baby-agy:milestone-closeout] Modified ${filesPreview} without updating todo.md -> 1) ${verifyStep} 2) archive contracts to ${docsTarget} 3) tick [x] (if stage complete, tick Ledger and replace OVERWRITE ZONE)`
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
