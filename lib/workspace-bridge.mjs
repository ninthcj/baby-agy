import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_RECENT_REPOS = 10;
const PRE_INVOCATION_THROTTLE_MS = 3000;

export function resolveBridgePath(env = process.env) {
  if (env?.BABY_AGY_BRIDGE_PATH && typeof env.BABY_AGY_BRIDGE_PATH === "string" && env.BABY_AGY_BRIDGE_PATH.trim()) {
    return path.resolve(env.BABY_AGY_BRIDGE_PATH.trim());
  }
  const home = env?.HOME || os.homedir();
  return path.join(home, ".gemini", "antigravity", "plugin_data", "baby-agy", "active_workspace.json");
}

export function readWorkspaceBridge(env = process.env) {
  const bridgePath = resolveBridgePath(env);
  try {
    const raw = fs.readFileSync(bridgePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      return {
        version: 1,
        active: parsed.active && typeof parsed.active === "object" ? parsed.active : null,
        recentRepos: Array.isArray(parsed.recentRepos) ? parsed.recentRepos : []
      };
    }
  } catch {
    // Missing or invalid bridge file -> empty default
  }
  return { version: 1, active: null, recentRepos: [] };
}

function writeBridgeAtomic(bridgePath, data) {
  const dir = path.dirname(bridgePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${bridgePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
  fs.renameSync(tmpPath, bridgePath);
}

export function resolveIgnorePath(env = process.env) {
  return path.join(path.dirname(resolveBridgePath(env)), "ignored_repos.json");
}

export function readIgnoredRepos(env = process.env) {
  const ignorePath = resolveIgnorePath(env);
  try {
    const raw = fs.readFileSync(ignorePath, "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.repos && typeof parsed.repos === "object") {
      return parsed.repos;
    }
  } catch {
    // Missing or invalid -> empty map
  }
  return {};
}

export function isRepoIgnored(repoRoot, env = process.env) {
  if (!repoRoot || typeof repoRoot !== "string") return false;
  const normalizedRoot = path.resolve(repoRoot);
  try {
    if (fs.existsSync(path.join(normalizedRoot, ".baby-agy-ignore"))) {
      return true;
    }
  } catch {
    // ignore fs error
  }
  const repos = readIgnoredRepos(env);
  return Boolean(repos[normalizedRoot]);
}

export function setRepoIgnored(repoRoot, ignored, env = process.env) {
  if (!repoRoot || typeof repoRoot !== "string") return false;
  const normalizedRoot = path.resolve(repoRoot);
  const ignorePath = resolveIgnorePath(env);
  const repos = { ...readIgnoredRepos(env) };
  if (ignored) {
    repos[normalizedRoot] = { ignoredAt: Date.now() };
  } else {
    delete repos[normalizedRoot];
  }
  writeBridgeAtomic(ignorePath, { version: 1, repos });
  return Boolean(ignored);
}

/**
 * Atomically record the currently active workspace & recent repo list (max 10)
 * for the baby-agy Sidecar UI. Designed to add negligible overhead (< 1 ms) to hooks.
 */
export function recordActiveWorkspace(
  {
    repoRoot,
    todoPath,
    hasTodo,
    conversationId = "",
    surface = "app",
    lastEvent = "",
    statusBadge = null,
    wipCheckpointPath = null,
    lastModel = null,
    contextHealth = null,
    throttle = false
  },
  env = process.env
) {
  if (!repoRoot || typeof repoRoot !== "string") return;

  const bridgePath = resolveBridgePath(env);
  const now = Date.now();
  const normalizedRoot = path.resolve(repoRoot);
  const resolvedTodoPath = todoPath ? path.resolve(todoPath) : path.join(normalizedRoot, "todo.md");

  try {
    const current = readWorkspaceBridge(env);
    const prevActive = current.active;

    // On high-frequency PreInvocation idle calls, skip disk write if nothing meaningful changed recently
    if (
      throttle &&
      !statusBadge &&
      prevActive &&
      prevActive.repoRoot === normalizedRoot &&
      prevActive.conversationId === conversationId &&
      (prevActive.surface || "app") === surface &&
      Boolean(prevActive.hasTodo) === Boolean(hasTodo) &&
      typeof prevActive.updatedAt === "number" &&
      now - prevActive.updatedAt < PRE_INVOCATION_THROTTLE_MS
    ) {
      return;
    }

    // Preserve previous statusBadge, wipCheckpointPath, lastModel & contextHealth for same repo
    const effectiveBadge =
      statusBadge ||
      (prevActive && prevActive.repoRoot === normalizedRoot && prevActive.statusBadge
        ? prevActive.statusBadge
        : null);
    const effectiveWipPath =
      wipCheckpointPath ||
      (prevActive && prevActive.repoRoot === normalizedRoot && prevActive.wipCheckpointPath
        ? prevActive.wipCheckpointPath
        : null);
    const effectiveModel =
      lastModel ||
      (prevActive && prevActive.repoRoot === normalizedRoot && prevActive.lastModel
        ? prevActive.lastModel
        : null);
    const effectiveHealth =
      contextHealth ||
      (prevActive && prevActive.repoRoot === normalizedRoot && prevActive.contextHealth
        ? prevActive.contextHealth
        : null);

    const activeEntry = {
      repoRoot: normalizedRoot,
      name: path.basename(normalizedRoot) || normalizedRoot,
      todoPath: resolvedTodoPath,
      hasTodo: Boolean(hasTodo),
      conversationId: String(conversationId || ""),
      surface: String(surface || "app"),
      lastEvent: String(lastEvent || ""),
      statusBadge: effectiveBadge,
      ...(effectiveWipPath ? { wipCheckpointPath: effectiveWipPath } : {}),
      ...(effectiveModel ? { lastModel: effectiveModel } : {}),
      ...(effectiveHealth ? { contextHealth: effectiveHealth } : {}),
      updatedAt: now
    };

    const nextRecent = [
      {
        repoRoot: activeEntry.repoRoot,
        name: activeEntry.name,
        todoPath: activeEntry.todoPath,
        hasTodo: activeEntry.hasTodo,
        surface: activeEntry.surface,
        lastEvent: activeEntry.lastEvent,
        statusBadge: activeEntry.statusBadge,
        ...(effectiveWipPath ? { wipCheckpointPath: effectiveWipPath } : {}),
        ...(effectiveModel ? { lastModel: effectiveModel } : {}),
        ...(effectiveHealth ? { contextHealth: effectiveHealth } : {}),
        updatedAt: now
      }
    ];

    for (const item of current.recentRepos || []) {
      if (!item || typeof item.repoRoot !== "string") continue;
      const itemRoot = path.resolve(item.repoRoot);
      if (itemRoot === normalizedRoot) continue;
      nextRecent.push({
        repoRoot: itemRoot,
        name: item.name || path.basename(itemRoot) || itemRoot,
        todoPath: item.todoPath || path.join(itemRoot, "todo.md"),
        hasTodo: Boolean(item.hasTodo),
        surface: item.surface || "app",
        lastEvent: item.lastEvent || "",
        statusBadge: item.statusBadge || null,
        ...(item.wipCheckpointPath ? { wipCheckpointPath: item.wipCheckpointPath } : {}),
        ...(item.lastModel ? { lastModel: item.lastModel } : {}),
        ...(item.contextHealth ? { contextHealth: item.contextHealth } : {}),
        updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : 0
      });
      if (nextRecent.length >= MAX_RECENT_REPOS) break;
    }

    writeBridgeAtomic(bridgePath, {
      version: 1,
      active: activeEntry,
      recentRepos: nextRecent
    });
  } catch {
    // Never fail or block a lifecycle hook if bridge persistence fails
  }
}
