const DECORATIVE_COMMENT_RE = /^\s*<!--\s*[=\-*_~#\s]{4,}\s*-->\s*$/;
const IMMUTABLE_MARKER_RE =
  /^\s*<!--.*(?:IMMUTABLE[\s_-]*ZONE|不可覆盖区).*-->\s*$|^\s*#{1,3}\s+.*(?:IMMUTABLE[\s_-]*ZONE|不可覆盖区)/i;
const IMMUTABLE_END_RE = /^\s*<!--.*IMMUTABLE[\s_-]*ZONE[\s_-]*END.*-->\s*$/i;
const OVERWRITE_MARKER_RE =
  /^\s*<!--.*(?:OVERWRITE[\s_-]*ZONE|当前阶段进度区|ACTIVE[\s_-]*STAGE).*-->\s*$|^\s*#{1,3}\s+.*(?:OVERWRITE[\s_-]*ZONE|当前阶段进度区)/i;
const LEDGER_HEADING_RE = /^\s*(#{1,6})\s+.*(?:台账|ledger)/i;
const HEADING_RE = /^\s*(#{1,6})\s+(.+)$/;
const CHECKLIST_RE = /^(\s*[-*]\s+)\[([ xX~-])\](\s+)(.*)$/;
const STAGE_RULES_HEADING_RE =
  /^\s*#{2,6}\s+.*(?:stage[\s_-]*(?:rules|gates|guardrails|notes|caveats)|阶段(?:注意事项|红线|约束|守则|验收|铁律)|本阶段(?:注意|红线|约束))/i;
const STAGE_RULES_DIRECTIVE_RE =
  /^\s*(?:[-*>]?\s*)?(?:\*\*|__)?(?:STAGE_RULES|STAGE_GATES|STAGE_GUARDRAILS|STAGE_NOTES|阶段注意事项|阶段红线|阶段约束)(?:\*\*|__)?\s*[:：]\s*(?:\*\*|__)?(.*)$/i;
const OVERWRITE_DIRECTIVE_RE =
  /^\s*(?:[-*>]?\s*)?(?:\*\*|__)?(?:ACTIVE_DOMAINS|ACTIVE_PLAN|VERIFY_CMD|DENY_PATHS|验收入口)(?:\*\*|__)?\s*[:：]/i;

function normalizeNewlines(content) {
  return String(content || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function stripInlineFormatting(token) {
  let s = String(token || "").trim();
  // Extract markdown link path if token is [label](path)
  const mdLink = /^\[[^\]]*\]\(([^)]+)\)$/.exec(s);
  if (mdLink) {
    s = mdLink[1].trim();
  }
  // Strip wrapping backticks / quotes / bold markers
  s = s.replace(/^[*_`"'「」《》]+|[*_`"'「」《》]+$/g, "").trim();
  return s;
}

export function normalizeRelativeRulePath(rawPath) {
  let s = stripInlineFormatting(rawPath);
  if (!s) return "";
  // Drop anchor fragments like #section
  const hashIdx = s.indexOf("#");
  if (hashIdx >= 0) s = s.slice(0, hashIdx);
  s = s.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "").trim();
  return s;
}

function parseListDirective(lines, directiveName) {
  const re = new RegExp(
    `^\\s*(?:[-*>]\\s*)?(?:\\*\\*|__)?${directiveName}(?:\\*\\*|__)?\\s*[:：]\\s*(?:\\*\\*|__)?(.*)$`,
    "i"
  );
  const results = [];
  for (const line of lines) {
    const m = re.exec(line);
    if (!m) continue;
    const rawValue = m[1].trim();
    if (!rawValue) continue;
    const parts = rawValue.split(/[,，]/);
    for (const part of parts) {
      const cleaned = stripInlineFormatting(part);
      if (!cleaned) continue;
      if (/^(none|null|无|空|-|n\/a)$/i.test(cleaned)) continue;
      results.push(cleaned);
    }
  }
  return results;
}

function parseVerifyFallback(lines) {
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*(?:[-*>]?\s*)?(?:\*\*|__)?验收入口(?:\*\*|__)?\s*[:：]\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const inlineCode = /`([^`]+)`/.exec(m[1]);
    if (inlineCode) return inlineCode[1].trim();
    const cleaned = stripInlineFormatting(m[1]);
    if (cleaned) return cleaned;
    // Check immediately following indented bullet with inline code
    if (i + 1 < lines.length) {
      const nextCode = /`([^`]+)`/.exec(lines[i + 1]);
      if (nextCode) return nextCode[1].trim();
    }
  }
  return null;
}

function parseActiveStageTitle(overwriteLines) {
  for (const line of overwriteLines) {
    if (STAGE_RULES_HEADING_RE.test(line)) continue;
    const m = /^\s*#{1,4}\s+(.+)$/.exec(line);
    if (!m) continue;
    return m[1]
      .replace(/^【[^】]+】\s*/, "")
      .replace(/^当前唯一活跃阶段[:：]\s*/, "")
      .trim();
  }
  return null;
}

function cleanStageRuleText(raw) {
  let s = String(raw || "").trim();
  s = s.replace(/^(?:[-*•]\s+|\d+[.)、]\s+)/, "").trim();
  s = s.replace(/^[*_]+|[*_]+$/g, "").trim();
  if (!s || /^(none|null|无|空|-|n\/a)$/i.test(s)) return "";
  return s;
}

/**
 * Parse stage-scoped anti-shortcutting guardrails (STAGE_RULES / 阶段注意事项) from OVERWRITE ZONE.
 * Supports:
 * 1. Inline directive: `- **STAGE_RULES:** rule1 ; rule2`
 * 2. Bold label + indented bullets: `- **STAGE_RULES:**\n  - rule1\n  - rule2`
 * 3. Dedicated heading section: `### STAGE_RULES` / `### 阶段注意事项` followed by bullets/numbered lines
 */
function parseStageRules(overwriteLines = []) {
  const rules = [];
  const seen = new Set();
  const pushRule = (raw) => {
    const cleaned = cleanStageRuleText(raw);
    if (cleaned && !seen.has(cleaned)) {
      seen.add(cleaned);
      rules.push(cleaned);
    }
  };

  let inHeadingSection = false;
  let sectionHeadingLevel = 0;
  let inDirectiveBullets = false;
  let directiveParentIndent = -1;

  for (let i = 0; i < overwriteLines.length; i++) {
    const line = overwriteLines[i];
    const trimmed = line.trim();
    const indent = line.length - line.trimStart().length;

    if (STAGE_RULES_HEADING_RE.test(line)) {
      const hm = HEADING_RE.exec(line);
      inHeadingSection = true;
      sectionHeadingLevel = hm ? hm[1].length : 3;
      inDirectiveBullets = false;
      continue;
    }

    const dm = STAGE_RULES_DIRECTIVE_RE.exec(line);
    if (dm) {
      const inlineVal = dm[1].trim();
      inHeadingSection = false;
      if (inlineVal) {
        for (const part of inlineVal.split(/[;；]/)) {
          pushRule(part);
        }
        inDirectiveBullets = false;
      } else {
        inDirectiveBullets = true;
        directiveParentIndent = indent;
      }
      continue;
    }

    if (inHeadingSection) {
      if (!trimmed) continue;
      if (CHECKLIST_RE.test(line) || OVERWRITE_DIRECTIVE_RE.test(line)) {
        inHeadingSection = false;
        continue;
      }
      const hm = HEADING_RE.exec(line);
      if (hm && hm[1].length <= sectionHeadingLevel) {
        inHeadingSection = false;
        continue;
      }
      if (/^(?:[-*•]\s+|\d+[.)、]\s+)/.test(trimmed)) {
        pushRule(trimmed);
      }
      continue;
    }

    if (inDirectiveBullets) {
      if (!trimmed) continue;
      if (
        indent <= directiveParentIndent ||
        CHECKLIST_RE.test(line) ||
        HEADING_RE.test(line) ||
        OVERWRITE_DIRECTIVE_RE.test(line)
      ) {
        inDirectiveBullets = false;
        continue;
      }
      if (/^(?:[-*•]\s+|\d+[.)、]\s+)/.test(trimmed)) {
        pushRule(trimmed);
      }
    }
  }

  return rules;
}

