import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveBridgePath } from "./workspace-bridge.mjs";

const MAX_PRIVATE_NOTE_BYTES = 1024; // 1 KB cap when injected to AGY
const MAX_LEDGER_INJECT_BYTES = 900;
const MAX_HISTORY_SESSIONS = 60;
const MAX_HISTORY_TURNS = 150;
const MAX_FULL_TURN_CHARS = 16000;
const MAX_TRANSCRIPT_SCAN_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling per transcript

// In-process mtime+size cache for instant on-demand history browsing (zero background cost)
const sessionSummaryCache = new Map();

export const DEFAULT_PREFERENCES = Object.freeze({
  injectLedgerToAgent: false,
  injectPrivateNotesToAgent: false,
  ledgerInjectMaxItems: 8,
  compactGuidance: true,
  relayEnabled: true
});

export function resolvePluginDataDir(env = process.env) {
  return path.dirname(resolveBridgePath(env));
}

export function resolvePreferencesPath(env = process.env) {
  return path.join(resolvePluginDataDir(env), "preferences.json");
}

export function resolveLedgerDir(env = process.env) {
  return path.join(resolvePluginDataDir(env), "ledger");
}

export function resolvePrivateNotesDir(env = process.env) {
  return path.join(resolvePluginDataDir(env), "notes");
}

export function resolveBrainDir(env = process.env) {
  if (env?.BABY_AGY_BRAIN_DIR && typeof env.BABY_AGY_BRAIN_DIR === "string" && env.BABY_AGY_BRAIN_DIR.trim()) {
    return path.resolve(env.BABY_AGY_BRAIN_DIR.trim());
  }
  const home = env?.HOME || os.homedir();
  return path.join(home, ".gemini", "antigravity", "brain");
}

function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
  fs.renameSync(tmp, filePath);
}

/**
 * ISO week key, e.g. "2026-W51" (local time).
 */
export function getIsoWeekKey(dateInput = Date.now()) {
  const d = new Date(dateInput);
  const target = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const weekNo = Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(weekNo).padStart(2, "0")}`;
}

/**
 * Read user preferences (controls opt-in agent notification).
 */
export function readPreferences(env = process.env) {
  const filePath = resolvePreferencesPath(env);
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return {
      injectLedgerToAgent: typeof raw?.injectLedgerToAgent === "boolean" ? raw.injectLedgerToAgent : DEFAULT_PREFERENCES.injectLedgerToAgent,
      injectPrivateNotesToAgent: typeof raw?.injectPrivateNotesToAgent === "boolean" ? raw.injectPrivateNotesToAgent : DEFAULT_PREFERENCES.injectPrivateNotesToAgent,
      ledgerInjectMaxItems:
        typeof raw?.ledgerInjectMaxItems === "number" && Number.isFinite(raw.ledgerInjectMaxItems)
          ? Math.max(1, Math.min(20, Math.trunc(raw.ledgerInjectMaxItems)))
          : DEFAULT_PREFERENCES.ledgerInjectMaxItems,
      compactGuidance: typeof raw?.compactGuidance === "boolean" ? raw.compactGuidance : DEFAULT_PREFERENCES.compactGuidance,
      relayEnabled: typeof raw?.relayEnabled === "boolean" ? raw.relayEnabled : DEFAULT_PREFERENCES.relayEnabled
    };
  } catch {
    return { ...DEFAULT_PREFERENCES };
  }
}

export function updatePreferences(patch = {}, env = process.env) {
  const cur = readPreferences(env);
  const next = {
    injectLedgerToAgent:
      typeof patch.injectLedgerToAgent === "boolean" ? patch.injectLedgerToAgent : cur.injectLedgerToAgent,
    injectPrivateNotesToAgent:
      typeof patch.injectPrivateNotesToAgent === "boolean" ? patch.injectPrivateNotesToAgent : cur.injectPrivateNotesToAgent,
    ledgerInjectMaxItems:
      typeof patch.ledgerInjectMaxItems === "number" && Number.isFinite(patch.ledgerInjectMaxItems)
        ? Math.max(1, Math.min(20, Math.trunc(patch.ledgerInjectMaxItems)))
        : cur.ledgerInjectMaxItems,
    compactGuidance: typeof patch.compactGuidance === "boolean" ? patch.compactGuidance : cur.compactGuidance,
    relayEnabled: typeof patch.relayEnabled === "boolean" ? patch.relayEnabled : cur.relayEnabled
  };
  writeJsonAtomic(resolvePreferencesPath(env), next);
  return next;
}

/**
 * Append a high-signal ledger entry to ledger/<YYYY-Www>.jsonl (< 1ms).
 * Only called on real milestones, stage completions, compactions, or explicit user notes.
 */
export function appendLedgerEntry(
  {
    repoRoot = "",
    repoName = "",
    kind = "milestone",
    text = "",
    files = [],
    conversationId = "",
    ts = Date.now()
  } = {},
  env = process.env
) {
  const cleanText = String(text || "").trim().slice(0, 500);
  if (!cleanText) return null;

  const week = getIsoWeekKey(ts);
  const normalizedRoot = repoRoot ? path.resolve(repoRoot) : "";
  const resolvedName = repoName || (normalizedRoot ? path.basename(normalizedRoot) : "global");
  const entry = {
    id: `${ts.toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
    ts,
    week,
    repoRoot: normalizedRoot,
    repoName: resolvedName,
    kind: ["milestone", "stage", "compaction", "note"].includes(kind) ? kind : "note",
    text: cleanText,
    files: Array.isArray(files) ? files.filter((f) => typeof f === "string" && f.trim()).slice(0, 12) : [],
    conversationId: String(conversationId || "")
  };

  try {
    const dir = resolveLedgerDir(env);
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, `${week}.jsonl`), JSON.stringify(entry) + "\n", "utf8");
    return entry;
  } catch {
    return null;
  }
}

