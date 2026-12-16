#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_TODO_BYTES, normalizePathInput } from "../lib/protocol.mjs";
import { getSidecarState } from "../lib/sidecar-service.mjs";

function useAnsi(env = process.env) {
  if (env?.NO_COLOR !== undefined && env.NO_COLOR !== "") return false;
  if (env?.BABY_TODO_NO_COLOR === "1") return false;
  return true;
}

function ansi(code, text, enabled) {
  return enabled ? `\x1b[${code}m${text}\x1b[0m` : String(text);
}

function stripInlineMd(str) {
  return String(str || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function truncate(str, max) {
  const s = String(str || "");
  if (s.length <= max) return s;
  return s.slice(0, Math.max(1, max - 1)) + "…";
}

function makeBar(done, total, width = 8) {
  if (!total || total <= 0) return "░".repeat(width);
  const filled = Math.max(0, Math.min(width, Math.round((done / total) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function extractWorkspaceFromStatusPayload(payload = {}) {
  const candidates = [
    payload?.workspace?.current_dir,
    payload?.workspace?.project_dir,
    typeof payload?.workspace === "string" ? payload.workspace : null,
    payload?.cwd,
    payload?.current_dir,
    payload?.workingDirectory,
    Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : null
  ];
  for (const c of candidates) {
    const norm = normalizePathInput(c);
    if (norm && fs.existsSync(norm)) {
      return norm;
    }
  }
  return null;
}

function extractModelAndContext(payload = {}) {
  const model =
    typeof payload?.model === "string"
      ? payload.model
      : payload?.model?.display_name || payload?.model?.name || payload?.model?.id || "";
  const usedPctRaw =
    payload?.context_window?.used_percentage ??
    payload?.contextWindow?.usedPercentage ??
    null;
  const usedPct =
    typeof usedPctRaw === "number" && Number.isFinite(usedPctRaw)
      ? Math.round(usedPctRaw)
      : null;
  return { model: String(model || "").trim(), usedPct };
}

function compactStageLabel(title) {
  const clean = stripInlineMd(title || "ACTIVE");
  const codeMatch = /^([A-Za-z0-9_-]{1,10})\s*[（(:：\-—]/.exec(clean);
  if (codeMatch) return codeMatch[1];
  return truncate(clean, 14);
}

/**
 * Pure renderer for Antigravity CLI (`agy`) `statusLine` command.
 */
export function renderStatusLine(payload = {}, env = process.env) {
  const color = useAnsi(env);
  const cols = Number.parseInt(env?.COLUMNS || "", 10) || process.stdout.columns || 120;
  const hostRepo = extractWorkspaceFromStatusPayload(payload);
  const { model, usedPct } = extractModelAndContext(payload);

  const state = getSidecarState(
    {
      repo: hostRepo && (fs.existsSync(path.join(hostRepo, "todo.md")) || fs.existsSync(path.join(hostRepo, ".git")))
        ? hostRepo
        : null,
      hostUris: hostRepo ? [hostRepo] : []
    },
    env
  );

  const sep = ansi("90", " │ ", color);
  const effectivePct =
    usedPct !== null
      ? usedPct
      : typeof state.contextUsage?.percent === "number" && state.contextUsage.tokens > 0
        ? state.contextUsage.percent
        : null;
  const tailParts = [];
  if (effectivePct !== null) {
    const pctColor = effectivePct >= 85 ? "31" : effectivePct >= 65 ? "33" : "36";
    const compactCue =
      effectivePct >= 65 && state.statusBadge?.kind === "milestone_done" ? " · /compact OK" : "";
    tailParts.push(ansi(pctColor, `ctx ${effectivePct}%${compactCue}`, color));
  }
  if (model && cols >= 100) {
    tailParts.push(ansi("90", truncate(model, 24), color));
  }

  if (!state.ok || !state.repoRoot) {
    const base = ansi("36", "✦ baby-agy", color);
    return tailParts.length > 0 ? `${base}${sep}${tailParts.join(sep)}` : base;
  }

  const repoTag = ansi("1;37", `📋 ${state.repoName}`, color);

  if (state.ignored) {
    const paused = ansi("33", "⏸ Paused", color);
    return [repoTag, paused, ...tailParts].join(sep);
  }

  if (!state.hasTodo || !state.todo) {
    const boot = ansi("33", "no todo.md (/baby-agy)", color);
    return [repoTag, boot, ...tailParts].join(sep);
  }

  const todo = state.todo;
  const stageName = compactStageLabel(todo.activeStageTitle);
  const activeTotal = Math.max(0, todo.totalCount - (todo.droppedCount || 0));
  const bar = makeBar(todo.stageAllDone ? activeTotal || 1 : todo.completedCount, activeTotal || 1, 8);
  const progressText = todo.stageAllDone
    ? ansi("32", `${stageName} [${bar}] ${todo.completedCount}/${activeTotal} ✓`, color)
    : `${ansi("36", stageName, color)} ${ansi("34", `[${bar}]`, color)} ${ansi("1", `${todo.completedCount}/${activeTotal}`, color)}`;

  const kb = (todo.bytes / 1024).toFixed(1);
  const maxKb = (MAX_TODO_BYTES / 1024).toFixed(1);
  const kbColor = todo.bytes > todo.maxBytes ? "31;1" : todo.ratio >= 0.85 ? "33" : "90";
  const kbText = ansi(kbColor, `${kb}/${maxKb}KB`, color);

  const nextItem = todo.checklist.find((i) => i.isNext);
  const nextMaxLen = Math.max(22, Math.min(54, cols - 54));
  let nextSeg = "";
  if (todo.stageAllDone) {
    nextSeg = ansi("32", "▸ Stage done -> cutover next stage", color);
  } else if (nextItem) {
    const wipTag = nextItem.inProgress ? "[~] " : "";
    nextSeg = ansi("33", `▸ ${wipTag}${truncate(stripInlineMd(nextItem.text), nextMaxLen)}`, color);
  }

  const parts = [repoTag, progressText];
  if (nextSeg) parts.push(nextSeg);
  parts.push(kbText);
  if (state.statusBadge?.label && cols >= 95) {
    const badgeColor = state.statusBadge.kind === "post_compaction" ? "33;1" : "32";
    parts.push(ansi(badgeColor, state.statusBadge.label, color));
  }
  for (const t of tailParts) parts.push(t);

  return parts.join(sep);
}

function readStdinSafe(timeoutMs = 150) {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve) => {
    let data = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    };
    const timer = setTimeout(finish, timeoutMs);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
  });
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(fileURLToPath(import.meta.url)) === fs.realpathSync(process.argv[1]);
  } catch {
    return false;
  }
}

if (isMain()) {
  readStdinSafe()
    .then((raw) => {
      let payload = {};
      if (raw && raw.trim()) {
        try {
          payload = JSON.parse(raw);
        } catch {
          payload = {};
        }
      }
      process.stdout.write(renderStatusLine(payload, process.env) + "\n");
    })
    .catch(() => {
      process.stdout.write("✦ baby-agy\n");
    });
}