function parseGroupLabel(line) {
  // Match parent bullet heading like "- **Step S1-A（...）**："
  const m = /^\s*[-*]\s+\*\*([^*]+)\*\*/.exec(line);
  if (!m) return null;
  if (CHECKLIST_RE.test(line)) return null;
  return m[1].trim();
}
function parseSingleDirective(lines, directiveName) {
  const re = new RegExp(
    `^\\s*(?:[-*>]\\s*)?(?:\\*\\*|__)?${directiveName}(?:\\*\\*|__)?\\s*[:：]\\s*(?:\\*\\*|__)?(.*)$`,
    "i"
  );
  for (const line of lines) {
    const m = re.exec(line);
    if (!m) continue;
    const cleaned = stripInlineFormatting(m[1]);
    if (cleaned) return cleaned;
  }
  return null;
}

function splitMarkdownTableRow(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return null;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  return inner.split("|").map((cell) => cell.trim());
}

function isTableSeparatorRow(cells) {
  if (!cells || cells.length === 0) return false;
  return cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function parseDomainRouter(immutableLines) {
  const entries = [];
  const tableBounds = [];
  for (let i = 0; i < immutableLines.length - 1; i++) {
    const headerCells = splitMarkdownTableRow(immutableLines[i]);
    const sepCells = splitMarkdownTableRow(immutableLines[i + 1]);
    if (!headerCells || !sepCells || !isTableSeparatorRow(sepCells)) continue;

    // Identify columns flexibly
    const lowerHeaders = headerCells.map((h) => h.toLowerCase());
    const domainCol = lowerHeaders.findIndex((h) => h.includes("领域") || h.includes("domain"));
    const pathCol = lowerHeaders.findIndex((h) => h.includes("路径") || h.includes("path") || h.includes("文档"));
    if (domainCol < 0 || pathCol < 0) continue;

    const triggerCol = lowerHeaders.findIndex((h) => h.includes("触发") || h.includes("trigger") || h.includes("条件"));
    const boundaryCol = lowerHeaders.findIndex((h) => h.includes("边界") || h.includes("boundary") || h.includes("职责"));

    const firstDataRowIdx = i + 2;
    let rowIdx = firstDataRowIdx;
    while (rowIdx < immutableLines.length) {
      const cells = splitMarkdownTableRow(immutableLines[rowIdx]);
      if (!cells || cells.length < Math.max(domainCol, pathCol) + 1) break;
      if (isTableSeparatorRow(cells)) break;
      const domain = stripInlineFormatting(cells[domainCol]);
      const rawDocPath = cells[pathCol];
      const docPath = normalizeRelativeRulePath(rawDocPath);
      if (domain && docPath) {
        entries.push({
          domain,
          trigger: triggerCol >= 0 ? stripInlineFormatting(cells[triggerCol] || "") : "",
          path: docPath,
          boundary: boundaryCol >= 0 ? stripInlineFormatting(cells[boundaryCol] || "") : ""
        });
      }
      rowIdx++;
    }
    tableBounds.push({
      headerRowIdx: i,
      sepRowIdx: i + 1,
      firstDataRowIdx,
      endRowIdx: rowIdx,
      domainCol,
      pathCol,
      minCols: Math.max(domainCol, pathCol) + 1
    });
    i = rowIdx - 1;
  }
  return { entries, tableBounds };
}

/**
 * Validate whether a newly appended line is a well-formed DOMAIN ROUTER table row
 * (non-separator markdown table row with non-empty domain and document path).
 */
export function isValidDomainRouterRow(line, tableBound) {
  if (!line || !tableBound) return false;
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length < tableBound.minCols) return false;
  if (isTableSeparatorRow(cells)) return false;
  const domain = stripInlineFormatting(cells[tableBound.domainCol]);
  const docPath = normalizeRelativeRulePath(cells[tableBound.pathCol]);
  return Boolean(domain && docPath);
}