export function listLedgerWeeks(env = process.env) {
  const dir = resolveLedgerDir(env);
  try {
    const weeks = fs
      .readdirSync(dir)
      .filter((f) => /^\d{4}-W\d{2}\.jsonl$/.test(f))
      .map((f) => f.replace(/\.jsonl$/, ""))
      .sort()
      .reverse();
    const curWeek = getIsoWeekKey();
    if (!weeks.includes(curWeek)) weeks.unshift(curWeek);
    return weeks;
  } catch {
    return [getIsoWeekKey()];
  }
}

export function readLedgerEntries({ week = null, repoRoot = null, limit = 200 } = {}, env = process.env) {
  const dir = resolveLedgerDir(env);
  const targetRepo = repoRoot ? path.resolve(repoRoot) : null;
  const weeks = week && week !== "all" ? [week] : listLedgerWeeks(env);
  const entries = [];

  for (const wk of weeks) {
    const file = path.join(dir, `${wk}.jsonl`);
    if (!fs.existsSync(file)) continue;
    try {
      const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const obj = JSON.parse(line);
          if (!obj || typeof obj !== "object") continue;
          if (targetRepo && obj.repoRoot !== targetRepo) continue;
          entries.push(obj);
        } catch {
          // ignore corrupted line
        }
      }
    } catch {
      // ignore read failure
    }
  }

  entries.sort((a, b) => (b.ts || 0) - (a.ts || 0));
  return entries.slice(0, limit);
}

export function deleteLedgerEntry({ week, id }, env = process.env) {
  if (!week || !id || !/^\d{4}-W\d{2}$/.test(week)) return false;
  const file = path.join(resolveLedgerDir(env), `${week}.jsonl`);
  if (!fs.existsSync(file)) return false;
  try {
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const kept = [];
    let removed = false;
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj?.id === id) {
          removed = true;
          continue;
        }
      } catch {}
      kept.push(line);
    }
    if (!removed) return false;
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, kept.length > 0 ? kept.join("\n") + "\n" : "", "utf8");
    fs.renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Format weekly Markdown ledger & weekly review distillation prompt.
 * When `includeSessions` is true, also merges on-demand session summaries from
 * the same ISO week so pure research/debugging chats are never lost in weekly reviews.
 */
