import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  MAX_TODO_BYTES,
  normalizePathInput,
  toRepoRelativePath
} from "./protocol.mjs";
import {
  isDomainEntryActive,
  parseChecklistLine,
  parseTodoMd
} from "./parser.mjs";
import { matchDenyPath, validateTodoMutation } from "./guard.mjs";
import {
  buildRetrievableTranscriptIndex,
  formatRetrievableTranscriptIndex
} from "./transcript.mjs";
import { buildOptInAgentContext, readPreferences, resolveBrainDir } from "./ledger.mjs";
import {
  readGitDiffStat,
  readWipCheckpoint,
  resolveRepoWipCheckpointPath
} from "./wip-checkpoint.mjs";
import {
  isRepoIgnored,
  readWorkspaceBridge,
  recordActiveWorkspace,
  resolveBridgePath,
  resolveIgnorePath,
  setRepoIgnored
} from "./workspace-bridge.mjs";

const MAX_PREVIEW_BYTES = 512 * 1024; // 512 KB preview cap

function statMtimeMs(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() ? Math.round(st.mtimeMs) : 0;
  } catch {
    return 0;
  }
}

function dirExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isRepoCandidate(dirPath) {
  if (!dirExists(dirPath)) return false;
  return fs.existsSync(path.join(dirPath, "todo.md")) || fs.existsSync(path.join(dirPath, ".git"));
}

