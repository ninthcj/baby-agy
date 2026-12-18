import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE_FILENAME = ".baby_agy_state.json";
const MAX_STORED_CONVERSATIONS = 64;

/**
 * Resolve state file path:
 * 1. artifactDirectoryPath/scratch/.baby_agy_state.json
 * 2. PLUGIN_DATA/.baby_agy_state.json
 * 3. /tmp/baby-agy-state.json
 */
export function resolveStatePath(payload = {}, env = process.env) {
  if (payload.artifactDirectoryPath && typeof payload.artifactDirectoryPath === "string") {
    const trimmed = payload.artifactDirectoryPath.trim();
    if (trimmed) {
      return path.join(trimmed, "scratch", STATE_FILENAME);
    }
  }
  if (env?.PLUGIN_DATA && typeof env.PLUGIN_DATA === "string" && env.PLUGIN_DATA.trim()) {
    return path.join(env.PLUGIN_DATA.trim(), STATE_FILENAME);
  }
  return path.join(os.tmpdir(), "baby-agy-state.json");
}

export function getConversationKey(payload = {}) {
  const id = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  return id || "__default__";
}

export function createEmptyConversationState() {
  return {
    transcriptOffset: 0,
    transcriptInitialized: false,
    lastCompactionMarker: null,
    lastCompactionStep: null,
    lastInitialNumSteps: null,
    lastContextTokens: 0,
    observedContextWindow: null,
    recentStepDeltas: [],
    preCompactWarned: false,
    preCompactNeedsFlush: false,
    todoFixPending: null,
    postCompactionNeedsSync: false,
    pendingCompactionReanchor: false,
    userSpine: [],
    warnedInactiveDomains: {},
    warnedSecretFiles: {},
    seenFiles: {},
    sessionFiles: {},
    lastActiveStageTitle: null,
    filesEditedSinceTodo: [],
    editOpsSinceTodo: 0,
    midRunNudgeSent: false,
    recentFailures: [],
    deadEnds: [],
    fileHashHistory: {},
    todoStat: null,
    lastTodoChecklist: null,
    milestoneTransition: null,
    turn: {
      modifiedBusinessFiles: [],
      updatedTodo: false,
      stopBlockedOnce: false,
      warnedUnplannedFiles: [],
      gitBaseline: null,
      lastCheckFailed: null,
      verifiedAfterLastEdit: false,
      warnedTestRatchet: [],
      doomLoopAlert: null,
      syntaxErrors: {},
      docDriftIssues: []
    },
    updatedAt: Date.now()
  };
}

function normalizeTodoStat(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (typeof raw.mtimeMs !== "number" || typeof raw.size !== "number") return null;
  return { mtimeMs: raw.mtimeMs, size: raw.size };
}

function normalizeSeenFilesMap(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!k) continue;
    if (Array.isArray(v)) {
      const ranges = v
        .filter((r) => Array.isArray(r) && typeof r[0] === "number" && r[0] >= 1)
        .map((r) => {
          const start = Math.trunc(r[0]);
          const end = r[1] === null || r[1] === undefined ? null : Math.trunc(Number(r[1]));
          const atOffset = typeof r[2] === "number" && r[2] >= 0 ? Math.trunc(r[2]) : 0;
          const atMs = typeof r[3] === "number" && r[3] >= 0 ? Math.trunc(r[3]) : 0;
          return [start, end, atOffset, atMs];
        });
      if (ranges.length > 0) out[k] = ranges;
    } else if (typeof v === "number" && v > 0) {
      // Backwards compatibility with older file-level timestamp format
      out[k] = [[1, null, 0, v]];
    }
  }
  return out;
}

function normalizeUserSpine(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const text = typeof item.text === "string" ? item.text.trim() : "";
    if (!text) continue;
    const step = Number.isInteger(item.step) && item.step >= 0 ? item.step : null;
    out.push({ text, step });
  }
  return out.slice(-10);
}

