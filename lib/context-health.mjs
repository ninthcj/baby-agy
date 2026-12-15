import fs from "node:fs";
import path from "node:path";
import { resolveBridgePath } from "./workspace-bridge.mjs";

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 512_000;
export const DEFAULT_SOFT_COMPACT_RATIO = 0.80; // User-defined 80% decision-band entry
export const DEFAULT_HARD_FALLBACK_RATIO = 0.95; // Fallback hard limit when < 2 delta samples exist
export const RESET_COMPACT_RATIO = 0.75; // Structural drop reset line
const MAX_CEILING_SAMPLES = 8; // Recent passive CHECKPOINT window for online self-calibration
const FLUSH_RESERVE_STEPS = 2; // Protocol constant: 1 flush write step + 1 closeout/relay step

function parsePositiveNumber(raw, fallback) {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function resolveModelCeilingsPath(env = process.env) {
  return path.join(path.dirname(resolveBridgePath(env)), "model_ceilings.json");
}

function readCeilingsStore(env = process.env) {
  const filePath = resolveModelCeilingsPath(env);
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && parsed.models && typeof parsed.models === "object") {
      return parsed;
    }
  } catch {
    // Missing or invalid
  }
  return { version: 1, models: {} };
}

function writeCeilingsStore(store, env = process.env) {
  const filePath = resolveModelCeilingsPath(env);
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
  } catch {
    // Never break hooks on telemetry write failure
  }
}

/**
 * Online interval-intersection calibration of host auto-compaction ceiling per model.
 * - Normal PLANNER_RESPONSE updates lower bound (`maxNormalCtx`).
 * - Passive CHECKPOINT (excluding manual `/compact`) updates upper bound (`autoCheckpoints`).
 */
export function recordModelCeilingSample(
  { model, tokens, isPassiveCheckpoint = false, checkpointOutTokens = 0 } = {},
  env = process.env
) {
  const modelKey = typeof model === "string" ? model.trim() : "";
  if (!modelKey || typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) {
    return null;
  }

  const store = readCeilingsStore(env);
  const cur = store.models[modelKey] || {
    maxNormalCtx: 0,
    autoCheckpoints: [],
    cpOutEwma: 0,
    updatedAt: 0
  };

  let changed = false;
  if (isPassiveCheckpoint) {
    // Only accept realistic passive checkpoints (>= 100K and >= 80% of maxNormalCtx)
    if (tokens >= 100_000 && (cur.maxNormalCtx === 0 || tokens >= cur.maxNormalCtx * 0.8)) {
      const nextList = [...(Array.isArray(cur.autoCheckpoints) ? cur.autoCheckpoints : []), Math.trunc(tokens)].slice(
        -MAX_CEILING_SAMPLES
      );
      cur.autoCheckpoints = nextList;
      if (typeof checkpointOutTokens === "number" && checkpointOutTokens > 0) {
        cur.cpOutEwma = cur.cpOutEwma > 0 ? Math.round(cur.cpOutEwma * 0.7 + checkpointOutTokens * 0.3) : Math.trunc(checkpointOutTokens);
      }
      changed = true;
    }
  } else if (tokens > (cur.maxNormalCtx || 0)) {
    cur.maxNormalCtx = Math.trunc(tokens);
    changed = true;
  }

  if (changed) {
    cur.updatedAt = Date.now();
    store.models[modelKey] = cur;
    writeCeilingsStore(store, env);
  }
  return cur;
}

/**
 * Resolve effective context ceiling for a model:
 * 1) Explicit `BABY_AGY_CONTEXT_WINDOW_TOKENS` env override always wins
 * 2) Online self-calibrated passive CHECKPOINT minimum (verified >= maxNormalCtx)
 * 3) Default 512K AGY window
 */
export function resolveEffectiveCeiling(model, env = process.env) {
  const envOverride = Number(env?.BABY_AGY_CONTEXT_WINDOW_TOKENS);
  if (Number.isFinite(envOverride) && envOverride > 0) {
    return { ceilingTokens: Math.trunc(envOverride), calibrated: false, source: "env" };
  }

  const modelKey = typeof model === "string" ? model.trim() : "";
  if (modelKey) {
    const store = readCeilingsStore(env);
    const entry = store.models[modelKey];
    const cps = Array.isArray(entry?.autoCheckpoints) ? entry.autoCheckpoints.filter((n) => n >= 100_000) : [];
    if (cps.length > 0) {
      const minCp = Math.min(...cps);
      const lower = typeof entry.maxNormalCtx === "number" ? entry.maxNormalCtx : 0;
      const effective = Math.max(minCp, lower);
      return { ceilingTokens: effective, calibrated: true, source: "calibrated", sampleCount: cps.length };
    }
  }

  return { ceilingTokens: DEFAULT_CONTEXT_WINDOW_TOKENS, calibrated: false, source: "default" };
}