export function buildWeeklyExport({ week = null, repoRoot = null, includeSessions = true } = {}, env = process.env) {
  const activeWeek = week && week !== "all" ? week : getIsoWeekKey();
  const entries = readLedgerEntries({ week: week || activeWeek, repoRoot, limit: 500 }, env).reverse();
  const scopeLabel = repoRoot ? path.basename(path.resolve(repoRoot)) : "All Repos";
  const targetRepoNorm = repoRoot ? path.resolve(repoRoot) : null;

  const byRepo = new Map();
  for (const e of entries) {
    const key = e.repoName || "global";
    if (!byRepo.has(key)) byRepo.set(key, []);
    byRepo.get(key).push(e);
  }

  const lines = [`# Work Ledger (${week === "all" ? "All Weeks" : activeWeek} · ${scopeLabel})`, ""];
  if (entries.length === 0) {
    lines.push("_No milestone or note entries recorded for this period._", "");
  } else {
    for (const [repoName, list] of byRepo.entries()) {
      lines.push(`## ${repoName} (${list.length})`);
      for (const item of list) {
        const d = new Date(item.ts || Date.now());
        const stamp = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        const tag =
          item.kind === "stage"
            ? "[Stage Done]"
            : item.kind === "milestone"
              ? "[Milestone]"
              : item.kind === "compaction"
                ? "[Compaction]"
                : "[Note]";
        const filesTag = item.files?.length ? ` \`${item.files.slice(0, 4).join(", ")}\`` : "";
        lines.push(`- \`${stamp}\` ${tag} ${item.text}${filesTag}`);
      }
      lines.push("");
    }
  }

  let includedSessionCount = 0;
  if (includeSessions) {
    const allSessions = listTranscriptSessions({ limit: MAX_HISTORY_SESSIONS }, env);
    const matchedSessions = allSessions.filter((s) => {
      if (week && week !== "all" && s.week !== week) return false;
      if (!week && s.week !== activeWeek) return false;
      if (targetRepoNorm && s.repoRoot && s.repoRoot !== targetRepoNorm) return false;
      if (targetRepoNorm && !s.repoRoot) return false;
      return true;
    });
    includedSessionCount = matchedSessions.length;
    if (matchedSessions.length > 0) {
      lines.push(`## Session Digests (${matchedSessions.length} sessions, incl. research & debugging)`);
      for (const s of matchedSessions) {
        const d = new Date(s.updatedAt || Date.now());
        const stamp = `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
        const repoTag = s.repoName ? `[${s.repoName}] ` : "";
        const filesTag = s.editedFiles?.length ? ` · edited: \`${s.editedFiles.slice(0, 4).join(", ")}\`` : "";
        const lastNote = s.lastConclusion ? ` -> ${s.lastConclusion}` : "";
        lines.push(`- \`${stamp}\` ${repoTag}**${s.title}** (${s.turnCount} turns${filesTag})${lastNote}`);
      }
      lines.push("");
    }
  }

  const markdown = lines.join("\n").trim() + "\n";
  const summaryPrompt =
    `Produce a concise, high-signal weekly engineering review from the ${week === "all" ? "all-time" : activeWeek} (${scopeLabel}) work ledger and session digests below:\n` +
    `1. Group key deliverables, architectural decisions, and non-todo research/debugging outcomes by repository;\n` +
    `2. Distill real pitfalls and reusable patterns (flag what belongs in docs/domains/ vs global rules);\n` +
    `3. List open loops and the top priorities for next week.\n\n` +
    markdown;

  return {
    week: week || activeWeek,
    count: entries.length,
    sessionCount: includedSessionCount,
    includeSessions: Boolean(includeSessions),
    markdown,
    summaryPrompt
  };
}

function repoNoteKey(repoRoot) {
  const norm = repoRoot ? path.resolve(repoRoot) : "__global__";
  const hash = crypto.createHash("sha256").update(norm).digest("hex").slice(0, 12);
  const slug = path.basename(norm).replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 24) || "global";
  return `${slug}-${hash}`;
}

