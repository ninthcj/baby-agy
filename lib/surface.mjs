import path from "node:path";
import { MAX_TODO_BYTES } from "./protocol.mjs";

/**
 * Detect which Antigravity surface invoked this hook:
 * - "cli" : Antigravity CLI (`agy`, paths under `antigravity-cli/`)
 * - "ide" : Antigravity IDE (`antigravity-ide/`)
 * - "app" : Antigravity 2.0 Desktop App (`antigravity/`, default)
 */
export function detectSurface(payload = {}, env = process.env) {
  const explicit = String(env?.BABY_AGY_SURFACE || env?.ANTIGRAVITY_SURFACE || "").trim().toLowerCase();
  if (explicit === "cli" || explicit === "app" || explicit === "ide") {
    return explicit;
  }

  const paths = [payload.artifactDirectoryPath, payload.transcriptPath]
    .filter((p) => typeof p === "string" && p.trim())
    .map((p) => p.replace(/\\/g, "/").toLowerCase());

  for (const p of paths) {
    if (p.includes("/antigravity-cli/") || p.endsWith("/antigravity-cli")) {
      return "cli";
    }
    if (p.includes("/antigravity-ide/") || p.endsWith("/antigravity-ide")) {
      return "ide";
    }
    if (p.includes("/antigravity/") || p.endsWith("/antigravity")) {
      return "app";
    }
  }

  if (env?.ANTIGRAVITY_CLI === "1" || env?.AGY_CLI === "1") {
    return "cli";
  }
  return "app";
}

function truncateText(text, maxLen = 72) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, Math.max(1, maxLen - 1)) + "…";
}

function renderProgressBar(done, total, width = 8) {
  if (!total || total <= 0) return "░".repeat(width);
  const filled = Math.max(0, Math.min(width, Math.round((done / total) * width)));
  return "█".repeat(filled) + "░".repeat(width - filled);
}

/**
 * Render a compact, omp-style terminal markdown card for CLI user_markdown.
 * Shown ONLY to the human user in CLI on real state transitions (zero model token cost).
 */
export function formatCliUserCard({
  repoRoot,
  parsed,
  badgeLabel = "",
  eventKind = "anchor",
  completedSummary = null,
  contextUsage = null
} = {}) {
  const repoName = repoRoot ? path.basename(repoRoot) : "repo";

  if (!parsed) {
    return [
      `📋 **Baby AGY** · \`${repoName}\` · ⚠️ \`todo.md\` not initialized`,
      `▸ Run \`/baby-agy\` to scan domains with a subagent and create a dual-zone \`todo.md\``
    ].join("\n");
  }

  const done = parsed.completedItems.length;
  const total = Math.max(0, parsed.overwriteChecklist.length - (parsed.droppedItems?.length || 0));
  const bar = renderProgressBar(parsed.stageAllDone ? total || 1 : done, total || 1, 8);
  const kb = (parsed.byteLength / 1024).toFixed(1);
  const maxKb = (MAX_TODO_BYTES / 1024).toFixed(1);
  const ratio = parsed.byteLength / MAX_TODO_BYTES;
  const kbTag = ratio > 1 ? `🔴 ${kb}/${maxKb}KB` : ratio >= 0.85 ? `🟠 ${kb}/${maxKb}KB` : `${kb}/${maxKb}KB`;
  const stage = parsed.activeStageTitle ? truncateText(parsed.activeStageTitle, 28) : "Active Stage";

  const icon =
    eventKind === "post_compaction"
      ? "🔄"
      : eventKind === "milestone_done"
        ? "✅"
        : "📋";

  const headerParts = [
    `${icon} **Baby AGY**`,
    `\`${repoName}\``,
    `\`${stage}\``,
    `\`[${bar}] ${done}/${total}\``,
    `\`${kbTag}\``
  ];
  if (badgeLabel) {
    headerParts.push(badgeLabel);
  }
  if (contextUsage && typeof contextUsage.percent === "number" && contextUsage.percent >= 65) {
    const golden = eventKind === "milestone_done" ? " · /compact OK" : "";
    headerParts.push(`\`ctx ${contextUsage.percent}%${golden}\``);
  }

  const lines = [headerParts.join(" · ")];

  if (completedSummary) {
    lines.push(`✓ Completed: ${truncateText(completedSummary, 76)}`);
  }

  const nextItem = parsed.nextItem || parsed.pendingItems[0] || null;
  if (parsed.stageAllDone) {
    lines.push(`▸ **STAGE DONE**: All \`[ ]\` items finished — tick Ledger \`[x]\` and replace \`OVERWRITE ZONE\``);
  } else if (nextItem) {
    const wip = nextItem.inProgress ? "[~] " : "";
    lines.push(`▸ **NEXT**: ${wip}${truncateText(nextItem.text, 76)}`);
  }

  if (parsed.activeDomains?.length > 0) {
    lines.push(`▸ **DOMAINS**: ${parsed.activeDomains.map((d) => `\`${d}\``).join(" ")}`);
  }

  return lines.join("\n");
}
