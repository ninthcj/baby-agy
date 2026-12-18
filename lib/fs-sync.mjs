import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { formatCompactNextText, parseTodoMd, splitTaskContractAndNote } from "./parser.mjs";
import { isDocOnlyPath } from "./guard.mjs";

const MAX_TRACKED_DIRTY_FILES = 200;
const GIT_STATUS_TIMEOUT_MS = 1200;
const IGNORED_META_PREFIXES = [
  ".gemini/",
  ".agents/",
  ".agent/",
  ".context-mode/",
  ".artifacts/",
  ".art/",
  ".pytest_cache/",
  ".ruff_cache/",
  "__pycache__/"
];

function isIgnoredToolMetaPath(relPath) {
  const lower = String(relPath || "").toLowerCase();
  if (!lower) return true;
  if (lower.endsWith(".baby_agy_state.json") || lower.endsWith(".bridge.json")) return true;
  for (const prefix of IGNORED_META_PREFIXES) {
    if (lower.startsWith(prefix) || lower.includes(`/${prefix}`)) return true;
  }
  return false;
}

/**
 * O(1) stat signature for todo.md.
 */
export function statTodoSignature(todoPath) {
  if (!todoPath || typeof todoPath !== "string") return null;
  try {
    const st = fs.statSync(todoPath);
    if (!st.isFile()) return null;
    return {
      mtimeMs: Math.trunc(st.mtimeMs),
      size: st.size
    };
  } catch {
    return null;
  }
}

function sameTodoSignature(a, b) {
  return Boolean(a && b && a.mtimeMs === b.mtimeMs && a.size === b.size);
}

export function snapshotChecklist(parsed) {
  return parsed.overwriteChecklist.map((item) => ({
    text: item.text,
    checked: item.checked,
    status: item.status || (item.checked ? "done" : "pending")
  }));
}

