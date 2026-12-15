import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizePathInput } from "./protocol.mjs";
import { resolveBridgePath, readWorkspaceBridge } from "./workspace-bridge.mjs";
import { resolveBrainDir, readPreferences } from "./ledger.mjs";
import { isRelayEnabled } from "./context-health.mjs";
import { readGitDiffStat, readWipCheckpoint, resolveRepoWipCheckpointPath } from "./wip-checkpoint.mjs";

const RELAY_TTL_MS = 24 * 60 * 60 * 1000; // Auto-prune relay receipts older than 24h
const MAX_RELAYS = 32;
const LS_TIMEOUT_MS = 4000;
const RELAY_TAG_RE = /\[relay:(rly-[a-z0-9]+)\]/i;

export function resolveRelayStatePath(env = process.env) {
  return path.join(path.dirname(resolveBridgePath(env)), "relay_state.json");
}

function normalizeRepoKey(repoRoot) {
  if (!repoRoot || typeof repoRoot !== "string") return "";
  const resolved = path.resolve(repoRoot);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function readRelayState(env = process.env) {
  const filePath = resolveRelayStatePath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object") {
      return {
        version: 1,
        leases: parsed.leases && typeof parsed.leases === "object" ? parsed.leases : {},
        relays: parsed.relays && typeof parsed.relays === "object" ? parsed.relays : {}
      };
    }
  } catch {
    // Missing or invalid
  }
  return { version: 1, leases: {}, relays: {} };
}