export function readPrivateNote(repoRoot, env = process.env) {
  const file = path.join(resolvePrivateNotesDir(env), `${repoNoteKey(repoRoot)}.md`);
  try {
    const content = fs.readFileSync(file, "utf8");
    const st = fs.statSync(file);
    return {
      exists: true,
      content,
      bytes: Buffer.byteLength(content, "utf8"),
      maxBytes: MAX_PRIVATE_NOTE_BYTES,
      updatedAt: Math.round(st.mtimeMs)
    };
  } catch {
    return {
      exists: false,
      content: "",
      bytes: 0,
      maxBytes: MAX_PRIVATE_NOTE_BYTES,
      updatedAt: 0
    };
  }
}

export function writePrivateNote(repoRoot, content, env = process.env) {
  const text = String(content || "").replace(/\r\n/g, "\n").trim();
  const dir = resolvePrivateNotesDir(env);
  const file = path.join(dir, `${repoNoteKey(repoRoot)}.md`);
  if (!text) {
    try {
      fs.rmSync(file, { force: true });
    } catch {}
    return readPrivateNote(repoRoot, env);
  }
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text + "\n", "utf8");
  fs.renameSync(tmp, file);
  return readPrivateNote(repoRoot, env);
}

/**
 * Optional compact context block injected into AGY ONLY on SessionStart / POST_COMPACTION
 * AND ONLY when the user explicitly toggles on `injectLedgerToAgent` or `injectPrivateNotesToAgent`.
 */
export function buildOptInAgentContext(repoRoot, env = process.env) {
  const prefs = readPreferences(env);
  if (!prefs.injectLedgerToAgent && !prefs.injectPrivateNotesToAgent) {
    return "";
  }

  const parts = [];

  if (prefs.injectPrivateNotesToAgent && repoRoot) {
    const note = readPrivateNote(repoRoot, env);
    if (note.content.trim()) {
      let body = note.content.trim();
      if (Buffer.byteLength(body, "utf8") > MAX_PRIVATE_NOTE_BYTES) {
        body = body.slice(0, 500) + "...";
      }
      parts.push(`[baby-agy:private-note]\n${body}`);
    }
  }

  if (prefs.injectLedgerToAgent && repoRoot) {
    const recent = readLedgerEntries({ week: "all", repoRoot, limit: prefs.ledgerInjectMaxItems }, env).filter(
      (e) => e.kind !== "compaction"
    );
    if (recent.length > 0) {
      const lines = [];
      let used = 0;
      for (const e of recent) {
        const line = `- [${e.week}/${e.kind}] ${e.text}`;
        const bytes = Buffer.byteLength(line, "utf8") + 1;
        if (used + bytes > MAX_LEDGER_INJECT_BYTES) break;
        lines.push(line);
        used += bytes;
      }
      if (lines.length > 0) {
        parts.push(`[baby-agy:recent-ledger]\n${lines.join("\n")}`);
      }
    }
  }

  return parts.join("\n\n");
}

function extractUserRequestText(raw) {
  const str = String(raw || "");
  if (/<CONTEXT_SUMMARY>/i.test(str) && !/<USER_REQUEST>/i.test(str)) {
    return "";
  }
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(str);
  if (m) return m[1].replace(/\s+/g, " ").trim();
  // Ignore subagent internal prompts without <USER_REQUEST> if they look like system envelopes
  if (str.trim().startsWith("<SYSTEM_MESSAGE>")) return "";
  return str.replace(/\s+/g, " ").trim();
}

function unquoteArg(v) {
  if (typeof v !== "string") return "";
  return v.trim().replace(/^"(.*)"$/, "$1").trim();
}