export function diffNewlyCompleted(prevList, nextList) {
  if (!Array.isArray(prevList) || !Array.isArray(nextList)) return [];
  const prevUncheckedList = prevList
    .filter((item) => !item.checked && item.status !== "dropped")
    .map((item) => item.text.trim())
    .filter(Boolean);
  const prevUncheckedSet = new Set(prevUncheckedList);

  const newlyCompleted = [];
  for (const item of nextList) {
    if (!item.checked) continue;
    const nextText = item.text.trim();
    if (!nextText) continue;

    if (prevUncheckedSet.has(nextText)) {
      newlyCompleted.push(item.text);
      continue;
    }

    // Also match when [ ]/[~] -> [x] appends a trailing result/artifact note or refreshes its ` → ` tail
    const { contract: nextContract } = splitTaskContractAndNote(nextText);
    const matchedPrefix = prevUncheckedList.some((prevText) => {
      if (nextText.startsWith(prevText) && nextText.length > prevText.length) {
        const boundary = nextText[prevText.length];
        if (/[\s(（\-—:：\[【,，;；|]/.test(boundary)) return true;
      }
      const { contract: prevContract } = splitTaskContractAndNote(prevText);
      if (!prevContract) return false;
      if (nextContract === prevContract) return true;
      if (nextContract.startsWith(prevContract) && nextContract.length > prevContract.length) {
        const boundary = nextContract[prevContract.length];
        return /[\s(（\-—:：\[【,，;；|]/.test(boundary);
      }
      return false;
    });
    if (matchedPrefix) {
      newlyCompleted.push(item.text);
    }
  }
  return newlyCompleted;
}

/**
 * Tool-agnostic incremental sync for todo.md based on disk stat truth.
 * - Unchanged (same mtimeMs + size): returns immediately without reading file.
 * - Changed by ANY tool (native, agy-fast, future MCP, shell, or manual edit):
 *   re-parses todo.md, diffs [ ] -> [x], merges milestoneTransition, and marks turn.updatedTodo.
 */
export function syncTodoFromDisk(todoPath, state, { markTurnUpdated = true, forceRead = false } = {}) {
  const sig = statTodoSignature(todoPath);
  if (!sig) {
    return { changed: false, exists: false, parsed: null, newlyCompleted: [], badge: null };
  }

  const prevSig = state.todoStat || null;
  if (!forceRead && sameTodoSignature(prevSig, sig)) {
    return { changed: false, exists: true, parsed: null, newlyCompleted: [], badge: null };
  }

  let content;
  try {
    content = fs.readFileSync(todoPath, "utf8");
  } catch {
    return { changed: false, exists: false, parsed: null, newlyCompleted: [], badge: null };
  }

  const parsed = parseTodoMd(content);
  const nextSnap = snapshotChecklist(parsed);
  const hadBaseline = prevSig !== null || Array.isArray(state.lastTodoChecklist);
  const newlyCompleted = hadBaseline ? diffNewlyCompleted(state.lastTodoChecklist, nextSnap) : [];

  state.todoStat = sig;
  state.lastTodoChecklist = nextSnap;

  let stageCutover = false;
  if (parsed.activeStageTitle) {
    if (state.lastActiveStageTitle && state.lastActiveStageTitle !== parsed.activeStageTitle) {
      // Stage cutover detected: reset folded session file trail for the fresh stage
      state.sessionFiles = {};
      stageCutover = true;
    }
    state.lastActiveStageTitle = parsed.activeStageTitle;
  }

  let badge = null;
  if (hadBaseline && markTurnUpdated) {
    state.turn.updatedTodo = true;
    state.todoFixPending = null;
    state.postCompactionNeedsSync = false;
    state.filesEditedSinceTodo = [];
    state.midRunNudgeSent = false;
    badge = { kind: "todo_updated", label: "Synced", at: Date.now() };
  }

  if (newlyCompleted.length > 0) {
    const rawNextPending = parsed.nextItem?.text || parsed.pendingItems[0]?.text || null;
    const nextPending = rawNextPending ? formatCompactNextText(rawNextPending) : null;
    const prevCompleted = Array.isArray(state.milestoneTransition?.completed)
      ? state.milestoneTransition.completed
      : [];
    const mergedCompleted = [...new Set([...prevCompleted, ...newlyCompleted])];
    state.milestoneTransition = {
      completed: mergedCompleted,
      nextPending,
      stageAllDone: parsed.stageAllDone,
      createdAt: Date.now()
    };
    badge = {
      kind: "milestone_done",
      label: parsed.stageAllDone ? "Stage Done" : "Milestone Done",
      at: Date.now()
    };
  }

  return {
    changed: hadBaseline,
    initialized: !hadBaseline,
    stageCutover,
    exists: true,
    content,
    parsed,
    newlyCompleted,
    badge
  };
}

function unquoteGitPath(raw) {
  let p = String(raw || "").trim();
  if (!p) return "";
  // Rename format: "old -> new"
  const arrowIdx = p.indexOf(" -> ");
  if (arrowIdx >= 0) {
    p = p.slice(arrowIdx + 4).trim();
  }
  if (p.startsWith('"') && p.endsWith('"')) {
    try {
      p = JSON.parse(p);
    } catch {
      p = p.slice(1, -1);
    }
  }
  return p.replace(/\\/g, "/");
}

/**
 * Capture a lightweight fingerprint of dirty non-doc files in a Git worktree:
 * `{ [relPath]: "${xy}:${size}:${mtimeMs}" }`.
 * Returns null safely if git is unavailable or directory is not a valid git repo.
 */
export function captureGitWorktreeFingerprint(repoRoot) {
  if (!repoRoot || typeof repoRoot !== "string") return null;
  try {
    if (!fs.existsSync(path.join(repoRoot, ".git"))) return null;
  } catch {
    return null;
  }

  const res = spawnSync("git", ["status", "--porcelain=v1", "-uall"], {
    cwd: repoRoot,
    encoding: "utf8",
    timeout: GIT_STATUS_TIMEOUT_MS,
    maxBuffer: 256 * 1024
  });

  if (res.error || res.status !== 0 || typeof res.stdout !== "string") {
    return null;
  }

  const fp = {};
  let count = 0;
  const lines = res.stdout.split(/\r?\n/);
  for (const line of lines) {
    if (!line || line.length < 4) continue;
    const xy = line.slice(0, 2);
    const relPath = unquoteGitPath(line.slice(3));
    if (!relPath || isDocOnlyPath(relPath) || isIgnoredToolMetaPath(relPath)) continue;

    let size = -1;
    let mtimeMs = -1;
    try {
      const st = fs.statSync(path.join(repoRoot, relPath));
      if (st.isFile()) {
        size = st.size;
        mtimeMs = Math.trunc(st.mtimeMs);
      }
    } catch {
      // Deleted file keeps size=-1, mtimeMs=-1
    }

    fp[relPath] = `${xy}:${size}:${mtimeMs}`;
    count++;
    if (count >= MAX_TRACKED_DIRTY_FILES) break;
  }

  return fp;
}

/**
 * Compute non-doc business files that were newly created, deleted, or modified
 * between baseline and current worktree fingerprints.
 */
export function diffGitWorktreeChanges(beforeFp, afterFp) {
  if (!afterFp || typeof afterFp !== "object") return [];
  const prev = beforeFp && typeof beforeFp === "object" ? beforeFp : null;
  if (!prev) return [];

  const changed = [];
  for (const [relPath, sig] of Object.entries(afterFp)) {
    if (prev[relPath] !== sig) {
      changed.push(relPath);
    }
  }
  return changed;
}