function writeRelayStateAtomic(store, env = process.env) {
  const filePath = resolveRelayStatePath(env);
  const now = Date.now();
  const prunedRelays = {};
  const entries = Object.entries(store.relays || {})
    .filter(([, r]) => r && typeof r.createdAt === "number" && now - r.createdAt <= RELAY_TTL_MS)
    .sort((a, b) => (b[1].createdAt || 0) - (a[1].createdAt || 0))
    .slice(0, MAX_RELAYS);
  for (const [k, v] of entries) prunedRelays[k] = v;

  const payload = {
    version: 1,
    leases: store.leases || {},
    relays: prunedRelays
  };

  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * Check whether `conversationId` has been superseded by a newer Relay owner for `repoRoot`.
 */
export function checkRepoLeaseSuperseded(repoRoot, conversationId, env = process.env) {
  if (!repoRoot || !conversationId) return null;
  if (!isRelayEnabled(readPreferences(env), env)) return null;
  const store = readRelayState(env);
  const lease = store.leases[normalizeRepoKey(repoRoot)];
  if (!lease || lease.ownerConversationId === conversationId) return null;
  const sup = lease.superseded?.[conversationId];
  return sup ? { ...sup, ownerConversationId: lease.ownerConversationId } : null;
}

/**
 * Reclaim repo write ownership for `conversationId` (used on 1-shot retry escape hatch).
 */
export function reclaimRepoLease(repoRoot, conversationId, env = process.env) {
  if (!repoRoot || !conversationId) return false;
  const store = readRelayState(env);
  const key = normalizeRepoKey(repoRoot);
  const lease = store.leases[key];
  if (!lease) return false;
  lease.ownerConversationId = conversationId;
  if (lease.superseded && lease.superseded[conversationId]) {
    delete lease.superseded[conversationId];
  }
  writeRelayStateAtomic(store, env);
  return true;
}

export function setRepoLease(repoRoot, newConversationId, oldConversationId, title, env = process.env) {
  if (!repoRoot || !newConversationId) return;
  const store = readRelayState(env);
  const key = normalizeRepoKey(repoRoot);
  const existing = store.leases[key] || { ownerConversationId: newConversationId, superseded: {} };
  const superseded = { ...(existing.superseded || {}) };
  if (oldConversationId && oldConversationId !== newConversationId) {
    superseded[oldConversationId] = {
      by: newConversationId,
      title: String(title || "Relay session").slice(0, 80),
      at: Date.now()
    };
  }
  delete superseded[newConversationId];
  store.leases[key] = {
    ownerConversationId: newConversationId,
    superseded
  };
  writeRelayStateAtomic(store, env);
}

/**
 * Create a pending relay receipt BEFORE calling CreateConversation so zero race exists
 * even if the new session's SessionStart fires before the HTTP response returns.
 */
export function createPendingRelay(
  {
    repoRoot,
    sourceConversationId,
    expectedModel = null,
    sourceWipPath = null,
    sourceTranscriptPath = null,
    title = ""
  },
  env = process.env
) {
  const relayId = `rly-${crypto.randomBytes(4).toString("hex")}`;
  const store = readRelayState(env);
  store.relays[relayId] = {
    relayId,
    repoRoot: path.resolve(repoRoot),
    sourceConversationId: String(sourceConversationId || ""),
    targetConversationId: null,
    expectedModel: expectedModel ? String(expectedModel) : null,
    sourceWipPath: sourceWipPath || null,
    sourceTranscriptPath: sourceTranscriptPath || null,
    title: String(title || "").slice(0, 100),
    consumed: false,
    createdAt: Date.now()
  };
  writeRelayStateAtomic(store, env);
  return store.relays[relayId];
}

export function attachRelayTarget(relayId, targetConversationId, env = process.env) {
  if (!relayId || !targetConversationId) return null;
  const store = readRelayState(env);
  if (!store.relays[relayId]) return null;
  store.relays[relayId].targetConversationId = String(targetConversationId);
  writeRelayStateAtomic(store, env);
  return store.relays[relayId];
}

/**
 * Scan the start of a new conversation's transcript for `[relay:<relayId>]`.
 */
export function extractRelayIdFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  try {
    const fd = fs.openSync(transcriptPath, "r");
    try {
      const buf = Buffer.allocUnsafe(16 * 1024);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n <= 0) return null;
      const m = RELAY_TAG_RE.exec(buf.subarray(0, n).toString("utf8"));
      return m ? m[1] : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

/**
 * Atomically find and consume an unconsumed relay receipt for the newly started session.
 */
export function consumePendingRelay({ conversationId, relayId = null, repoRoot = null }, env = process.env) {
  const store = readRelayState(env);
  let matchedKey = null;

  if (relayId && store.relays[relayId] && !store.relays[relayId].consumed) {
    matchedKey = relayId;
  } else if (conversationId) {
    for (const [k, r] of Object.entries(store.relays || {})) {
      if (r && !r.consumed && r.targetConversationId === conversationId) {
        matchedKey = k;
        break;
      }
    }
  }

  if (!matchedKey) return null;
  const rec = store.relays[matchedKey];
  if (repoRoot && rec.repoRoot && normalizeRepoKey(repoRoot) !== normalizeRepoKey(rec.repoRoot)) {
    return null;
  }

  rec.consumed = true;
  if (conversationId && !rec.targetConversationId) {
    rec.targetConversationId = conversationId;
  }
  rec.consumedAt = Date.now();
  writeRelayStateAtomic(store, env);
  return rec;
}

function getLsCredentials(env = process.env) {
  const addr = String(env?.ANTIGRAVITY_LS_ADDRESS || "").trim();
  const csrf = String(env?.ANTIGRAVITY_CSRF_TOKEN || "").trim();
  return addr && csrf ? { addr, csrf } : null;
}

async function callConversationService(method, body, env = process.env, fetchImpl = globalThis.fetch) {
  const creds = getLsCredentials(env);
  if (!creds) {
    return { ok: false, status: 503, error: "Antigravity ConversationService credentials unavailable" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, status: 500, error: "fetch API unavailable in this Node runtime" };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LS_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`http://${creds.addr}/product.v1.ConversationService/${method}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": creds.csrf
      },
      body: JSON.stringify(body || {}),
      signal: controller.signal
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = null;
    }
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: json?.message || text.slice(0, 180) || `HTTP ${res.status}`
      };
    }
    return { ok: true, data: json || {} };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      error: err?.name === "AbortError" ? "ConversationService request timed out" : `ConversationService error: ${err?.message || "unknown"}`
    };
  } finally {
    clearTimeout(timer);
  }
}

function buildNextRelayTitle(oldTitle) {
  const base = String(oldTitle || "Baby AGY Session").trim();
  const m = /^(.*?)\s*\(Relay #(\d+)\)\s*$/i.exec(base);
  if (m) {
    return `${m[1].trim()} (Relay #${Number.parseInt(m[2], 10) + 1})`;
  }
  return `${base.slice(0, 70)} (Relay #2)`;
}

function readLatestModelFromTranscript(transcriptPath) {
  if (!transcriptPath || typeof transcriptPath !== "string") return null;
  try {
    const st = fs.statSync(transcriptPath);
    if (!st.isFile() || st.size === 0) return null;
    const len = Math.min(st.size, 64 * 1024);
    const fd = fs.openSync(transcriptPath, "r");
    let chunk = "";
    try {
      const buf = Buffer.allocUnsafe(len);
      const n = fs.readSync(fd, buf, 0, len, st.size - len);
      chunk = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = chunk.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      const l = lines[i].trim();
      if (!l) continue;
      try {
        const o = JSON.parse(l);
        if (o?.type === "PLANNER_RESPONSE" && typeof o.model === "string" && o.model.trim()) {
          return o.model.trim();
        }
      } catch {
        // skip
      }
    }
  } catch {
    // ignore
  }
  return null;
}

/**
 * Preflight check before Sidecar executes a controlled same-model Relay.
 */
export async function preflightRelay(
  { repoRoot, conversationId = null } = {},
  env = process.env,
  fetchImpl = globalThis.fetch
) {
  const prefs = readPreferences(env);
  if (!isRelayEnabled(prefs, env)) {
    return { ok: true, enabled: false, available: false, reason: "Relay is disabled in preferences / env" };
  }

  const bridge = readWorkspaceBridge(env);
  const targetRepo =
    normalizePathInput(repoRoot) ||
    (bridge.active?.repoRoot ? path.resolve(bridge.active.repoRoot) : null);
  if (!targetRepo) {
    return { ok: false, status: 400, error: "Invalid repository path" };
  }

  const sourceConvId =
    String(conversationId || "").trim() ||
    (bridge.active?.repoRoot && normalizeRepoKey(bridge.active.repoRoot) === normalizeRepoKey(targetRepo)
      ? bridge.active.conversationId
      : "") ||
    "";

  const brainDir = resolveBrainDir(env);
  const wipPath = resolveRepoWipCheckpointPath(targetRepo, bridge, brainDir);
  const wipCheckpoint = wipPath ? readWipCheckpoint(wipPath) : null;
  const sourceTranscriptPath = sourceConvId
    ? path.join(brainDir, sourceConvId, ".system_generated", "logs", "transcript.jsonl")
    : null;

  const detectedModel =
    (bridge.active?.repoRoot && normalizeRepoKey(bridge.active.repoRoot) === normalizeRepoKey(targetRepo)
      ? bridge.active.lastModel
      : null) ||
    readLatestModelFromTranscript(sourceTranscriptPath) ||
    null;

  const creds = getLsCredentials(env);
  let lsAvailable = Boolean(creds);
  let runState = null;
  let projectId = env?.ANTIGRAVITY_PROJECT_ID || null;
  let environmentId = null;
  let groupId = null;
  let title = path.basename(targetRepo) || "Baby AGY";
  let lsError = null;

  if (creds && sourceConvId) {
    const metaRes = await callConversationService("GetConversation", { conversationId: sourceConvId }, env, fetchImpl);
    if (metaRes.ok && metaRes.data) {
      const conv = metaRes.data.conversation || metaRes.data;
      runState = conv?.state?.runState || null;
      projectId = conv?.metadata?.projectId || projectId;
      environmentId = conv?.metadata?.environmentId || null;
      groupId = conv?.annotations?.conversationGroupId || null;
      title = conv?.annotations?.title || conv?.state?.summary?.slice(0, 60) || title;
    } else {
      lsAvailable = false;
      lsError = metaRes.error || "GetConversation failed";
    }
  }

  const isRunning = runState === "RUN_STATE_RUNNING";
  const warnings = [];
  if (!lsAvailable) warnings.push("ConversationService unavailable — falls back to Copy Handoff");
  if (isRunning) warnings.push("Source conversation is still running; wait until idle before relaying");
  if (!detectedModel) warnings.push("Exact model ID not yet observed; Draft mode recommended to avoid flash downgrade");

  return {
    ok: true,
    enabled: true,
    available: lsAvailable && Boolean(sourceConvId),
    lsAvailable,
    lsError,
    repoRoot: targetRepo,
    sourceConversationId: sourceConvId || null,
    projectId,
    environmentId,
    groupId,
    title,
    nextTitle: buildNextRelayTitle(title),
    model: detectedModel,
    runState,
    isRunning,
    hasWipCheckpoint: Boolean(wipCheckpoint?.text),
    gitDirty: Boolean(readGitDiffStat(targetRepo)),
    warnings
  };
}

/**
 * Execute controlled same-model Relay via official ConversationService/CreateConversation.
 * Default mode is "draft" (zero runaway risk, zero silent flash downgrade).
 */
export async function executeRelay(
  {
    repoRoot,
    sourceConversationId = null,
    model = null,
    mode = "draft",
    archiveOld = false,
    force = false
  } = {},
  env = process.env,
  fetchImpl = globalThis.fetch
) {
  const pre = await preflightRelay({ repoRoot, conversationId: sourceConversationId }, env, fetchImpl);
  if (!pre.ok) return pre;
  if (!pre.enabled) {
    return { ok: false, status: 403, error: "Relay is disabled" };
  }
  if (!pre.lsAvailable) {
    return { ok: false, status: 503, error: pre.lsError || "ConversationService unavailable; use Copy Handoff" };
  }
  if (pre.isRunning && !force) {
    return { ok: false, status: 409, error: "Source conversation is currently running; wait until idle or retry with force" };
  }

  const chosenModel = String(model || pre.model || "").trim() || null;
  // Never blindly auto-start without a confirmed model ID (prevents silent fallback to flash)
  const effectiveMode = mode === "start" && chosenModel ? "start" : "draft";
  const bridge = readWorkspaceBridge(env);
  const brainDir = resolveBrainDir(env);
  const sourceWipPath = resolveRepoWipCheckpointPath(pre.repoRoot, bridge, brainDir);
  const sourceTranscriptPath = pre.sourceConversationId
    ? path.join(brainDir, pre.sourceConversationId, ".system_generated", "logs", "transcript.jsonl")
    : null;

  // Step 1: Pre-write relay receipt BEFORE CreateConversation (eliminates SessionStart race)
  const receipt = createPendingRelay(
    {
      repoRoot: pre.repoRoot,
      sourceConversationId: pre.sourceConversationId,
      expectedModel: chosenModel,
      sourceWipPath,
      sourceTranscriptPath,
      title: pre.nextTitle
    },
    env
  );

  // Step 2: Create fresh conversation with exact projectId, environmentId, and model
  const createBody = {
    title: pre.nextTitle,
    tags: ["baby-agy-relay"]
  };
  if (pre.projectId) createBody.projectId = pre.projectId;
  if (pre.projectId && pre.environmentId) createBody.environmentId = pre.environmentId;
  if (chosenModel) createBody.model = chosenModel;
  if (effectiveMode === "start") {
    createBody.prompt = [{ text: `Resume Baby AGY relay [relay:${receipt.relayId}].` }];
  }

  const createRes = await callConversationService("CreateConversation", createBody, env, fetchImpl);
  if (!createRes.ok) {
    return { ok: false, status: createRes.status || 502, error: `CreateConversation failed: ${createRes.error}` };
  }

  const created = createRes.data?.conversation || createRes.data || {};
  const newConversationId = created.id || created.conversationId || null;
  if (!newConversationId) {
    return { ok: false, status: 502, error: "CreateConversation returned no conversation ID" };
  }

  // Step 3: Bind targetConversationId + transfer Repo Owner Lease
  attachRelayTarget(receipt.relayId, newConversationId, env);
  setRepoLease(pre.repoRoot, newConversationId, pre.sourceConversationId, pre.nextTitle, env);

  // Step 4: Group old & new conversations together (best-effort)
  const groupId = pre.groupId || `baby-agy-${crypto.randomBytes(4).toString("hex")}`;
  await callConversationService(
    "UpdateConversation",
    { conversationId: newConversationId, annotations: { conversationGroupId: groupId } },
    env,
    fetchImpl
  );
  if (pre.sourceConversationId) {
    const oldAnnotations = { conversationGroupId: groupId };
    if (archiveOld) oldAnnotations.archived = true;
    await callConversationService(
      "UpdateConversation",
      { conversationId: pre.sourceConversationId, annotations: oldAnnotations },
      env,
      fetchImpl
    );
  }

  return {
    ok: true,
    relayId: receipt.relayId,
    newConversationId,
    sourceConversationId: pre.sourceConversationId,
    title: pre.nextTitle,
    groupId,
    mode: effectiveMode,
    modelRequested: chosenModel
  };
}
