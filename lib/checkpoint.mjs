import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { normalizePathInput } from "./protocol.mjs";
import { resolveBridgePath } from "./workspace-bridge.mjs";

const MAX_CHECKPOINTS_PER_REPO = 15;
const GIT_TIMEOUT_MS = 4000;

function resolveCheckpointsDir(env = process.env) {
  return path.join(path.dirname(resolveBridgePath(env)), "checkpoints");
}

function repoCheckpointFile(repoRoot, env = process.env) {
  const norm = path.resolve(repoRoot);
  const hash = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 12);
  const slug = path.basename(norm).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "repo";
  return path.join(resolveCheckpointsDir(env), `${slug}-${hash}.json`);
}

function readCheckpointStore(repoRoot, env = process.env) {
  const file = repoCheckpointFile(repoRoot, env);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && Array.isArray(parsed.checkpoints)) {
      return parsed.checkpoints;
    }
  } catch {
    // Missing or invalid
  }
  return [];
}

function writeCheckpointStore(repoRoot, checkpoints, env = process.env) {
  const file = repoCheckpointFile(repoRoot, env);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ version: 1, repoRoot: path.resolve(repoRoot), checkpoints }, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, file);
}

function runGit(args, repoRoot, extraEnv = null) {
  return spawnSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 512 * 1024,
    env: extraEnv ? { ...process.env, ...extraEnv } : process.env
  });
}

function isGitRepoDir(repoRoot) {
  if (!repoRoot) return false;
  try {
    return fs.existsSync(path.join(repoRoot, ".git"));
  } catch {
    return false;
  }
}

export function listCheckpoints({ repoRoot } = {}, env = process.env) {
  const normalized = normalizePathInput(repoRoot);
  if (!normalized || !isGitRepoDir(normalized)) {
    return { ok: true, isGit: false, checkpoints: [] };
  }
  return {
    ok: true,
    isGit: true,
    repoRoot: normalized,
    checkpoints: readCheckpointStore(normalized, env)
  };
}

/**
 * Create a zero-pollution Git worktree snapshot using a temporary GIT_INDEX_FILE
 * + `git write-tree`. Never touches the real index, branch, commit history, or
 * `git stash list`, while still capturing both tracked and untracked files.
 */
export function createCheckpoint({ repoRoot, label = "" } = {}, env = process.env) {
  const normalized = normalizePathInput(repoRoot);
  if (!normalized || !isGitRepoDir(normalized)) {
    return { ok: false, status: 400, error: "Checkpoints require a Git repository" };
  }

  const tmpIdx = path.join(
    os.tmpdir(),
    `baby-agy-idx-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  );

  try {
    const realIndex = path.join(normalized, ".git", "index");
    if (fs.existsSync(realIndex)) {
      fs.copyFileSync(realIndex, tmpIdx);
    }

    const idxEnv = { GIT_INDEX_FILE: tmpIdx };
    const addRes = runGit(["add", "-A"], normalized, idxEnv);
    if (addRes.error || addRes.status !== 0) {
      return {
        ok: false,
        status: 500,
        error: `git add failed: ${(addRes.stderr || addRes.error?.message || "unknown").trim()}`
      };
    }

    const treeRes = runGit(["write-tree"], normalized, idxEnv);
    if (treeRes.error || treeRes.status !== 0) {
      return {
        ok: false,
        status: 500,
        error: `git write-tree failed: ${(treeRes.stderr || treeRes.error?.message || "unknown").trim()}`
      };
    }

    const treeSha = treeRes.stdout.trim();
    if (!/^[0-9a-f]{40}$/i.test(treeSha)) {
      return { ok: false, status: 500, error: "Invalid tree SHA returned by git write-tree" };
    }

    const headRes = runGit(["rev-parse", "--verify", "HEAD"], normalized);
    const headSha = headRes.status === 0 ? headRes.stdout.trim() : null;

    const statusRes = runGit(["status", "--porcelain=v1"], normalized);
    const dirtyCount =
      statusRes.status === 0
        ? statusRes.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0).length
        : 0;

    const now = Date.now();
    const entry = {
      id: `cp-${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      treeSha,
      headSha,
      label: String(label || "").trim().slice(0, 80) || "Manual checkpoint",
      dirtyCount,
      createdAt: now
    };

    const existing = readCheckpointStore(normalized, env);
    const next = [entry, ...existing].slice(0, MAX_CHECKPOINTS_PER_REPO);
    writeCheckpointStore(normalized, next, env);

    return {
      ok: true,
      repoRoot: normalized,
      checkpoint: entry,
      checkpoints: next
    };
  } catch (err) {
    return { ok: false, status: 500, error: `Checkpoint failed: ${err.message}` };
  } finally {
    try {
      fs.rmSync(tmpIdx, { force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

/**
 * Restore the working tree to a previously saved checkpoint treeSha.
 * Automatically captures a safety backup checkpoint before rewinding so
 * rewind itself is always undoable.
 */
export function rewindCheckpoint({ repoRoot, id } = {}, env = process.env) {
  const normalized = normalizePathInput(repoRoot);
  if (!normalized || !isGitRepoDir(normalized)) {
    return { ok: false, status: 400, error: "Rewind requires a Git repository" };
  }

  const list = readCheckpointStore(normalized, env);
  const target = list.find((c) => c.id === id);
  if (!target || !/^[0-9a-f]{40}$/i.test(target.treeSha || "")) {
    return { ok: false, status: 404, error: "Checkpoint not found" };
  }

  // Verify the tree object still exists in git object store
  const verifyRes = runGit(["cat-file", "-t", target.treeSha], normalized);
  if (verifyRes.status !== 0 || verifyRes.stdout.trim() !== "tree") {
    return { ok: false, status: 410, error: "Checkpoint tree expired (git gc); cannot rewind" };
  }

  // Safety backup before mutating working tree
  createCheckpoint({ repoRoot: normalized, label: `Auto-backup before rewind (${target.label.slice(0, 32)})` }, env);

  // Stage current non-ignored worktree so `read-tree --reset -u` also removes post-checkpoint untracked files
  // while leaving .gitignored directories (e.g. node_modules) completely untouched.
  const stageRes = runGit(["add", "-A"], normalized);
  if (stageRes.error || stageRes.status !== 0) {
    return {
      ok: false,
      status: 500,
      error: `git add failed before rewind: ${(stageRes.stderr || stageRes.error?.message || "unknown").trim()}`
    };
  }

  // Restore exact working tree from snapshot tree (leaves .gitignored dirs like node_modules intact)
  const readTreeRes = runGit(["read-tree", "--reset", "-u", target.treeSha], normalized);
  if (readTreeRes.error || readTreeRes.status !== 0) {
    return {
      ok: false,
      status: 500,
      error: `git read-tree failed: ${(readTreeRes.stderr || readTreeRes.error?.message || "unknown").trim()}`
    };
  }

  // Restore index to HEAD (or empty index on unborn repo) so staged state remains clean
  const headCheck = runGit(["rev-parse", "--verify", "HEAD"], normalized);
  if (headCheck.status === 0) {
    runGit(["reset", "--mixed", "-q", "HEAD"], normalized);
  } else {
    try {
      fs.rmSync(path.join(normalized, ".git", "index"), { force: true });
    } catch {
      // ignore
    }
  }

  return {
    ok: true,
    repoRoot: normalized,
    rewoundTo: target,
    checkpoints: readCheckpointStore(normalized, env)
  };
}