export function isCompactGuidanceEnabled(prefs = null, env = process.env) {
  const raw = String(env?.BABY_AGY_COMPACT_POLICY || "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "disabled") return false;
  if (prefs && prefs.compactGuidance === false) return false;
  return true;
}

export function isRelayEnabled(prefs = null, env = process.env) {
  const raw = String(env?.BABY_AGY_RELAY || "").trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false" || raw === "disabled") return false;
  if (prefs && prefs.relayEnabled === false) return false;
  return true;
}

/**
 * Compute O(1) model-agnostic context health snapshot shared by Hooks and the 0-token Sidecar Fuel Gauge.
 * Combines:
 * - User's 80% decision-band entry (default 0.80, configurable via BABY_AGY_SOFT_COMPACT_RATIO)
 * - Self-calibrated ceiling + distribution-free heavy-tail crash buffer (deltaMax2 + 2 * avgDelta)
 * - Dead-token noise ratio (completed tasks + overwritten stale reads + check/truncated noise)
 * - Cold-cache arbitrage (cacheRatio < 0.5)
 * - Closed-loop degradation canaries (ghostStops >= 1, amnesiaRereads >= 2, sameFailStreak >= 2 & deadRatio > 0.5)
 */
export function evaluateContextHealth(epoch = {}, env = process.env) {
  const model = typeof epoch.model === "string" && epoch.model ? epoch.model : null;
  const { ceilingTokens, calibrated, source } = resolveEffectiveCeiling(model, env);
  const softRatio = parsePositiveNumber(env?.BABY_AGY_SOFT_COMPACT_RATIO, DEFAULT_SOFT_COMPACT_RATIO);
  const hardFallbackRatio = parsePositiveNumber(env?.BABY_AGY_FLUSH_RATIO, DEFAULT_HARD_FALLBACK_RATIO);
  const effectiveSoft = Math.min(softRatio, hardFallbackRatio);

  const tokens = typeof epoch.lastCtx === "number" && epoch.lastCtx > 0 ? Math.trunc(epoch.lastCtx) : 0;
  const baseCtx =
    typeof epoch.baseCtx === "number" && epoch.baseCtx > 0
      ? Math.min(Math.trunc(epoch.baseCtx), tokens || Math.trunc(epoch.baseCtx))
      : 0;
  const steps = typeof epoch.steps === "number" && epoch.steps > 0 ? Math.trunc(epoch.steps) : 0;
  const dynamicTokens = Math.max(0, tokens - baseCtx);
  const avgDelta = steps > 0 ? Math.round(dynamicTokens / steps) : 0;

  const deltaMax1 = typeof epoch.deltaMax1 === "number" && epoch.deltaMax1 > 0 ? Math.trunc(epoch.deltaMax1) : 0;
  const deltaMax2 = typeof epoch.deltaMax2 === "number" && epoch.deltaMax2 > 0 ? Math.trunc(epoch.deltaMax2) : 0;
  const tailSpike = deltaMax2 > 0 ? deltaMax2 : deltaMax1;

  // Heavy-tail survival buffer (deltaMax2 + 2 * avgDelta); falls back to 95% when < 2 positive delta samples
  const hasTailModel = deltaMax2 > 0 && avgDelta > 0;
  const rawTailBuffer = hasTailModel ? tailSpike + FLUSH_RESERVE_STEPS * avgDelta : 0;
  // Cap dynamic buffer at 20% of ceiling (never drops below the 80% decision band)
  const maxBuffer = Math.round(ceilingTokens * Math.max(0.05, 1 - effectiveSoft));
  const heavyTailBuffer = hasTailModel
    ? Math.min(rawTailBuffer, maxBuffer)
    : Math.round(ceilingTokens * (1 - hardFallbackRatio));

  const hardTriggerTokens = Math.max(
    Math.round(ceilingTokens * effectiveSoft),
    ceilingTokens - heavyTailBuffer
  );
  const softTriggerTokens = Math.round(ceilingTokens * effectiveSoft);

  const ratio = ceilingTokens > 0 ? tokens / ceilingTokens : 0;
  const percent = Math.round(ratio * 100);

  const deadRaw =
    (epoch.deadDoneTokens || 0) + (epoch.deadStaleTokens || 0) + (epoch.deadNoiseTokens || 0);
  const deadTokens = Math.min(dynamicTokens, Math.max(0, Math.trunc(deadRaw)));
  const deadRatio = dynamicTokens > 0 ? Number((deadTokens / dynamicTokens).toFixed(3)) : 0;

  const cacheRatio =
    typeof epoch.lastCacheRatio === "number" && Number.isFinite(epoch.lastCacheRatio)
      ? Number(epoch.lastCacheRatio.toFixed(3))
      : null;
  const coldCacheArbitrage = cacheRatio !== null && tokens > 0 && cacheRatio < 0.5 && deadTokens > 0;

  const ghostStops = epoch.ghostStops || 0;
  const amnesiaRereads = epoch.amnesiaRereads || 0;
  const sameFailStreak = epoch.sameFailStreak || 0;

  const canaries = [];
  if (ghostStops >= 1) canaries.push(`ghost-stop(${ghostStops})`);
  if (amnesiaRereads >= 2) canaries.push(`amnesia-reread(${amnesiaRereads})`);
  if (sameFailStreak >= 2 && deadRatio > 0.5) canaries.push(`fail-loop(${sameFailStreak})`);
  const rotDegraded = canaries.length > 0 && (baseCtx === 0 || tokens > baseCtx);

  const atHardLimit = tokens > 0 && (tokens >= hardTriggerTokens || ratio >= hardFallbackRatio);
  const inDecisionBand = tokens > 0 && tokens >= softTriggerTokens && !atHardLimit;

  let status = "green";
  if (atHardLimit) status = "hard";
  else if (rotDegraded) status = "degraded";
  else if (inDecisionBand) status = "soft";

  return {
    status,
    model,
    tokens,
    baseCtx,
    ceilingTokens,
    calibrated,
    ceilingSource: source,
    ratio: Number(ratio.toFixed(4)),
    percent,
    softTriggerTokens,
    hardTriggerTokens,
    heavyTailBuffer,
    hasTailModel,
    avgDelta,
    deltaMax2,
    deadTokens,
    deadRatio,
    cacheRatio,
    coldCacheArbitrage,
    canaries,
    rotDegraded,
    inDecisionBand,
    atHardLimit
  };
}