function normalizeDeadEnds(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const sig = typeof item.sig === "string" ? item.sig.trim() : "";
    const cmd = typeof item.cmd === "string" ? item.cmd.trim() : "";
    const error = typeof item.error === "string" ? item.error.trim() : "";
    if (!sig || !error) continue;
    const files = Array.isArray(item.files)
      ? item.files.filter((f) => typeof f === "string" && f.length > 0).slice(-3)
      : [];
    const count =
      typeof item.count === "number" && Number.isFinite(item.count) && item.count >= 1
        ? Math.trunc(item.count)
        : 1;
    const at = typeof item.at === "number" && Number.isFinite(item.at) ? item.at : Date.now();
    out.push({ sig, cmd, error, files, count, at });
  }
  return out.slice(-6);
}

function normalizeConversationState(raw) {
  const base = createEmptyConversationState();
  if (!raw || typeof raw !== "object") return base;
  return {
    transcriptOffset: typeof raw.transcriptOffset === "number" && raw.transcriptOffset >= 0 ? raw.transcriptOffset : 0,
    transcriptInitialized: Boolean(raw.transcriptInitialized),
    lastCompactionMarker: typeof raw.lastCompactionMarker === "string" ? raw.lastCompactionMarker : null,
    lastCompactionStep: typeof raw.lastCompactionStep === "number" ? raw.lastCompactionStep : null,
    lastInitialNumSteps: typeof raw.lastInitialNumSteps === "number" ? raw.lastInitialNumSteps : null,
    lastContextTokens: typeof raw.lastContextTokens === "number" && raw.lastContextTokens >= 0 ? raw.lastContextTokens : 0,
    observedContextWindow:
      typeof raw.observedContextWindow === "number" && raw.observedContextWindow >= 64_000
        ? Math.trunc(raw.observedContextWindow)
        : null,
    recentStepDeltas: Array.isArray(raw.recentStepDeltas)
      ? raw.recentStepDeltas.filter((n) => typeof n === "number" && Number.isFinite(n) && n > 0).slice(-3)
      : [],
    preCompactWarned: Boolean(raw.preCompactWarned),
    preCompactNeedsFlush: Boolean(raw.preCompactNeedsFlush),
    todoFixPending: typeof raw.todoFixPending === "string" && raw.todoFixPending ? raw.todoFixPending : null,
    postCompactionNeedsSync: Boolean(raw.postCompactionNeedsSync),
    pendingCompactionReanchor: Boolean(raw.pendingCompactionReanchor),
    userSpine: normalizeUserSpine(raw.userSpine),
    warnedInactiveDomains:
      raw.warnedInactiveDomains && typeof raw.warnedInactiveDomains === "object"
        ? { ...raw.warnedInactiveDomains }
        : {},
    warnedSecretFiles:
      raw.warnedSecretFiles && typeof raw.warnedSecretFiles === "object"
        ? { ...raw.warnedSecretFiles }
        : {},
    seenFiles: normalizeSeenFilesMap(raw.seenFiles),
    sessionFiles:
      raw.sessionFiles && typeof raw.sessionFiles === "object"
        ? { ...raw.sessionFiles }
        : {},
    lastActiveStageTitle:
      typeof raw.lastActiveStageTitle === "string" && raw.lastActiveStageTitle
        ? raw.lastActiveStageTitle
        : null,
    filesEditedSinceTodo: Array.isArray(raw.filesEditedSinceTodo)
      ? raw.filesEditedSinceTodo.filter((p) => typeof p === "string" && p.length > 0)
      : [],
    editOpsSinceTodo:
      typeof raw.editOpsSinceTodo === "number" && Number.isFinite(raw.editOpsSinceTodo) && raw.editOpsSinceTodo >= 0
        ? Math.trunc(raw.editOpsSinceTodo)
        : 0,
    midRunNudgeSent: Boolean(raw.midRunNudgeSent),
    recentFailures: Array.isArray(raw.recentFailures)
      ? raw.recentFailures.filter((s) => typeof s === "string").slice(-6)
      : Array.isArray(raw.turn?.recentFailures)
        ? raw.turn.recentFailures.filter((s) => typeof s === "string").slice(-6)
        : [],
    deadEnds: normalizeDeadEnds(raw.deadEnds),
    fileHashHistory:
      raw.fileHashHistory && typeof raw.fileHashHistory === "object" && !Array.isArray(raw.fileHashHistory)
        ? Object.fromEntries(
            Object.entries(raw.fileHashHistory)
              .filter(([k, v]) => k && Array.isArray(v))
              .slice(-20)
              .map(([k, v]) => [k, v.filter((h) => typeof h === "string").slice(-4)])
          )
        : {},
    todoStat: normalizeTodoStat(raw.todoStat),
    lastTodoChecklist: Array.isArray(raw.lastTodoChecklist) ? raw.lastTodoChecklist : null,
    milestoneTransition:
      raw.milestoneTransition && typeof raw.milestoneTransition === "object"
        ? { ...raw.milestoneTransition }
        : null,
    turn: {
      modifiedBusinessFiles: Array.isArray(raw.turn?.modifiedBusinessFiles)
        ? [...raw.turn.modifiedBusinessFiles]
        : [],
      updatedTodo: Boolean(raw.turn?.updatedTodo),
      stopBlockedOnce: Boolean(raw.turn?.stopBlockedOnce),
      warnedUnplannedFiles: Array.isArray(raw.turn?.warnedUnplannedFiles)
        ? [...raw.turn.warnedUnplannedFiles]
        : [],
      gitBaseline:
        raw.turn?.gitBaseline && typeof raw.turn.gitBaseline === "object"
          ? { ...raw.turn.gitBaseline }
          : null,
      lastCheckFailed:
        raw.turn?.lastCheckFailed && typeof raw.turn.lastCheckFailed === "object"
          ? { ...raw.turn.lastCheckFailed }
          : null,
      verifiedAfterLastEdit: Boolean(raw.turn?.verifiedAfterLastEdit),
      warnedTestRatchet: Array.isArray(raw.turn?.warnedTestRatchet)
        ? raw.turn.warnedTestRatchet.filter((p) => typeof p === "string" && p.length > 0)
        : [],
      doomLoopAlert: typeof raw.turn?.doomLoopAlert === "string" && raw.turn.doomLoopAlert ? raw.turn.doomLoopAlert : null,
      syntaxErrors:
        raw.turn?.syntaxErrors && typeof raw.turn.syntaxErrors === "object" && !Array.isArray(raw.turn.syntaxErrors)
          ? { ...raw.turn.syntaxErrors }
          : {},
      docDriftIssues: Array.isArray(raw.turn?.docDriftIssues)
        ? raw.turn.docDriftIssues
            .filter((d) => d && typeof d.doc === "string" && typeof d.brokenPath === "string")
            .slice(0, 8)
        : []
    },
    updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : Date.now()
  };
}

