#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { MAX_TODO_BYTES } from "../lib/protocol.mjs";
import {
  getSidecarState,
  readDomainDocPreview,
  setSidecarRepoIgnored,
  toggleTodoChecklistItem
} from "../lib/sidecar-service.mjs";

function ansi(code, text, color) {
  return color ? `\x1b[${code}m${text}\x1b[0m` : String(text);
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

function makeBar(done, total, width = 12) {
  if (!total || total <= 0) return "░".repeat(width);
  const filled = Math.max(0, Math.min(width, Math.round((done / total) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/**
 * Pure frame renderer for the omp-style split-pane CLI watch TUI.
 */
export function renderWatchFrame(state, uiState = {}, { color = true, width = 88 } = {}) {
  const maxW = Math.max(44, width);
  const hr = ansi("90", "─".repeat(Math.min(maxW, 100)), color);
  const lines = [];

  if (uiState.preview) {
    lines.push(
      `${ansi("1;36", `📄 Preview (RO): ${uiState.preview.path}`, color)}  ${ansi("90", "[Esc / q Back]", color)}`
    );
    lines.push(hr);
    const bodyLines = String(uiState.preview.content || "").split("\n");
    const offset = Math.max(0, uiState.previewScroll || 0);
    const page = bodyLines.slice(offset, offset + 28);
    for (const l of page) {
      lines.push(truncate(l, maxW));
    }
    if (bodyLines.length > offset + 28) {
      lines.push(ansi("90", `… (${bodyLines.length - offset - 28} more lines, ↑/↓ scroll)`, color));
    }
    lines.push(hr);
    return lines.join("\n");
  }

  // Header
  const repoLabel = state.repoName || "No repo detected";
  const followTag = uiState.autoFollow ? ansi("32", "● Auto-follow", color) : ansi("33", "○ Pinned", color);
  const surfaceTag = state.bridgeActive?.surface
    ? ansi("90", `[${String(state.bridgeActive.surface).toUpperCase()}]`, color)
    : "";
  const badgeTag = state.statusBadge?.label
    ? ansi(state.statusBadge.kind === "post_compaction" ? "33;1" : "32", ` · ${state.statusBadge.label}`, color)
    : "";

  let sizeTag = ansi("90", "0.0/6.0KB", color);
  if (state.hasTodo && state.todo) {
    const kb = (state.todo.bytes / 1024).toFixed(1);
    const maxKb = (MAX_TODO_BYTES / 1024).toFixed(1);
    const kbColor = state.todo.bytes > state.todo.maxBytes ? "31;1" : state.todo.ratio >= 0.85 ? "33" : "32";
    sizeTag = ansi(kbColor, `${kb}/${maxKb}KB`, color);
  }

  const pauseTag = state.ignored ? ansi("33;1", "  ⏸ Paused", color) : "";
  lines.push(
    `${ansi("1;37", `📋 Baby AGY · ${repoLabel}`, color)} ${surfaceTag}  ${followTag}  ${sizeTag}${badgeTag}${pauseTag}`
  );
  lines.push(hr);

  if (uiState.toast) {
    lines.push(ansi("31", `⚠ ${uiState.toast}`, color));
  }

  if (!state.hasTodo || !state.todo) {
    lines.push("");
    lines.push(ansi("33", "todo.md not initialized in this repository", color));
    lines.push(ansi("90", "Run /baby-agy in chat to scan domains with a subagent and create a dual-zone todo.md.", color));
    lines.push("");
    lines.push(hr);
    lines.push(ansi("90", "[f] Follow  [w] Switch Repo  [q] Quit", color));
    return lines.join("\n");
  }

  const todo = state.todo;
  const stageTitle = stripInlineMd(todo.activeStageTitle || "Active Stage");
  const activeTotal = Math.max(0, todo.totalCount - (todo.droppedCount || 0));
  const bar = makeBar(todo.stageAllDone ? activeTotal || 1 : todo.completedCount, activeTotal || 1, 12);
  const dropNote = todo.droppedCount > 0 ? ` -${todo.droppedCount}` : "";
  lines.push(
    `${ansi("1;36", truncate(stageTitle, maxW - 28), color)}  ${ansi("34", `[${bar}]`, color)} ${ansi("1", `${todo.completedCount}/${activeTotal}${dropNote}`, color)}`
  );

  const metaBits = [];
  if (todo.activeDomains?.length > 0) {
    metaBits.push(`DOMAINS: ${todo.activeDomains.map((d) => ansi("32", d, color)).join(", ")}`);
  }
  if (todo.verifyCmd) {
    metaBits.push(`VERIFY: ${ansi("90", truncate(todo.verifyCmd, 44), color)}`);
  }
  if (metaBits.length > 0) {
    lines.push(metaBits.join(ansi("90", "  │  ", color)));
  }

  lines.push("");

  // Active checklist
  let lastGroup = null;
  todo.checklist.forEach((item, idx) => {
    if (item.group && item.group !== lastGroup) {
      lastGroup = item.group;
      lines.push(ansi("90", `  ${stripInlineMd(item.group)}`, color));
    }
    const selected = idx === (uiState.cursor ?? 0);
    const pointer = selected ? ansi("36;1", "❯", color) : " ";
    const box = item.checked
      ? ansi("32", "[x]", color)
      : item.inProgress
        ? ansi("33;1", "[~]", color)
        : item.dropped
          ? ansi("90", "[-]", color)
          : item.isNext
            ? ansi("33;1", "[ ]", color)
            : "[ ]";
    const nextPill = item.inProgress
      ? ansi("43;30;1", " WIP ", color) + " "
      : item.dropped
        ? ansi("90", "[DROPPED]", color) + " "
        : item.isNext
          ? ansi("44;37;1", " NEXT ", color) + " "
          : "";
    const text = truncate(stripInlineMd(item.text), maxW - 16);
    const renderedText =
      item.checked || item.dropped
        ? ansi("90", text, color)
        : selected
          ? ansi("1;37", text, color)
          : text;
    lines.push(`${pointer} ${box} ${nextPill}${renderedText}`);
  });

  // Frozen Ledger
  if (uiState.showLedger && todo.ledger?.length > 0) {
    lines.push("");
    const lDone = todo.ledger.filter((i) => i.checked).length;
    lines.push(ansi("1", `▸ Frozen Ledger (RO ${lDone}/${todo.ledger.length})`, color));
    for (const l of todo.ledger) {
      const m = l.checked ? ansi("32", "✓", color) : ansi("90", "○", color);
      const t = truncate(stripInlineMd(l.text), maxW - 6);
      lines.push(`  ${m} ${l.checked ? ansi("90", t, color) : t}`);
    }
  }

  // Domain Router & DENY_PATHS
  if (uiState.showRouter && (todo.domainRouter?.length > 0 || todo.denyPaths?.length > 0)) {
    lines.push("");
    lines.push(ansi("1", `▸ Domain Router (${todo.domainRouter.length})`, color));
    todo.domainRouter.forEach((entry, idx) => {
      const dot = entry.active ? ansi("32", "●", color) : ansi("90", "○", color);
      const rSel = idx === (uiState.routerCursor ?? 0) ? ansi("36;1", "▸", color) : " ";
      const line = `${rSel} ${dot} ${ansi("1", entry.domain, color)}  ${ansi("36", entry.path, color)}  ${ansi("90", truncate(entry.trigger || entry.boundary, 30), color)}`;
      lines.push(line);
    });
    if (todo.denyPaths?.length > 0) {
      lines.push(
        `  ${ansi("31", "DENY_PATHS:", color)} ${todo.denyPaths.map((d) => ansi("31", d, color)).join(", ")}`
      );
    }
  }

  lines.push("");
  lines.push(hr);
  lines.push(
    ansi(
      "90",
      "[↑/↓] Select  [Space] Toggle  [l] Ledger  [r] Router  [v] Preview  [p] Pause  [f] Follow  [w] Repo  [q] Quit",
      color
    )
  );
  return lines.join("\n");
}

function parseCliArgs(argv) {
  const opts = { repo: null, once: false, noColor: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--once") opts.once = true;
    else if (arg === "--no-color") opts.noColor = true;
    else if (arg === "--repo" && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (!arg.startsWith("-") && !opts.repo) {
      opts.repo = arg;
    }
  }
  return opts;
}

function runWatch() {
  const opts = parseCliArgs(process.argv.slice(2));
  const color = !opts.noColor && process.env.NO_COLOR === undefined;

  const uiState = {
    autoFollow: !opts.repo,
    manualRepo: opts.repo ? path.resolve(opts.repo) : null,
    cursor: 0,
    routerCursor: 0,
    showLedger: true,
    showRouter: false,
    preview: null,
    previewScroll: 0,
    toast: null
  };

  let lastSig = null;
  let currentState = getSidecarState(
    { repo: uiState.autoFollow ? null : uiState.manualRepo, fallbackCwd: process.cwd() },
    process.env
  );
  const initialNextIdx = (currentState.todo?.checklist || []).findIndex((i) => i.isNext);
  if (initialNextIdx >= 0) {
    uiState.cursor = initialNextIdx;
  }

  if (opts.once || !process.stdin.isTTY) {
    process.stdout.write(
      renderWatchFrame(currentState, uiState, {
        color,
        width: process.stdout.columns || 88
      }) + "\n"
    );
    return;
  }

  const draw = () => {
    const checklistLen = currentState.todo?.checklist?.length || 0;
    if (checklistLen > 0) {
      uiState.cursor = Math.max(0, Math.min(uiState.cursor, checklistLen - 1));
    } else {
      uiState.cursor = 0;
    }
    const frame = renderWatchFrame(currentState, uiState, {
      color,
      width: process.stdout.columns || 88
    });
    process.stdout.write("\x1b[2J\x1b[H" + frame);
  };

  const refresh = (force = false) => {
    const next = getSidecarState(
      {
        repo: uiState.autoFollow ? null : uiState.manualRepo,
        fallbackCwd: process.cwd(),
        sinceSig: force ? null : lastSig
      },
      process.env
    );
    if (!next || !next.ok) return;
    lastSig = next.sig;
    if (next.unchanged && !force) return;
    currentState = next;
    draw();
  };

  const cleanup = () => {
    clearInterval(timer);
    if (process.stdin.isTTY) {
      try {
        process.stdin.setRawMode(false);
      } catch {}
    }
    process.stdout.write("\x1b[?25h\x1b[?1049l");
  };

  process.stdout.write("\x1b[?1049h\x1b[?25l");
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  const timer = setInterval(() => refresh(false), 1000);
  process.on("SIGINT", () => {
    cleanup();
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    cleanup();
    process.exit(0);
  });
  process.stdout.on("resize", draw);

  process.stdin.on("data", (key) => {
    uiState.toast = null;

    if (key === "\u0003") {
      cleanup();
      process.exit(0);
    }

    if (uiState.preview) {
      if (key === "q" || key === "\x1b") {
        uiState.preview = null;
        uiState.previewScroll = 0;
      } else if (key === "j" || key === "\x1b[B") {
        uiState.previewScroll += 5;
      } else if (key === "k" || key === "\x1b[A") {
        uiState.previewScroll = Math.max(0, uiState.previewScroll - 5);
      }
      draw();
      return;
    }

    if (key === "q") {
      cleanup();
      process.exit(0);
    } else if (key === "j" || key === "\x1b[B") {
      const n = currentState.todo?.checklist?.length || 0;
      if (n > 0) uiState.cursor = (uiState.cursor + 1) % n;
      draw();
    } else if (key === "k" || key === "\x1b[A") {
      const n = currentState.todo?.checklist?.length || 0;
      if (n > 0) uiState.cursor = (uiState.cursor - 1 + n) % n;
      draw();
    } else if (key === " " || key === "\r") {
      const item = currentState.todo?.checklist?.[uiState.cursor];
      if (item && currentState.repoRoot) {
        const res = toggleTodoChecklistItem(
          item.dropped
            ? {
                repoRoot: currentState.repoRoot,
                lineIndex: item.lineIndex,
                status: "pending",
                expectedText: item.text
              }
            : {
                repoRoot: currentState.repoRoot,
                lineIndex: item.lineIndex,
                checked: !item.checked,
                expectedText: item.text
              },
          process.env
        );
        if (res.ok) {
          currentState = res;
          lastSig = res.sig;
        } else {
          uiState.toast = res.error || "Toggle failed";
        }
        draw();
      }
    } else if (key === "l") {
      uiState.showLedger = !uiState.showLedger;
      draw();
    } else if (key === "r") {
      uiState.showRouter = !uiState.showRouter;
      draw();
    } else if (key === "v") {
      const router = currentState.todo?.domainRouter || [];
      if (router.length > 0 && currentState.repoRoot) {
        const entry = router[uiState.routerCursor % router.length];
        uiState.routerCursor = (uiState.routerCursor + 1) % router.length;
        const doc = readDomainDocPreview({ repoRoot: currentState.repoRoot, docPath: entry.path });
        if (doc.ok) {
          uiState.preview = doc;
          uiState.previewScroll = 0;
        } else {
          uiState.toast = doc.error || "Preview unavailable";
        }
        draw();
      }
    } else if (key === "p") {
      if (currentState.repoRoot) {
        const res = setSidecarRepoIgnored(
          { repoRoot: currentState.repoRoot, ignored: !currentState.ignored },
          process.env
        );
        if (res.ok) {
          currentState = res;
          lastSig = res.sig;
        }
        draw();
      }
    } else if (key === "f") {
      uiState.autoFollow = !uiState.autoFollow;
      if (!uiState.autoFollow && currentState.repoRoot) {
        uiState.manualRepo = currentState.repoRoot;
      }
      refresh(true);
    } else if (key === "w") {
      const repos = currentState.repos || [];
      if (repos.length > 1) {
        const idx = repos.findIndex((r) => r.repoRoot === currentState.repoRoot);
        const nextRepo = repos[(idx + 1) % repos.length];
        uiState.autoFollow = false;
        uiState.manualRepo = nextRepo.repoRoot;
        refresh(true);
      }
    }
  });

  draw();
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
  runWatch();
}
