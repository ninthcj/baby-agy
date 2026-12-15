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
    softCompactWarned: false,
    preCompactWarned: false,
    preCompactNeedsFlush: false,
    relayExpectedModel: null,
    relayConsumed: false,
    supersededWarned: false,
    epoch: {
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
    },
    todoFixPending: null,
    postCompactionNeedsSync: false,
    warnedInactiveDomains: {},
    warnedSecretFiles: {},
    seenFiles: {},
    sessionFiles: {},
    lastActiveStageTitle: null,
    filesEditedSinceTodo: [],
    midRunNudgeSent: false,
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
      syntaxErrors: {}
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
    softCompactWarned: Boolean(raw.softCompactWarned),
    preCompactWarned: Boolean(raw.preCompactWarned),
    preCompactNeedsFlush: Boolean(raw.preCompactNeedsFlush),
    relayExpectedModel: typeof raw.relayExpectedModel === "string" && raw.relayExpectedModel ? raw.relayExpectedModel : null,
    relayConsumed: Boolean(raw.relayConsumed),
    supersededWarned: Boolean(raw.supersededWarned),
    epoch: {
      model: typeof raw.epoch?.model === "string" && raw.epoch.model ? raw.epoch.model : null,
      baseCtx: typeof raw.epoch?.baseCtx === "number" && raw.epoch.baseCtx >= 0 ? Math.trunc(raw.epoch.baseCtx) : 0,
      steps: typeof raw.epoch?.steps === "number" && raw.epoch.steps >= 0 ? Math.trunc(raw.epoch.steps) : 0,
      lastCtx: typeof raw.epoch?.lastCtx === "number" && raw.epoch.lastCtx >= 0 ? Math.trunc(raw.epoch.lastCtx) : 0,
      lastCacheRatio:
        typeof raw.epoch?.lastCacheRatio === "number" && Number.isFinite(raw.epoch.lastCacheRatio)
          ? raw.epoch.lastCacheRatio
          : null,
      deltaMax1: typeof raw.epoch?.deltaMax1 === "number" && raw.epoch.deltaMax1 >= 0 ? Math.trunc(raw.epoch.deltaMax1) : 0,
      deltaMax2: typeof raw.epoch?.deltaMax2 === "number" && raw.epoch.deltaMax2 >= 0 ? Math.trunc(raw.epoch.deltaMax2) : 0,
      deadDoneTokens: typeof raw.epoch?.deadDoneTokens === "number" && raw.epoch.deadDoneTokens >= 0 ? Math.trunc(raw.epoch.deadDoneTokens) : 0,
      deadStaleTokens: typeof raw.epoch?.deadStaleTokens === "number" && raw.epoch.deadStaleTokens >= 0 ? Math.trunc(raw.epoch.deadStaleTokens) : 0,
      deadNoiseTokens: typeof raw.epoch?.deadNoiseTokens === "number" && raw.epoch.deadNoiseTokens >= 0 ? Math.trunc(raw.epoch.deadNoiseTokens) : 0,
      ghostStops: typeof raw.epoch?.ghostStops === "number" && raw.epoch.ghostStops >= 0 ? Math.trunc(raw.epoch.ghostStops) : 0,
      amnesiaRereads: typeof raw.epoch?.amnesiaRereads === "number" && raw.epoch.amnesiaRereads >= 0 ? Math.trunc(raw.epoch.amnesiaRereads) : 0,
      sameFailStreak: typeof raw.epoch?.sameFailStreak === "number" && raw.epoch.sameFailStreak >= 0 ? Math.trunc(raw.epoch.sameFailStreak) : 0,
      lastFailSig: typeof raw.epoch?.lastFailSig === "string" && raw.epoch.lastFailSig ? raw.epoch.lastFailSig : null,
      fileReadCosts:
        raw.epoch?.fileReadCosts && typeof raw.epoch.fileReadCosts === "object"
          ? { ...raw.epoch.fileReadCosts }
          : {}
    },
    todoFixPending: typeof raw.todoFixPending === "string" && raw.todoFixPending ? raw.todoFixPending : null,
    postCompactionNeedsSync: Boolean(raw.postCompactionNeedsSync),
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
    midRunNudgeSent: Boolean(raw.midRunNudgeSent),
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
      syntaxErrors:
        raw.turn?.syntaxErrors && typeof raw.turn.syntaxErrors === "object" && !Array.isArray(raw.turn.syntaxErrors)
          ? { ...raw.turn.syntaxErrors }
          : {}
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