function readStoreFile(statePath) {
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.conversations && typeof parsed.conversations === "object") {
      return parsed;
    }
  } catch {
    // Missing or corrupted file -> start clean
  }
  return { version: 1, conversations: {} };
}

function writeStoreFileAtomic(statePath, store) {
  const dir = path.dirname(statePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${statePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(store), "utf8");
  fs.renameSync(tmpPath, statePath);
}

function pruneOldConversations(store) {
  const entries = Object.entries(store.conversations || {});
  if (entries.length <= MAX_STORED_CONVERSATIONS) return;
  entries.sort((a, b) => (b[1]?.updatedAt || 0) - (a[1]?.updatedAt || 0));
  store.conversations = Object.fromEntries(entries.slice(0, MAX_STORED_CONVERSATIONS));
}

/**
 * Load isolated conversation state.
 */
export function loadConversationState(payload = {}, env = process.env) {
  const statePath = resolveStatePath(payload, env);
  const convKey = getConversationKey(payload);
  const store = readStoreFile(statePath);
  const state = normalizeConversationState(store.conversations[convKey]);
  return { statePath, convKey, store, state };
}

/**
 * Persist isolated conversation state atomically.
 */
export function saveConversationState(ctx) {
  const { statePath, convKey, store, state } = ctx;
  state.updatedAt = Date.now();
  store.version = 1;
  store.conversations[convKey] = state;
  pruneOldConversations(store);
  try {
    writeStoreFileAtomic(statePath, store);
  } catch {
    // Never crash a hook on state write failure
  }
}