function extractToolCallDetails(tc) {
  const name = String(tc?.name || "");
  const args = tc?.args && typeof tc.args === "object" ? tc.args : {};
  const edited = [];
  const read = [];
  const commands = [];
  const hintPaths = [];

  const pushPath = (arr, raw) => {
    const clean = unquoteArg(raw);
    if (clean && !arr.includes(clean)) arr.push(clean);
  };

  if (name === "write_file" || name === "edit_file") {
    const p = args.Path || args.path || args.TargetFile || args.FilePath;
    pushPath(edited, p);
    pushPath(hintPaths, p);
  } else if (name === "read_file" || name === "view_file") {
    const p = args.Path || args.path || args.AbsolutePath;
    pushPath(read, p);
    pushPath(hintPaths, p);
  } else if (name === "run_command") {
    const cmd = unquoteArg(args.CommandLine || args.commandLine || args.command);
    if (cmd) commands.push(cmd.split(/\r?\n/)[0].slice(0, 120));
    const cwd = unquoteArg(args.Cwd || args.cwd);
    if (cwd) pushPath(hintPaths, cwd);
  } else if (name.includes("apply_edits") || (name === "call_mcp_tool" && unquoteArg(args.ToolName) === "apply_edits")) {
    const inner = args.Arguments && typeof args.Arguments === "object" ? args.Arguments : args;
    const cwd = unquoteArg(inner.cwd);
    if (cwd) pushPath(hintPaths, cwd);
    let edits = inner.edits;
    if (typeof edits === "string") {
      try {
        edits = JSON.parse(edits);
      } catch {
        edits = [];
      }
    }
    if (Array.isArray(edits)) {
      for (const e of edits) {
        const ep = unquoteArg(e?.path);
        if (ep) pushPath(edited, cwd && !path.isAbsolute(ep) ? path.join(cwd, ep) : ep);
      }
    }
  } else if (name.includes("batch_search") || name.includes("quick_outline") || name.includes("read_slices")) {
    const cwd = unquoteArg(args.cwd);
    if (cwd) pushPath(hintPaths, cwd);
  }

  return { name, edited, read, commands, hintPaths };
}

function findGitRootCached(absPath, cache) {
  if (!absPath || !path.isAbsolute(absPath)) return null;
  let dir = absPath;
  try {
    if (!fs.existsSync(dir)) dir = path.dirname(dir);
    else if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir);
  } catch {
    dir = path.dirname(dir);
  }
  const visited = [];
  for (let i = 0; i < 8; i++) {
    if (cache.has(dir)) {
      const hit = cache.get(dir);
      for (const v of visited) cache.set(v, hit);
      return hit;
    }
    visited.push(dir);
    if (fs.existsSync(path.join(dir, ".git")) || fs.existsSync(path.join(dir, "todo.md"))) {
      for (const v of visited) cache.set(v, dir);
      return dir;
    }
    const parent = path.dirname(dir);
    if (!parent || parent === dir) break;
    dir = parent;
  }
  for (const v of visited) cache.set(v, null);
  return null;
}

function shortenPathForDisplay(rawPath, repoRoot) {
  if (!rawPath) return "";
  if (repoRoot && path.isAbsolute(rawPath)) {
    const rel = path.relative(repoRoot, rawPath);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return rel.split(path.sep).join("/");
    }
  }
  const parts = rawPath.split(/[\\/]/).filter(Boolean);
  return parts.length > 3 ? parts.slice(-3).join("/") : rawPath;
}

