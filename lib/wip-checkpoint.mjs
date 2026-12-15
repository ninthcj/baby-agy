import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resolveStatePath } from "./state.mjs";

const WIP_FILENAME = "wip_checkpoint.md";
// Reuse the 1.5 KB compact rule budget as a safety ceiling for injected WIP notes
const MAX_WIP_INJECT_BYTES = 1536;
const GIT_DIFF_TIMEOUT_MS = 1200;

/**
 * Resolve the per-session ephemeral WIP checkpoint slot path:
 * `<artifactDirectoryPath>/scratch/wip_checkpoint.md` (zero Git pollution, zero todo.md 6KB tax).
 */
export function resolveWipCheckpointPath(payload = {}, env = process.env) {
  const statePath = resolveStatePath(payload, env);
  return path.join(path.dirname(statePath), WIP_FILENAME);
}

function normalizePathForCompare(p) {
  if (!p || typeof p !== "string") return "";
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isWipCheckpointTarget(absTarget, payload = {}, env = process.env) {
  if (!absTarget) return false;
  const wipPath = resolveWipCheckpointPath(payload, env);
  return normalizePathForCompare(absTarget) === normalizePathForCompare(wipPath);
}

/**
 * Read the ephemeral WIP checkpoint note if present and non-empty.
 */
export function readWipCheckpoint(wipPath) {
  if (!wipPath || typeof wipPath !== "string") return null;
  try {
    const stat = fs.statSync(wipPath);
    if (!stat.isFile() || stat.size === 0) return null;
    let raw = fs.readFileSync(wipPath, "utf8").replace(/\r\n/g, "\n").trim();
    if (!raw) return null;
    if (Buffer.byteLength(raw, "utf8") > MAX_WIP_INJECT_BYTES) {
      let cut = raw;
      while (Buffer.byteLength(cut, "utf8") > MAX_WIP_INJECT_BYTES - 24 && cut.length > 0) {
        cut = cut.slice(0, Math.max(0, cut.length - 64));
      }
      raw = `${cut.trimEnd()}\n...(truncated)`;
    }
    return {
      text: raw,
      updatedAt: Math.trunc(stat.mtimeMs),
      path: wipPath
    };
  } catch {
    return null;
  }
}

/**
 * Ephemeral auto-cleanup: delete WIP checkpoint once current step is ticked [x] or stage cuts over.
 */
export function clearWipCheckpoint(wipPath) {
  if (!wipPath || typeof wipPath !== "string") return false;
  try {
    if (!fs.existsSync(wipPath)) return false;
    fs.rmSync(wipPath, { force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Locate the active WIP checkpoint file for a repository from workspace bridge / brain logs.
 */
export function resolveRepoWipCheckpointPath(targetRepo, bridge, brainDir) {
  if (!targetRepo || !bridge) return null;
  const normTarget = normalizePathForCompare(targetRepo);

  if (
    bridge.active?.repoRoot &&
    normalizePathForCompare(bridge.active.repoRoot) === normTarget
  ) {
    if (bridge.active.wipCheckpointPath) {
      return bridge.active.wipCheckpointPath;
    }
    if (bridge.active.conversationId && brainDir) {
      return path.join(brainDir, bridge.active.conversationId, "scratch", WIP_FILENAME);
    }
  }

  for (const item of bridge.recentRepos || []) {
    if (!item?.repoRoot) continue;
    if (normalizePathForCompare(item.repoRoot) === normTarget && item.wipCheckpointPath) {
      return item.wipCheckpointPath;
    }
  }
  return null;
}

/**
 * Deterministic machine-captured objective working-tree delta (`git diff --stat HEAD`)
 * so the model never wastes pre-compaction tokens hand-copying modified file lists.
 */
export function readGitDiffStat(repoRoot) {
  if (!repoRoot || typeof repoRoot !== "string") return "";
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) return "";
    const diffRes = spawnSync("git", ["diff", "--stat", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: GIT_DIFF_TIMEOUT_MS,
      maxBuffer: 64 * 1024
    });
    if (!diffRes.error && diffRes.status === 0 && typeof diffRes.stdout === "string") {
      return diffRes.stdout.trim();
    }
  } catch {
    // Non-fatal fallback
  }
  return "";
}
