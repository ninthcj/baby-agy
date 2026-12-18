import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_TODO_BYTES = 6144; // 6 KB hard ceiling (< 8 KB context-mode cutoff)
export const TODO_SOFT_TARGET_BYTES = MAX_TODO_BYTES - 1024; // 5 KB target (1 KB headroom before 6 KB hard lock)
export const MESSAGE_SENTINEL_PREFIX = "[baby-agy:";

/**
 * Check whether emergency bypass is enabled via environment variable.
 * Supports both BABY_AGY_BYPASS=1 and AGY_TODO_BYPASS=1.
 */
export function isBypassEnabled(env = process.env) {
  return env?.BABY_AGY_BYPASS === "1" || env?.AGY_TODO_BYPASS === "1";
}

/**
 * Normalize a workspace entry (plain path or file:// URI) to an absolute path.
 */
export function normalizePathInput(input) {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    try {
      return path.resolve(fileURLToPath(trimmed));
    } catch {
      return null;
    }
  }
  return path.resolve(trimmed);
}

/**
 * Resolve active project context from hook payload.
 * Activates ONLY when a workspace directory contains `.git` or `todo.md`.
 */
export function resolveWorkspace(payload = {}) {
  const candidates = [];
  if (Array.isArray(payload.workspacePaths)) {
    for (const wp of payload.workspacePaths) {
      const normalized = normalizePathInput(wp);
      if (normalized && !candidates.includes(normalized)) {
        candidates.push(normalized);
      }
    }
  }
  const cwdPath = normalizePathInput(payload.cwd);
  if (cwdPath && !candidates.includes(cwdPath)) {
    candidates.push(cwdPath);
  }

  const homeDir = path.resolve(os.homedir());
  const tmpDir = path.resolve(os.tmpdir());

  const findRepoRootUpward = (startDir) => {
    let cur = path.resolve(startDir);
    for (let depth = 0; depth < 8; depth++) {
      if (cur === homeDir || cur === tmpDir) break;
      const todoPath = path.join(cur, "todo.md");
      const gitPath = path.join(cur, ".git");
      const hasTodo = fs.existsSync(todoPath);
      const hasGit = fs.existsSync(gitPath);
      if (hasTodo || hasGit) {
        return { active: true, repoRoot: cur, todoPath, hasTodo, hasGit };
      }
      const parent = path.dirname(cur);
      if (parent === cur || parent === homeDir || parent === tmpDir) break;
      cur = parent;
    }
    return null;
  };

  let firstExistingDir = null;
  for (const dir of candidates) {
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    if (!firstExistingDir) firstExistingDir = dir;

    const found = findRepoRootUpward(dir);
    if (found) return found;
  }

  return {
    active: false,
    repoRoot: firstExistingDir,
    todoPath: null,
    hasTodo: false,
    hasGit: false
  };
}

/**
 * Resolve a tool argument path relative to cwd/repoRoot.
 */
export function resolveToolPath(rawPath, payload = {}, repoRoot = null) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("file://")) {
    return normalizePathInput(trimmed);
  }
  if (path.isAbsolute(trimmed)) {
    return path.resolve(trimmed);
  }
  const base = normalizePathInput(payload.cwd) || repoRoot || process.cwd();
  return path.resolve(base, trimmed);
}

/**
 * Return POSIX-style relative path inside repoRoot, or null if outside repoRoot.
 */
export function toRepoRelativePath(absPath, repoRoot) {
  if (!absPath || !repoRoot) return null;
  const rel = path.relative(path.resolve(repoRoot), path.resolve(absPath));
  if (!rel || rel === ".") return ".";
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return rel.split(path.sep).join("/");
}

/**
 * Extract tool path argument from AGY toolCall.args.
 */
export function extractFilePathArg(args = {}) {
  if (!args || typeof args !== "object") return null;
  const candidates = [
    args.Path,
    args.path,
    args.AbsolutePath,
    args.absolutePath,
    args.TargetFile,
    args.targetFile,
    args.FilePath,
    args.filePath
  ];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      return val.trim();
    }
  }
  return null;
}

/**
 * Extract command line argument from run_command args.
 */
export function extractCommandLineArg(args = {}) {
  if (!args || typeof args !== "object") return "";
  const candidates = [args.CommandLine, args.commandLine, args.command, args.cmd];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim()) {
      return val;
    }
  }
  return "";
}

/**
 * Strict AGY 2.0 ProtoJSON response builders (camelCase only, zero unknown keys).
 */
export function emptyResponse() {
  return {};
}

export function injectSystemMessage(text, metadata = null) {
  const step = {
    systemMessage: String(text)
  };
  if (metadata && typeof metadata === "object" && Object.keys(metadata).length > 0) {
    step.metadata = metadata;
  }
  return {
    injectSteps: [
      {
        systemMessage: step
      }
    ]
  };
}

export function allowTool() {
  return { decision: "allow" };
}

export function denyTool(reason) {
  return { decision: "deny", reason: String(reason) };
}

export function allowStop() {
  return { decision: "allow" };
}

export function continueStop(reason) {
  return { decision: "continue", reason: String(reason) };
}

/**
 * Safe fail-open default output per event name.
 */
export function defaultResponseForEvent(eventName) {
  if (eventName === "PreToolUse" || eventName === "Stop") {
    return { decision: "allow" };
  }
  return {};
}

/**
 * Read complete stdin UTF-8 string.
 */
export function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
  });
}
