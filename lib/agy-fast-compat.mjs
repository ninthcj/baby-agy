import path from "node:path";
import { normalizePathInput, toRepoRelativePath } from "./protocol.mjs";

const AGY_FAST_OPS = new Set([
  "batch_search",
  "apply_edits",
  "read_slices",
  "quick_outline",
  "run_checks"
]);

function parseMaybeJson(val) {
  if (val && typeof val === "object") return val;
  if (typeof val === "string" && val.trim()) {
    try {
      const parsed = JSON.parse(val);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Unwrap agy-fast MCP calls in both eager (`mcp_agy-fast_fast_<op>`)
 * and lazy (`call_mcp_tool` with ServerName: "agy-fast_fast") formats.
 */
export function unwrapAgyFastTool(toolName, args = {}) {
  if (!toolName || typeof toolName !== "string") return null;

  if (toolName === "call_mcp_tool") {
    const serverName = String(args?.ServerName ?? args?.serverName ?? "").trim();
    const innerTool = String(args?.ToolName ?? args?.toolName ?? "").trim();
    if (serverName !== "agy-fast_fast" || !AGY_FAST_OPS.has(innerTool)) {
      return null;
    }
    const fastArgs = parseMaybeJson(args?.Arguments ?? args?.arguments) || {};
    return { op: innerTool, fastArgs };
  }

  for (const op of AGY_FAST_OPS) {
    if (
      toolName === `mcp_agy-fast_fast_${op}` ||
      toolName === `agy-fast_fast_${op}` ||
      toolName.endsWith(`_agy-fast_fast_${op}`)
    ) {
      return { op, fastArgs: args && typeof args === "object" ? args : {} };
    }
  }

  return null;
}

function resolveFastBaseDir(fastArgs, payload, repoRoot) {
  return (
    normalizePathInput(fastArgs?.cwd) ||
    normalizePathInput(payload?.cwd) ||
    repoRoot ||
    process.cwd()
  );
}

function resolveFastRelPath(rawPath, baseDir, repoRoot) {
  if (!rawPath || typeof rawPath !== "string") return null;
  const trimmed = rawPath.trim();
  if (!trimmed) return null;
  const abs = trimmed.startsWith("file://")
    ? normalizePathInput(trimmed)
    : path.isAbsolute(trimmed)
      ? path.resolve(trimmed)
      : path.resolve(baseDir, trimmed);
  return toRepoRelativePath(abs, repoRoot);
}

function parseEditsArray(fastArgs) {
  const raw = fastArgs?.edits;
  if (Array.isArray(raw)) return raw;
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Simulate an agy-fast apply_edits entry (`create` XOR `hunks`) on currentContent.
 */
export function simulateAgyFastFileEdit(currentContent, edit) {
  if (!edit || typeof edit !== "object") {
    return { ok: false, skipped: true };
  }

  if (typeof edit.create === "string") {
    return { ok: true, nextContent: edit.create };
  }

  if (Array.isArray(edit.hunks) && edit.hunks.length > 0) {
    if (currentContent === null || typeof currentContent !== "string") {
      return { ok: false, skipped: true };
    }

    let text = currentContent;
    for (const hunk of edit.hunks) {
      const target = hunk?.target;
      const replacement = hunk?.replacement;
      if (typeof target !== "string" || target.length === 0 || typeof replacement !== "string") {
        return { ok: false, skipped: true };
      }

      const replaceAll = Boolean(hunk.replaceAll);
      const hasStart = Number.isInteger(hunk.startLine) && hunk.startLine >= 1;
      const hasEnd = Number.isInteger(hunk.endLine) && hunk.endLine >= 1;

      let searchStart = 0;
      let searchEnd = text.length;

      if (hasStart || hasEnd) {
        const lines = text.split("\n");
        const sLine = hasStart ? Math.min(Math.max(1, hunk.startLine), lines.length) : 1;
        const eLine = hasEnd ? Math.min(Math.max(sLine, hunk.endLine), lines.length) : lines.length;
        let offset = 0;
        for (let i = 0; i < sLine - 1; i++) {
          offset += lines[i].length + 1;
        }
        searchStart = offset;
        let endOffset = offset;
        for (let i = sLine - 1; i < eLine; i++) {
          endOffset += lines[i].length + (i < lines.length - 1 ? 1 : 0);
        }
        searchEnd = endOffset;
      }

      const slice = text.slice(searchStart, searchEnd);
      const firstInSlice = slice.indexOf(target);

      if (firstInSlice >= 0) {
        if (replaceAll) {
          const updatedSlice = slice.split(target).join(replacement);
          text = text.slice(0, searchStart) + updatedSlice + text.slice(searchEnd);
        } else {
          const absIdx = searchStart + firstInSlice;
          text = text.slice(0, absIdx) + replacement + text.slice(absIdx + target.length);
        }
        continue;
      }

      // Match agy-fast drift fallback: if unique match exists anywhere in file, apply it
      const firstGlobal = text.indexOf(target);
      if (firstGlobal < 0) {
        return { ok: false, skipped: true };
      }
      if (replaceAll) {
        text = text.split(target).join(replacement);
      } else {
        text = text.slice(0, firstGlobal) + replacement + text.slice(firstGlobal + target.length);
      }
    }

    return { ok: true, nextContent: text };
  }

  return { ok: false, skipped: true };
}

/**
 * Extract repo-relative write entries, paths, and optional verify command from apply_edits.
 */
export function inspectAgyFastApplyEdits(fastArgs, payload, repoRoot) {
  const baseDir = resolveFastBaseDir(fastArgs, payload, repoRoot);
  const edits = parseEditsArray(fastArgs);
  const entries = [];
  const relPaths = [];
  for (const edit of edits) {
    const rel = resolveFastRelPath(edit?.path, baseDir, repoRoot);
    if (rel) {
      entries.push({ relPath: rel, edit });
      if (!relPaths.includes(rel)) {
        relPaths.push(rel);
      }
    }
  }
  const verifyCmd = typeof fastArgs?.verify === "string" ? fastArgs.verify.trim() : "";
  return { entries, relPaths, verifyCmd };
}

/**
 * Extract repo-relative paths inspected by read_slices / quick_outline / batch_search.
 */
export function extractAgyFastReadPaths(op, fastArgs, payload, repoRoot) {
  const baseDir = resolveFastBaseDir(fastArgs, payload, repoRoot);
  const out = [];
  const add = (raw) => {
    const rel = resolveFastRelPath(raw, baseDir, repoRoot);
    if (rel && !out.includes(rel)) {
      out.push(rel);
    }
  };

  if (op === "quick_outline") {
    if (Array.isArray(fastArgs?.paths)) {
      for (const p of fastArgs.paths) add(p);
    }
    return out;
  }

  if (op === "read_slices") {
    if (Array.isArray(fastArgs?.outlines)) {
      for (const p of fastArgs.outlines) add(p);
    }
    if (Array.isArray(fastArgs?.slices)) {
      for (const s of fastArgs.slices) add(s?.path);
    }
    if (Array.isArray(fastArgs?.symbols)) {
      for (const sym of fastArgs.symbols) {
        if (typeof sym === "string") {
          const idx = sym.indexOf("::");
          add(idx > 0 ? sym.slice(0, idx) : sym);
        }
      }
    }
    if (Array.isArray(fastArgs?.lineRanges)) {
      for (const spec of fastArgs.lineRanges) {
        if (typeof spec === "string") {
          const idx = spec.lastIndexOf(":");
          add(idx > 0 ? spec.slice(0, idx) : spec);
        }
      }
    }
    return out;
  }

  if (op === "batch_search") {
    if (Array.isArray(fastArgs?.queries)) {
      for (const q of fastArgs.queries) {
        if (!q || typeof q !== "object") continue;
        add(q.path);
        if (typeof q.glob === "string") {
          const cleanGlob = q.glob.replace(/[*?[\]{}].*$/, "").replace(/\/+$/, "");
          if (cleanGlob) add(cleanGlob);
        }
      }
    }
    return out;
  }

  return out;
}

/**
 * Extract repo-relative paths WITH exact line-range intervals read by agy-fast `read_slices`.
 * Returns `Array<{ relPath: string, ranges: Array<[number, number | null]> }>`.
 * Note: `outlines` only returns symbol outlines (not code body), so it is excluded from seen line ranges.
 */
export function extractAgyFastReadRanges(fastArgs, payload, repoRoot) {
  const baseDir = resolveFastBaseDir(fastArgs, payload, repoRoot);
  const byFile = new Map();
  const addRange = (rawPath, range) => {
    const rel = resolveFastRelPath(rawPath, baseDir, repoRoot);
    if (!rel) return;
    if (!byFile.has(rel)) byFile.set(rel, []);
    byFile.get(rel).push(range);
  };

  if (Array.isArray(fastArgs?.slices)) {
    for (const s of fastArgs.slices) {
      if (!s?.path) continue;
      if (Array.isArray(s.ranges) && s.ranges.length > 0) {
        for (const r of s.ranges) {
          if (Array.isArray(r) && Number.isFinite(Number(r[0]))) {
            const start = Math.max(1, Math.trunc(Number(r[0])));
            const end = Number.isFinite(Number(r[1])) ? Math.max(start, Math.trunc(Number(r[1]))) : null;
            addRange(s.path, [start, end]);
          }
        }
      } else {
        addRange(s.path, [1, null]);
      }
    }
  }

  if (Array.isArray(fastArgs?.lineRanges)) {
    for (const spec of fastArgs.lineRanges) {
      if (typeof spec !== "string") continue;
      const idx = spec.lastIndexOf(":");
      if (idx <= 0) {
        addRange(spec, [1, null]);
        continue;
      }
      const p = spec.slice(0, idx);
      const rangeStr = spec.slice(idx + 1);
      const parts = rangeStr.split(",").map((x) => x.trim()).filter(Boolean);
      if (parts.length === 0) {
        addRange(p, [1, null]);
        continue;
      }
      for (const part of parts) {
        const m = /^(\d+)(?:-(\d+))?$/.exec(part);
        if (m) {
          const start = Math.max(1, Number.parseInt(m[1], 10));
          const end = m[2] ? Math.max(start, Number.parseInt(m[2], 10)) : start;
          addRange(p, [start, end]);
        }
      }
    }
  }

  if (Array.isArray(fastArgs?.symbols)) {
    for (const sym of fastArgs.symbols) {
      if (typeof sym === "string") {
        const idx = sym.indexOf("::");
        addRange(idx > 0 ? sym.slice(0, idx) : sym, [1, null]);
      }
    }
  }

  return [...byFile.entries()].map(([relPath, ranges]) => ({ relPath, ranges }));
}

/**
 * Extract shell commands and optional cwd-relative paths from run_checks.
 */
export function extractAgyFastRunChecks(fastArgs, payload, repoRoot) {
  const baseDir = resolveFastBaseDir(fastArgs, payload, repoRoot);
  const commands = [];
  const cwdRelPaths = [];

  if (Array.isArray(fastArgs?.commands)) {
    for (const item of fastArgs.commands) {
      if (typeof item === "string" && item.trim()) {
        commands.push(item);
      } else if (item && typeof item === "object") {
        if (typeof item.command === "string" && item.command.trim()) {
          commands.push(item.command);
        }
        if (typeof item.cwd === "string" && item.cwd.trim()) {
          const rel = resolveFastRelPath(item.cwd, baseDir, repoRoot);
          if (rel && !cwdRelPaths.includes(rel)) cwdRelPaths.push(rel);
        }
      }
    }
  }

  return { commands, cwdRelPaths };
}