/**
 * Identify line indices (relative to immutableLines) that belong to the Frozen Ledger.
 * If an explicit Ledger/台账 heading exists, only checklist lines inside that subsection
 * are ledger lines. Otherwise, fallback to any checklist lines inside IMMUTABLE ZONE.
 */
function findLedgerLineIndices(immutableLines) {
  const ledgerIndices = new Set();
  let inLedger = false;
  let ledgerHeadingLevel = 0;
  let foundExplicitLedgerHeading = false;

  for (let i = 0; i < immutableLines.length; i++) {
    const line = immutableLines[i];
    const lm = LEDGER_HEADING_RE.exec(line);
    if (lm) {
      foundExplicitLedgerHeading = true;
      inLedger = true;
      ledgerHeadingLevel = lm[1].length;
      continue;
    }
    if (inLedger) {
      const hm = HEADING_RE.exec(line);
      if (hm && hm[1].length <= ledgerHeadingLevel) {
        inLedger = false;
        continue;
      }
      if (CHECKLIST_RE.test(line)) {
        ledgerIndices.add(i);
      }
    }
  }

  if (!foundExplicitLedgerHeading) {
    for (let i = 0; i < immutableLines.length; i++) {
      if (CHECKLIST_RE.test(immutableLines[i])) {
        ledgerIndices.add(i);
      }
    }
  }

  return ledgerIndices;
}