function summarizeTranscriptFile(convId, tp, st, gitRootCache) {
  const cacheKey = `${tp}|${Math.round(st.mtimeMs)}|${st.size}`;
  if (sessionSummaryCache.has(cacheKey)) {
    return sessionSummaryCache.get(cacheKey);
  }

  let title = convId.slice(0, 8);
  let turnCount = 0;
  let lastConclusion = "";
  const repoVotes = new Map();
  const rawEdited = [];
  const searchSnippets = [];

  try {
    let text = "";
    if (st.size <= MAX_TRANSCRIPT_SCAN_BYTES) {
      text = fs.readFileSync(tp, "utf8");
    } else {
      // Oversized transcript: scan first 64 KB + last 128 KB
      const fd = fs.openSync(tp, "r");
      try {
        const headBuf = Buffer.allocUnsafe(64 * 1024);
        const hLen = fs.readSync(fd, headBuf, 0, headBuf.length, 0);
        const tailLen = Math.min(st.size - hLen, 128 * 1024);
        const tailBuf = Buffer.allocUnsafe(Math.max(0, tailLen));
        const tLen = tailLen > 0 ? fs.readSync(fd, tailBuf, 0, tailLen, st.size - tailLen) : 0;
        text = headBuf.subarray(0, hLen).toString("utf8") + "\n" + tailBuf.subarray(0, tLen).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    }

    for (const line of text.split(/\r?\n/)) {
      if (!line) continue;
      if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      if (obj?.type === "USER_INPUT") {
        const u = extractUserRequestText(obj.content);
        if (!u) continue;
        turnCount++;
        if (turnCount === 1) title = u.slice(0, 72);
        if (searchSnippets.length < 16) searchSnippets.push(u.slice(0, 120));
      } else if (obj?.type === "PLANNER_RESPONSE") {
        if (typeof obj.content === "string" && obj.content.trim()) {
          const firstLine = obj.content
            .trim()
            .split(/\r?\n/)
            .find((l) => l.trim())
            ?.replace(/[#*`>]/g, "")
            .trim();
          if (firstLine) lastConclusion = firstLine.slice(0, 120);
        }
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const det = extractToolCallDetails(tc);
            for (const ep of det.edited) {
              if (!rawEdited.includes(ep) && rawEdited.length < 24) rawEdited.push(ep);
            }
            for (const hp of det.hintPaths) {
              const root = findGitRootCached(hp, gitRootCache);
              if (root) {
                repoVotes.set(root, (repoVotes.get(root) || 0) + 1);
              }
            }
          }
        }
      }
    }
  } catch {
    // ignore read failure
  }

  let repoRoot = null;
  let bestVotes = 0;
  for (const [r, v] of repoVotes.entries()) {
    if (v > bestVotes) {
      bestVotes = v;
      repoRoot = r;
    }
  }
  const repoName = repoRoot ? path.basename(repoRoot) : "";
  const editedFiles = [...new Set(rawEdited.map((p) => shortenPathForDisplay(p, repoRoot)).filter(Boolean))].slice(0, 10);
  const updatedAt = Math.round(st.mtimeMs);
  const summary = {
    conversationId: convId,
    shortId: convId.slice(0, 8),
    title,
    turnCount,
    repoRoot,
    repoName,
    editedFiles,
    lastConclusion,
    week: getIsoWeekKey(updatedAt),
    sizeBytes: st.size,
    updatedAt,
    _searchBlob: `${title} ${repoName} ${editedFiles.join(" ")} ${searchSnippets.join(" ")} ${lastConclusion}`.toLowerCase()
  };

  if (sessionSummaryCache.size > 200) {
    sessionSummaryCache.clear();
  }
  sessionSummaryCache.set(cacheKey, summary);
  return summary;
}

/**
 * On-demand read-only session list from AGY brain transcripts (cached by mtime+size, zero hook overhead).
 * Supports instant filtering by keyword `q` and optional `repoRoot`.
 */
export function listTranscriptSessions({ limit = MAX_HISTORY_SESSIONS, q = "", repoRoot = null } = {}, env = process.env) {
  const brainDir = resolveBrainDir(env);
  if (!fs.existsSync(brainDir)) return [];

  let dirs;
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const gitRootCache = new Map();
  const queryLower = String(q || "").trim().toLowerCase();
  const targetRepo = repoRoot ? path.resolve(repoRoot) : null;
  const sessions = [];

  for (const dirent of dirs) {
    if (!dirent.isDirectory()) continue;
    const convId = dirent.name;
    const tp = path.join(brainDir, convId, ".system_generated", "logs", "transcript.jsonl");
    let st;
    try {
      st = fs.statSync(tp);
      if (!st.isFile() || st.size === 0) continue;
    } catch {
      continue;
    }

    const summary = summarizeTranscriptFile(convId, tp, st, gitRootCache);
    if (summary.turnCount === 0) continue; // Skip empty / subagent-only brain dirs
    if (targetRepo && summary.repoRoot !== targetRepo) continue;
    if (queryLower && !summary._searchBlob.includes(queryLower)) continue;

    const { _searchBlob, ...publicSummary } = summary;
    sessions.push(publicSummary);
  }

  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return sessions.slice(0, limit);
}

/**
 * On-demand read-only turn-by-turn digest of a single AGY transcript.
 * Extracts editedFiles, commands, compact preview, and expandable full assistant text.
 */
export function readTranscriptDigest(conversationId, env = process.env) {
  const cleanId = String(conversationId || "").trim();
  if (!cleanId || !/^[a-zA-Z0-9_-]{4,128}$/.test(cleanId)) {
    return { ok: false, status: 400, error: "Invalid conversationId" };
  }
  const tp = path.join(resolveBrainDir(env), cleanId, ".system_generated", "logs", "transcript.jsonl");
  if (!fs.existsSync(tp)) {
    return { ok: false, status: 404, error: "transcript.jsonl not found for this session" };
  }

  let raw;
  try {
    raw = fs.readFileSync(tp, "utf8");
  } catch (err) {
    return { ok: false, status: 500, error: `Read failed: ${err.message}` };
  }

  const gitRootCache = new Map();
  const repoVotes = new Map();
  const turns = [];
  let current = null;

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    if (!line.includes('"USER_INPUT"') && !line.includes('"PLANNER_RESPONSE"')) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== "object") continue;

    if (obj.type === "USER_INPUT") {
      const userText = extractUserRequestText(obj.content);
      if (!userText) continue;
      current = {
        turn: turns.length + 1,
        createdAt: obj.created_at || "",
        user: userText.slice(0, 320),
        assistant: "",
        assistantFull: "",
        toolCount: 0,
        tools: [],
        editedFiles: [],
        commands: []
      };
      turns.push(current);
      if (turns.length >= MAX_HISTORY_TURNS) break;
    } else if (obj.type === "PLANNER_RESPONSE" && current) {
      if (Array.isArray(obj.tool_calls)) {
        current.toolCount += obj.tool_calls.length;
        for (const tc of obj.tool_calls) {
          const det = extractToolCallDetails(tc);
          if (det.name && !current.tools.includes(det.name) && current.tools.length < 8) {
            current.tools.push(det.name);
          }
          for (const ep of det.edited) {
            if (!current.editedFiles.includes(ep) && current.editedFiles.length < 16) {
              current.editedFiles.push(ep);
            }
          }
          for (const cmd of det.commands) {
            if (!current.commands.includes(cmd) && current.commands.length < 6) {
              current.commands.push(cmd);
            }
          }
          for (const hp of det.hintPaths) {
            const r = findGitRootCached(hp, gitRootCache);
            if (r) repoVotes.set(r, (repoVotes.get(r) || 0) + 1);
          }
        }
      }
      if (typeof obj.content === "string" && obj.content.trim()) {
        const full = obj.content.trim();
        current.assistantFull = full.length > MAX_FULL_TURN_CHARS ? `${full.slice(0, MAX_FULL_TURN_CHARS)}\n...(truncated)` : full;
        current.assistant = full.length > 260 ? `${full.slice(0, 260)}...` : full;
      }
    }
  }

  let repoRoot = null;
  let bestVotes = 0;
  for (const [r, v] of repoVotes.entries()) {
    if (v > bestVotes) {
      bestVotes = v;
      repoRoot = r;
    }
  }

  for (const t of turns) {
    t.editedFiles = [...new Set(t.editedFiles.map((p) => shortenPathForDisplay(p, repoRoot)).filter(Boolean))];
    t.hasMore = t.assistantFull.length > t.assistant.length;
  }

  return {
    ok: true,
    conversationId: cleanId,
    repoRoot,
    repoName: repoRoot ? path.basename(repoRoot) : "",
    turnCount: turns.length,
    turns
  };
}
