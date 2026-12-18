import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { MAX_TODO_BYTES } from "./protocol.mjs";
import { resolveStatePath } from "./state.mjs";

const WIP_FILENAME = "wip_checkpoint.md";
// Reuse MAX_TODO_BYTES / 4 (1536B) as the unified safety ceiling for injected WIP and diff blocks
const MAX_WIP_INJECT_BYTES = Math.floor(MAX_TODO_BYTES / 4);
const GIT_DIFF_TIMEOUT_MS = 1200;
const LOCKFILE_OR_MINIFIED_RE =
  /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|uv\.lock|Cargo\.lock|poetry\.lock|go\.sum|composer\.lock)$|\.min\.(?:js|css|mjs|cjs)$|\.map$/i;
const MAX_HUNKS_PER_FILE = 3;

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

function cleanHunkSymbol(rawContext) {
  const s = String(rawContext || "")
    .trim()
    .replace(/\s+/g, " ")
    .replace(/[\s{:;=]+$/, "")
    .trim();
  if (!s) return "";
  return s.length > 42 ? `${s.slice(0, 41).replace(/[\s,(]+$/, "")}…` : s;
}

/**
 * Parse `git diff -U0 --no-color` output into compact symbol/line hunk coordinates
 * bounded by MAX_WIP_INJECT_BYTES (1536B), enabling pinpoint post-compaction `read_file`
 * without re-reading whole files.
 */
export function formatGitDiffHunks(rawDiff, maxBytes = MAX_WIP_INJECT_BYTES) {
  if (!rawDiff || typeof rawDiff !== "string") return "";
  const lines = rawDiff.replace(/\r\n/g, "\n").split("\n");
  const files = [];
  let cur = null;
  let curHunk = null;

  for (const line of lines) {
    const dm = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
    if (dm) {
      cur = { file: dm[2].replace(/^"|"$/g, ""), added: 0, removed: 0, binary: false, hunks: [] };
      curHunk = null;
      files.push(cur);
      continue;
    }
    if (!cur) continue;
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      cur.binary = true;
      continue;
    }
    const hm = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:[ \t]+(.+))?$/.exec(line);
    if (hm) {
      const newStart = Number(hm[3]);
      const newCount = hm[4] === undefined ? 1 : Number(hm[4]);
      const range = newCount <= 1 ? `L${newStart}` : `L${newStart}-${newStart + newCount - 1}`;
      const sym = cleanHunkSymbol(hm[5]);
      curHunk = {
        line: newStart,
        label: sym ? `${range} ${sym}` : range,
        isImport: /^\s*(?:import|from)\b/.test(sym),
        churn: 0
      };
      cur.hunks.push(curHunk);
      continue;
    }
    if (line.startsWith("+") && !line.startsWith("+++ ")) {
      cur.added++;
      if (curHunk) curHunk.churn++;
    } else if (line.startsWith("-") && !line.startsWith("--- ")) {
      cur.removed++;
      if (curHunk) curHunk.churn++;
    }
  }

  if (files.length === 0) return "";

  const outLines = [];
  let usedBytes = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    let rendered;
    if (f.binary) {
      rendered = `${f.file} (binary)`;
    } else if (LOCKFILE_OR_MINIFIED_RE.test(f.file) || f.hunks.length === 0) {
      rendered = `${f.file} (+${f.added}/-${f.removed})`;
    } else {
      // Rank hunks by real line churn (de-prioritizing 1-line import tweaks) so big logic edits
      // are never crowded out by top-of-file import lines, then restore ascending line order.
      const picked = [...f.hunks]
        .sort((a, b) => Number(a.isImport) - Number(b.isImport) || b.churn - a.churn || a.line - b.line)
        .slice(0, MAX_HUNKS_PER_FILE)
        .sort((a, b) => a.line - b.line)
        .map((h) => h.label);
      const extra = f.hunks.length - picked.length;
      const hunkStr = extra > 0 ? `${picked.join(", ")}, +${extra} more` : picked.join(", ");
      rendered = `${f.file} (+${f.added}/-${f.removed}): ${hunkStr}`;
    }

    const lineBytes = Buffer.byteLength(rendered, "utf8") + (outLines.length > 0 ? 1 : 0);
    if (usedBytes + lineBytes > maxBytes) {
      const remaining = files.length - i;
      const tail = `...(+${remaining} more file${remaining > 1 ? "s" : ""})`;
      if (usedBytes + 1 + Buffer.byteLength(tail, "utf8") <= maxBytes) {
        outLines.push(tail);
      }
      break;
    }
    outLines.push(rendered);
    usedBytes += lineBytes;
  }

  return outLines.join("\n");
}

function runGitDiffArgs(repoRoot, args, maxBuffer) {
  return spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: GIT_DIFF_TIMEOUT_MS,
    maxBuffer
  });
}

/**
 * Deterministic machine-captured objective working-tree delta with symbol/line hunk coordinates
 * (`git diff -U0 HEAD`, gracefully falling back to index/worktree diff when HEAD does not exist
 * or `git diff --stat HEAD` if a massive diff exceeds buffer).
 */
export function readGitDiffStat(repoRoot) {
  if (!repoRoot || typeof repoRoot !== "string") return "";
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) return "";
    let u0Res = runGitDiffArgs(repoRoot, ["diff", "-U0", "--no-color", "HEAD"], 256 * 1024);
    if (!u0Res.error && u0Res.status === 128) {
      // Unborn HEAD (fresh `git init` before first commit)
      u0Res = runGitDiffArgs(repoRoot, ["diff", "-U0", "--no-color"], 256 * 1024);
    }
    if (!u0Res.error && u0Res.status === 0 && typeof u0Res.stdout === "string") {
      const formatted = formatGitDiffHunks(u0Res.stdout);
      if (formatted) return formatted;
      if (!u0Res.stdout.trim()) return "";
    }

    // Fallback for oversized diffs (e.g. ENOBUFS)
    const statRes = runGitDiffArgs(repoRoot, ["diff", "--stat", "HEAD"], 64 * 1024);
    if (!statRes.error && statRes.status === 0 && typeof statRes.stdout === "string") {
      return statRes.stdout.trim();
    }
  } catch {
    // Non-fatal fallback
  }
  return "";
}