export function parseChecklistLine(line) {
  const m = CHECKLIST_RE.exec(line);
  if (!m) return null;
  const mark = m[2].toLowerCase();
  const status =
    mark === "x"
      ? "done"
      : mark === "~"
        ? "in_progress"
        : mark === "-"
          ? "dropped"
          : "pending";
  return {
    prefix: m[1],
    mark,
    status,
    checked: status === "done",
    inProgress: status === "in_progress",
    dropped: status === "dropped",
    space: m[3],
    text: m[4].trim(),
    rawBody: m[4]
  };
}

/**
 * Split a checklist item's text into its immutable contract prefix and mutable
 * live progress tail(s) delimited by whitespace-bounded ` → ` or ` -> ` outside
 * inline backticks. Inline arrows inside code spans (e.g. `` `ar-SA→ja-JP` ``)
 * or compact non-spaced arrows (`P0→P5`) remain part of the contract.
 */
export function splitTaskContractAndNote(text) {
  const raw = String(text || "").trim();
  if (!raw) return { contract: "", note: "", latestNote: "" };

  const sepPositions = [];
  let inCode = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === "`") {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    if (ch === "→" || (ch === "-" && raw[i + 1] === ">")) {
      const len = ch === "→" ? 1 : 2;
      const before = i > 0 ? raw[i - 1] : "";
      const after = i + len < raw.length ? raw[i + len] : "";
      if (/\s/.test(before) && /\s/.test(after)) {
        sepPositions.push({ start: i, end: i + len });
        i += len - 1;
      }
    }
  }

  if (sepPositions.length === 0) {
    return { contract: raw, note: "", latestNote: "" };
  }

  const first = sepPositions[0];
  const last = sepPositions[sepPositions.length - 1];
  const contract = raw.slice(0, first.start).trim();
  const note = raw.slice(first.end).trim();
  const latestNote = raw.slice(last.end).trim();
  return { contract: contract || raw, note, latestNote };
}

/**
 * Render a concise single-line summary for pre-digested NEXT headers:
 * collapses multi-hop ` → ` logs to `contract → latestNote` and trims long lines
 * so full todo.md bodies are never duplicated verbatim in the header.
 */
export function formatCompactNextText(text, maxChars = 180) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const { contract, latestNote } = splitTaskContractAndNote(raw);
  const compact = latestNote ? `${contract} → ${latestNote}` : contract;
  if (compact.length <= maxChars) return compact;
  if (latestNote) {
    const tail = latestNote.length > 72 ? `${latestNote.slice(0, 71)}…` : latestNote;
    const headBudget = Math.max(40, maxChars - tail.length - 4);
    const head = contract.length > headBudget ? `${contract.slice(0, headBudget - 1)}…` : contract;
    return `${head} → ${tail}`;
  }
  return `${compact.slice(0, maxChars - 1)}…`;
}