function writeFileAtomic(filePath, content) {
  const dir = path.dirname(filePath);
  const tmpPath = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`
  );
  fs.writeFileSync(tmpPath, content, "utf8");
  fs.renameSync(tmpPath, filePath);
}

/**
 * Build deduplicated list of available repositories (bridge recentRepos + hostUris).
 */
function buildRepoList(bridge, hostUris = [], selectedRepo = null) {
  const map = new Map();

  const pushRepo = (rawRoot, meta = {}) => {
    const root = normalizePathInput(rawRoot);
    if (!root || !dirExists(root)) return;
    if (map.has(root)) {
      const existing = map.get(root);
      if (meta.updatedAt && meta.updatedAt > (existing.updatedAt || 0)) {
        existing.updatedAt = meta.updatedAt;
      }
      if (meta.statusBadge && !existing.statusBadge) {
        existing.statusBadge = meta.statusBadge;
      }
      return;
    }
    const todoPath = path.join(root, "todo.md");
    const hasTodo = fs.existsSync(todoPath);
    const hasGit = fs.existsSync(path.join(root, ".git"));
    if (!hasTodo && !hasGit && root !== selectedRepo) return;

    map.set(root, {
      repoRoot: root,
      name: meta.name || path.basename(root) || root,
      todoPath,
      hasTodo,
      hasGit,
      surface: meta.surface || "app",
      lastEvent: meta.lastEvent || "",
      statusBadge: meta.statusBadge || null,
      updatedAt: meta.updatedAt || 0
    });
  };

  if (bridge.active?.repoRoot) {
    pushRepo(bridge.active.repoRoot, bridge.active);
  }
  for (const item of bridge.recentRepos || []) {
    pushRepo(item.repoRoot, item);
  }
  for (const uri of hostUris || []) {
    pushRepo(uri, { updatedAt: 0 });
  }
  if (selectedRepo) {
    pushRepo(selectedRepo, { updatedAt: 0 });
  }

  return [...map.values()].slice(0, 10);
}

/**
 * Compute full parsed Sidecar state for the selected or active workspace.
 * Supports fast unchanged short-circuiting via `sinceSig`.
 */
export function getSidecarState(
  { repo = null, hostUris = [], strictWindow = false, fallbackCwd = null, sinceSig = null } = {},
  env = process.env
) {
  const bridgePath = resolveBridgePath(env);
  const ignorePath = resolveIgnorePath(env);
  const bridgeMtimeMs = statMtimeMs(bridgePath);
  const ignoreMtimeMs = statMtimeMs(ignorePath);
  const bridge = readWorkspaceBridge(env);

  const normalizedHostUris = Array.isArray(hostUris)
    ? hostUris.map(normalizePathInput).filter(Boolean)
    : [];

  const manualRepo = repo ? normalizePathInput(repo) : null;
  const fallbackDir = fallbackCwd ? normalizePathInput(fallbackCwd) : null;

  let targetRepo = null;
  let selectionMode = "auto";

  // Priority:
  // 1. Explicit manual dropdown selection ("manual")
  // 2. Current App/IDE window's pushed hostUris ("window" — prevents multi-window cross-talk!)
  // 3. If strictWindow is true and window has no workspace, stay unbound ("window_empty")
  // 4. Shared bridge active workspace ("auto" — for Global MCP App / CLI watch / standalone)
  // 5. Recent repo or fallbackCwd
  if (manualRepo && dirExists(manualRepo)) {
    targetRepo = manualRepo;
    selectionMode = "manual";
  } else {
    const firstHostRepo =
      normalizedHostUris.find(isRepoCandidate) || normalizedHostUris.find(dirExists);
    if (firstHostRepo) {
      targetRepo = firstHostRepo;
      selectionMode = "window";
    } else if (strictWindow) {
      targetRepo = null;
      selectionMode = "window_empty";
    } else if (bridge.active?.repoRoot && dirExists(bridge.active.repoRoot)) {
      targetRepo = path.resolve(bridge.active.repoRoot);
    } else if (bridge.recentRepos?.length > 0) {
      const fallback = bridge.recentRepos.find((r) => r?.repoRoot && dirExists(r.repoRoot));
      if (fallback) targetRepo = path.resolve(fallback.repoRoot);
    } else if (fallbackDir && isRepoCandidate(fallbackDir)) {
      targetRepo = fallbackDir;
    }
  }

  const todoPath = targetRepo ? path.join(targetRepo, "todo.md") : null;
  const todoMtimeMs = todoPath ? statMtimeMs(todoPath) : 0;
  const wipPath = targetRepo ? resolveRepoWipCheckpointPath(targetRepo, bridge, resolveBrainDir(env)) : null;
  const wipMtimeMs = wipPath ? statMtimeMs(wipPath) : 0;
  const ignored = targetRepo ? isRepoIgnored(targetRepo, env) : false;
  const sig = `${targetRepo || "none"}|${todoMtimeMs}|${wipMtimeMs}|${bridgeMtimeMs}|${ignoreMtimeMs}|${ignored ? 1 : 0}|${selectionMode}`;

  if (sinceSig && sinceSig === sig) {
    return { ok: true, unchanged: true, sig };
  }

  const repos = buildRepoList(bridge, normalizedHostUris, targetRepo);

  if (!targetRepo) {
    return {
      ok: true,
      unchanged: false,
      sig,
      selectionMode,
      repoRoot: null,
      repoName: null,
      hasTodo: false,
      hasGit: false,
      ignored: false,
      repos,
      bridgeActive: bridge.active || null,
      activeSurface: null,
      statusBadge: null,
      todo: null
    };
  }

  const hasGit = fs.existsSync(path.join(targetRepo, ".git"));
  const hasTodo = Boolean(todoPath && fs.existsSync(todoPath));
  const repoEntry = repos.find((r) => r.repoRoot === targetRepo);
  const statusBadge =
    (bridge.active?.repoRoot === targetRepo ? bridge.active.statusBadge : null) ||
    repoEntry?.statusBadge ||
    null;
  const activeSurface =
    (bridge.active?.repoRoot === targetRepo ? bridge.active.surface : null) ||
    repoEntry?.surface ||
    null;
  const contextHealth =
    (bridge.active?.repoRoot === targetRepo ? bridge.active.contextHealth : null) ||
    repoEntry?.contextHealth ||
    null;
  const lastModel =
    (bridge.active?.repoRoot === targetRepo ? bridge.active.lastModel : null) ||
    repoEntry?.lastModel ||
    null;
  const prefs = readPreferences(env);

  if (!hasTodo) {
    return {
      ok: true,
      unchanged: false,
      sig,
      selectionMode,
      repoRoot: targetRepo,
      repoName: path.basename(targetRepo) || targetRepo,
      hasTodo: false,
      hasGit,
      ignored,
      repos,
      bridgeActive: bridge.active || null,
      activeSurface,
      statusBadge,
      todo: null
    };
  }

  let content = "";
  try {
    content = fs.readFileSync(todoPath, "utf8");
  } catch (err) {
    return {
      ok: false,
      status: 500,
      error: `Failed to read todo.md: ${err.message}`
    };
  }

  const parsed = parseTodoMd(content);
  const nextLineIndex = parsed.nextItem?.lineIndex ?? parsed.pendingItems[0]?.lineIndex ?? null;

  const domainRouter = parsed.domainRouter.map((entry) => ({
    ...entry,
    active: isDomainEntryActive(entry, parsed.activeDomains),
    exists: fs.existsSync(path.join(targetRepo, entry.path))
  }));

  const checklist = parsed.overwriteChecklist.map((item) => ({
    ...item,
    isNext: item.lineIndex === nextLineIndex
  }));

  const wipCheckpoint = wipPath ? readWipCheckpoint(wipPath) : null;

  return {
    ok: true,
    unchanged: false,
    sig,
    selectionMode,
    repoRoot: targetRepo,
    repoName: path.basename(targetRepo) || targetRepo,
    hasTodo: true,
    hasGit,
    ignored,
    todoPath,
    todoMtimeMs,
    wipCheckpoint,
    contextHealth,
    lastModel,
    prefs,
    repos,
    bridgeActive: bridge.active || null,
    activeSurface,
    statusBadge,
    todo: {
      bytes: parsed.byteLength,
      maxBytes: MAX_TODO_BYTES,
      ratio: Number((parsed.byteLength / MAX_TODO_BYTES).toFixed(4)),
      hasImmutableZone: parsed.hasImmutableZone,
      hasOverwriteZone: parsed.hasOverwriteZone,
      activeStageTitle: parsed.activeStageTitle,
      verifyCmd: parsed.verifyCmd,
      activeDomains: parsed.activeDomains,
      denyPaths: parsed.denyPaths,
      domainRouter,
      ledger: parsed.ledgerItems,
      checklist,
      completedCount: parsed.completedItems.length,
      inProgressCount: parsed.inProgressItems.length,
      droppedCount: parsed.droppedItems.length,
      totalCount: parsed.overwriteChecklist.length,
      stageAllDone: parsed.stageAllDone
    }
  };
}

/**
 * Safely toggle a single [ ] <-> [x] checklist line inside OVERWRITE ZONE only.
 * Strictly validates against IMMUTABLE ZONE physical lock via validateTodoMutation().
 */
export function toggleTodoChecklistItem(
  { repoRoot, lineIndex, checked = undefined, status = undefined, expectedText = undefined } = {},
  env = process.env
) {
  const normalizedRoot = normalizePathInput(repoRoot);
  if (!normalizedRoot || !dirExists(normalizedRoot)) {
    return { ok: false, status: 400, error: "Invalid repository path" };
  }

  const todoPath = path.join(normalizedRoot, "todo.md");
  if (!fs.existsSync(todoPath)) {
    return { ok: false, status: 404, error: "todo.md not found in this repository" };
  }

  const idx = typeof lineIndex === "number" ? lineIndex : Number.parseInt(String(lineIndex), 10);
  if (!Number.isInteger(idx) || idx < 0) {
    return { ok: false, status: 400, error: "Invalid lineIndex" };
  }

  const currentContent = fs.readFileSync(todoPath, "utf8");
  const parsed = parseTodoMd(currentContent);

  if (!parsed.hasOverwriteZone) {
    return { ok: false, status: 403, error: "todo.md has no OVERWRITE ZONE; panel edit blocked" };
  }

  // Hard fence: NEVER allow toggling lines inside IMMUTABLE ZONE (including Frozen Ledger)
  if (idx < parsed.overwriteStart) {
    return {
      ok: false,
      status: 403,
      error: "[baby-agy:immutable-lock] Cannot edit IMMUTABLE ZONE (including Frozen Ledger) from panel; only OVERWRITE ZONE items can be toggled."
    };
  }

  const eol = currentContent.includes("\r\n") ? "\r\n" : "\n";
  const lines = currentContent.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
  if (idx >= lines.length) {
    return { ok: false, status: 400, error: "lineIndex out of range" };
  }

  const parsedLine = parseChecklistLine(lines[idx]);
  if (!parsedLine) {
    return { ok: false, status: 400, error: "Target line is not a valid checklist item" };
  }

  if (typeof expectedText === "string" && expectedText.trim() && parsedLine.text !== expectedText.trim()) {
    return {
      ok: false,
      status: 409,
      error: "todo.md was modified externally; please refresh and retry"
    };
  }

  const STATUS_TO_MARK = {
    pending: " ",
    in_progress: "~",
    done: "x",
    dropped: "-"
  };
  let mark;
  let nextStatus;
  if (typeof status === "string" && STATUS_TO_MARK[status] !== undefined) {
    mark = STATUS_TO_MARK[status];
    nextStatus = status;
  } else {
    const nextChecked = typeof checked === "boolean" ? checked : !parsedLine.checked;
    mark = nextChecked ? "x" : " ";
    nextStatus = nextChecked ? "done" : "pending";
  }
  const nextChecked = nextStatus === "done";
  lines[idx] = `${parsedLine.prefix}[${mark}]${parsedLine.space}${parsedLine.rawBody}`;
  const nextContent = lines.join(eol);

  // Enforce the exact same IMMUTABLE ZONE + 6 KB validator used by PreToolUse hooks
  const validation = validateTodoMutation(currentContent, nextContent);
  if (!validation.ok) {
    return { ok: false, status: 403, error: validation.reason };
  }

  writeFileAtomic(todoPath, nextContent);

  recordActiveWorkspace(
    {
      repoRoot: normalizedRoot,
      todoPath,
      hasTodo: true,
      lastEvent: "SidecarToggle",
      statusBadge: {
        kind: nextChecked ? "milestone_done" : "todo_updated",
        label: nextChecked ? "Checked" : "Updated",
        at: Date.now()
      }
    },
    env
  );

  return getSidecarState({ repo: normalizedRoot }, env);
}

/**
 * Read-only preview of a domain document inside repoRoot.
 * Enforces strict realpath containment within repoRoot AND blocks DENY_PATHS (including via symlinks).
 */
export function readDomainDocPreview({ repoRoot, docPath } = {}) {
  const normalizedRoot = normalizePathInput(repoRoot);
  if (!normalizedRoot || !dirExists(normalizedRoot)) {
    return { ok: false, status: 400, error: "Invalid repository path" };
  }

  if (typeof docPath !== "string" || !docPath.trim() || docPath.includes("\0")) {
    return { ok: false, status: 400, error: "Invalid document path" };
  }

  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync(normalizedRoot);
  } catch {
    return { ok: false, status: 400, error: "Failed to resolve repository realpath" };
  }

  const candidateAbs = path.resolve(realRepoRoot, docPath.trim());
  const relBeforeReal = toRepoRelativePath(candidateAbs, realRepoRoot);
  if (!relBeforeReal || relBeforeReal === ".") {
    return { ok: false, status: 403, error: "Path traversal blocked: target is outside repository" };
  }

  // Load DENY_PATHS from repo's todo.md if present
  let denyPaths = [];
  const todoPath = path.join(realRepoRoot, "todo.md");
  if (fs.existsSync(todoPath)) {
    try {
      denyPaths = parseTodoMd(fs.readFileSync(todoPath, "utf8")).denyPaths || [];
    } catch {
      denyPaths = [];
    }
  }

  const deniedBefore = matchDenyPath(relBeforeReal, denyPaths);
  if (deniedBefore) {
    return {
      ok: false,
      status: 403,
      error: `[baby-agy:deny-path] Path matches DENY_PATHS (${deniedBefore}); preview blocked`
    };
  }

  let realTarget;
  try {
    realTarget = fs.realpathSync(candidateAbs);
  } catch {
    return { ok: false, status: 404, error: `Document not found: ${relBeforeReal}` };
  }

  const relAfterReal = toRepoRelativePath(realTarget, realRepoRoot);
  if (!relAfterReal || relAfterReal === ".") {
    return { ok: false, status: 403, error: "Symlink escape blocked: resolved path is outside repository" };
  }

  const deniedAfter = matchDenyPath(relAfterReal, denyPaths);
  if (deniedAfter) {
    return {
      ok: false,
      status: 403,
      error: `[baby-agy:deny-path] Symlink target matches DENY_PATHS (${deniedAfter}); preview blocked`
    };
  }

  let stat;
  try {
    stat = fs.statSync(realTarget);
  } catch {
    return { ok: false, status: 404, error: `Cannot access document: ${relAfterReal}` };
  }
  if (!stat.isFile()) {
    return { ok: false, status: 400, error: "Only regular text files can be previewed" };
  }

  const truncated = stat.size > MAX_PREVIEW_BYTES;
  let content = "";
  if (truncated) {
    const fd = fs.openSync(realTarget, "r");
    try {
      const buf = Buffer.allocUnsafe(MAX_PREVIEW_BYTES);
      const n = fs.readSync(fd, buf, 0, MAX_PREVIEW_BYTES, 0);
      content = buf.subarray(0, n).toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } else {
    content = fs.readFileSync(realTarget, "utf8");
  }

  return {
    ok: true,
    path: relAfterReal,
    bytes: stat.size,
    truncated,
    content
  };
}

/**
 * Toggle per-repo pause/ignore state without restarting AGY or polluting repo git status.
 */
export function setSidecarRepoIgnored(
  { repoRoot, ignored = true, hostUris = [] } = {},
  env = process.env
) {
  const normalizedRoot = normalizePathInput(repoRoot);
  if (!normalizedRoot || !dirExists(normalizedRoot)) {
    return { ok: false, status: 400, error: "Invalid repository path" };
  }
  setRepoIgnored(normalizedRoot, Boolean(ignored), env);
  return getSidecarState(
    {
      repo: normalizedRoot,
      hostUris
    },
    env
  );
}

function stripDecorativeBanners(content) {
  return String(content || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => !/^\s*<!--\s*[=\-*_~#\s]{4,}\s*-->\s*$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function readShortGitDirtyLines(repoRoot, maxLines = 15) {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) return [];
  try {
    const res = spawnSync("git", ["status", "--short"], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 1000,
      maxBuffer: 64 * 1024
    });
    if (res.error || res.status !== 0 || typeof res.stdout !== "string") return [];
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean)
      .slice(0, maxLines);
  } catch {
    return [];
  }
}

/**
 * Build a compact, lossless Handoff Pack for starting a fresh AGY/omp session
 * without relying on hardcoded-model startConversation APIs.
 */
export function buildHandoffPrompt({ repoRoot } = {}, env = process.env) {
  let targetRoot = normalizePathInput(repoRoot);
  if (!targetRoot || !dirExists(targetRoot)) {
    const bridge = readWorkspaceBridge(env);
    if (bridge.active?.repoRoot && dirExists(bridge.active.repoRoot)) {
      targetRoot = path.resolve(bridge.active.repoRoot);
    }
  }
  if (!targetRoot || !dirExists(targetRoot)) {
    return { ok: false, status: 400, error: "Invalid repository path" };
  }

  const todoPath = path.join(targetRoot, "todo.md");
  if (!fs.existsSync(todoPath)) {
    return { ok: false, status: 404, error: "todo.md not found in this repository" };
  }

  let rawTodo;
  try {
    rawTodo = fs.readFileSync(todoPath, "utf8");
  } catch (err) {
    return { ok: false, status: 500, error: `Failed to read todo.md: ${err.message}` };
  }

  const parsed = parseTodoMd(rawTodo);
  const nextItem = parsed.nextItem || parsed.pendingItems?.[0] || null;
  const nextLine = parsed.stageAllDone
    ? "Stage complete -> tick Ledger [x] and replace OVERWRITE ZONE for the next stage"
    : nextItem
      ? `${nextItem.inProgress ? "[~] " : ""}${nextItem.text}`
      : "(no pending items)";

  const activeDocPaths = parsed.domainRouter
    .filter((entry) => isDomainEntryActive(entry, parsed.activeDomains))
    .map((entry) => entry.path);
  const dirtyLines = readShortGitDirtyLines(targetRoot, 15);
  const activeTotal = Math.max(0, parsed.overwriteChecklist.length - parsed.droppedItems.length);

  // Retrievable shake index + ephemeral WIP checkpoint + objective git diff stat
  let retrievableBlock = "";
  let prevTranscriptPath = null;
  const bridge = readWorkspaceBridge(env);
  const brainDir = resolveBrainDir(env);
  const wipPath = resolveRepoWipCheckpointPath(targetRoot, bridge, brainDir);
  const wipCheckpoint = wipPath ? readWipCheckpoint(wipPath) : null;
  const gitDiffStat = readGitDiffStat(targetRoot);
  const activeConvId =
    bridge.active?.repoRoot &&
    path.resolve(bridge.active.repoRoot) === path.resolve(targetRoot) &&
    bridge.active.conversationId
      ? bridge.active.conversationId
      : null;
  if (activeConvId) {
    const logsDir = path.join(brainDir, activeConvId, ".system_generated", "logs");
    const compactPath = path.join(logsDir, "transcript.jsonl");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");
    if (fs.existsSync(compactPath)) {
      const idx = buildRetrievableTranscriptIndex(compactPath);
      retrievableBlock = formatRetrievableTranscriptIndex(idx);
      prevTranscriptPath = fs.existsSync(fullPath) ? fullPath : compactPath;
    } else if (fs.existsSync(fullPath)) {
      const idx = buildRetrievableTranscriptIndex(fullPath);
      retrievableBlock = formatRetrievableTranscriptIndex(idx);
      prevTranscriptPath = fullPath;
    }
  }

  const headerLines = [
    `[Baby AGY Handoff] Continue from this single source of truth (do not redo [x] items or resurrect [-] dropped plans):`,
    `REPO: ${targetRoot}`,
    `STAGE: ${parsed.activeStageTitle || "Active Stage"} (${parsed.completedItems.length}/${activeTotal})`,
    `NEXT: ${nextLine}`
  ];
  if (activeDocPaths.length > 0) headerLines.push(`ACTIVE_DOCS: ${activeDocPaths.join(", ")}`);
  if (parsed.verifyCmd) headerLines.push(`VERIFY_CMD: ${parsed.verifyCmd}`);
  if (parsed.denyPaths.length > 0) headerLines.push(`DENY_PATHS: ${parsed.denyPaths.join(", ")}`);
  if (wipCheckpoint?.text) {
    headerLines.push(`WIP_CHECKPOINT (pre-compaction mental state — auto-clears on [x]):\n${wipCheckpoint.text}`);
  }
  if (dirtyLines.length > 0) {
    headerLines.push(`GIT_DIRTY (${dirtyLines.length}):\n${dirtyLines.join("\n")}`);
  }
  if (gitDiffStat) {
    headerLines.push(`GIT_DIFF_STAT:\n${gitDiffStat}`);
  }
  if (retrievableBlock) {
    headerLines.push(retrievableBlock);
  } else if (prevTranscriptPath) {
    headerLines.push(`PREV_TRANSCRIPT: ${prevTranscriptPath}`);
  }

  const optInNotes = buildOptInAgentContext(targetRoot, env);
  if (optInNotes) {
    headerLines.push(optInNotes);
  }
  const compactTodo = stripDecorativeBanners(rawTodo);
  const prompt = `${headerLines.join("\n")}\n\n--- todo.md ---\n${compactTodo}\n`;
  return {
    ok: true,
    repoRoot: targetRoot,
    bytes: Buffer.byteLength(prompt, "utf8"),
    prompt
  };
}