function trimTrailingEmptyLines(lines) {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") {
    end--;
  }
  return lines.slice(0, end);
}

/**
 * Parse a todo.md document into structured dual-zone metadata.
 */
export function parseTodoMd(content) {
  const normalized = normalizeNewlines(content);
  const lines = normalized.split("\n");
  const byteLength = Buffer.byteLength(String(content || ""), "utf8");

  let immutableStart = -1;
  let immutableExplicitEnd = -1;
  let overwriteStart = -1;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (immutableStart < 0 && IMMUTABLE_MARKER_RE.test(line)) {
      immutableStart = i;
      // Include preceding decorative banner comment if present
      if (i > 0 && DECORATIVE_COMMENT_RE.test(lines[i - 1])) {
        immutableStart = i - 1;
      }
      continue;
    }
    if (immutableStart >= 0 && immutableExplicitEnd < 0 && IMMUTABLE_END_RE.test(line)) {
      immutableExplicitEnd = i;
      continue;
    }
    if (overwriteStart < 0 && OVERWRITE_MARKER_RE.test(line)) {
      // Avoid matching the same line as immutableStart
      if (i > immutableStart) {
        overwriteStart = i;
        if (i > 0 && DECORATIVE_COMMENT_RE.test(lines[i - 1]) && i - 1 > immutableStart) {
          overwriteStart = i - 1;
        }
        break;
      }
    }
  }

  const hasImmutableZone = immutableStart >= 0;
  const hasOverwriteZone = overwriteStart >= 0;

  let immutableEnd = lines.length;
  if (immutableExplicitEnd >= 0) {
    immutableEnd = immutableExplicitEnd + 1;
  } else if (hasOverwriteZone) {
    immutableEnd = overwriteStart;
  }

  const rawImmutableLines = hasImmutableZone ? lines.slice(immutableStart, immutableEnd) : [];
  const immutableLines = trimTrailingEmptyLines(rawImmutableLines);
  const overwriteLines = hasOverwriteZone ? lines.slice(overwriteStart) : [];

  const immutableDenyPaths = parseListDirective(
    hasImmutableZone ? immutableLines : lines,
    "DENY_PATHS"
  ).map(normalizeRelativeRulePath).filter(Boolean);
  const stageDenyPaths = hasOverwriteZone
    ? parseListDirective(overwriteLines, "DENY_PATHS").map(normalizeRelativeRulePath).filter(Boolean)
    : [];
  const denyPaths = [...new Set([...immutableDenyPaths, ...stageDenyPaths])];
  const stageRules = hasOverwriteZone ? parseStageRules(overwriteLines) : [];

  const verifyCmd =
    parseSingleDirective(overwriteLines, "VERIFY_CMD") ||
    parseSingleDirective(hasImmutableZone ? immutableLines : lines, "VERIFY_CMD") ||
    parseVerifyFallback(overwriteLines);

  const activeStageTitle = parseActiveStageTitle(overwriteLines);

  const { entries: domainRouter, tableBounds: routerTableBounds } = parseDomainRouter(
    hasImmutableZone ? immutableLines : lines
  );
  const activeDomains = parseListDirective(overwriteLines, "ACTIVE_DOMAINS");
  const rawActivePlan = parseSingleDirective(overwriteLines, "ACTIVE_PLAN");
  const activePlan =
    rawActivePlan && !/^(none|null|无|空|-|n\/a)$/i.test(rawActivePlan)
      ? normalizeRelativeRulePath(rawActivePlan) || null
      : null;

  const ledgerLineIndices = findLedgerLineIndices(immutableLines);
  const ledgerItems = [];
  for (const idx of ledgerLineIndices) {
    const parsed = parseChecklistLine(immutableLines[idx]);
    if (parsed) {
      ledgerItems.push({
        lineIndex: immutableStart + idx,
        relativeIndex: idx,
        checked: parsed.checked,
        text: parsed.text
      });
    }
  }

  const overwriteChecklist = [];
  let currentGroup = null;
  for (let i = 0; i < overwriteLines.length; i++) {
    const line = overwriteLines[i];
    if (/^\s*#{1,6}\s+/.test(line)) {
      currentGroup = null;
      continue;
    }
    const grp = parseGroupLabel(line);
    if (grp) {
      currentGroup = grp;
      continue;
    }
    const parsed = parseChecklistLine(line);
    if (parsed) {
      const indent = parsed.prefix.length - parsed.prefix.trimStart().length;
      overwriteChecklist.push({
        lineIndex: overwriteStart + i,
        status: parsed.status,
        checked: parsed.checked,
        inProgress: parsed.inProgress,
        dropped: parsed.dropped,
        text: parsed.text,
        indent,
        group: indent > 0 ? currentGroup : null
      });
    }
  }

  for (let i = 0; i < overwriteChecklist.length; i++) {
    const curIndent = overwriteChecklist[i].indent;
    let hasChildItems = false;
    for (let j = i + 1; j < overwriteChecklist.length; j++) {
      if (overwriteChecklist[j].indent <= curIndent) break;
      hasChildItems = true;
      break;
    }
    overwriteChecklist[i].hasChildItems = hasChildItems;
  }

  const inProgressItems = overwriteChecklist.filter((item) => item.status === "in_progress");
  const leafInProgressItems = inProgressItems.filter((item) => !item.hasChildItems);
  const pendingItems = overwriteChecklist.filter(
    (item) => item.status === "pending" || item.status === "in_progress"
  );
  const leafPendingItems = pendingItems.filter((item) => !item.hasChildItems);
  const completedItems = overwriteChecklist.filter((item) => item.status === "done");
  const droppedItems = overwriteChecklist.filter((item) => item.status === "dropped");
  // Prefer the latest active leaf [~] (new waves append top-to-bottom and parent containers
  // should not shadow their active leaf child), falling back to the first pending leaf [ ].
  const nextItem =
    leafInProgressItems[leafInProgressItems.length - 1] ||
    inProgressItems[inProgressItems.length - 1] ||
    leafPendingItems[0] ||
    pendingItems[0] ||
    null;

  return {
    byteLength,
    hasImmutableZone,
    hasOverwriteZone,
    immutableStart,
    immutableEnd,
    overwriteStart,
    immutableLines,
    overwriteLines,
    ledgerLineIndices,
    ledgerItems,
    denyPaths,
    stageDenyPaths,
    stageRules,
    verifyCmd,
    activeStageTitle,
    domainRouter,
    routerTableBounds,
    activeDomains,
    activePlan,
    overwriteChecklist,
    inProgressItems,
    leafInProgressItems,
    pendingItems,
    leafPendingItems,
    completedItems,
    droppedItems,
    nextItem,
    stageAllDone: overwriteChecklist.length > 0 && pendingItems.length === 0
  };
}

/**
 * Determine whether a DOMAIN ROUTER entry is active under ACTIVE_DOMAINS.
 */
export function isDomainEntryActive(entry, activeDomains = []) {
  if (!entry || !Array.isArray(activeDomains) || activeDomains.length === 0) {
    return false;
  }
  const entryDomainLower = entry.domain.toLowerCase();
  const entryPathNorm = normalizeRelativeRulePath(entry.path).toLowerCase();
  const entryBaseNoExt = entryPathNorm.split("/").pop()?.replace(/\.md$/i, "") || "";

  for (const rawActive of activeDomains) {
    const token = normalizeRelativeRulePath(rawActive).toLowerCase();
    if (!token) continue;
    if (token === "*" || token === "all") return true;
    if (token === entryDomainLower) return true;
    if (token === entryPathNorm) return true;
    if (entryBaseNoExt && token === entryBaseNoExt) return true;
    if (`docs/domains/${token}.md` === entryPathNorm) return true;
    if (`docs/domains/${token}` === entryPathNorm) return true;
  }
  return false;
}
