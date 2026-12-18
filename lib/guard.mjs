import os from "node:os";
import path from "node:path";
import { MAX_TODO_BYTES } from "./protocol.mjs";
import {
  isValidDomainRouterRow,
  normalizeRelativeRulePath,
  parseChecklistLine,
  parseTodoMd,
  splitTaskContractAndNote
} from "./parser.mjs";

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Simulate edit_file / write_file output on todo.md before the tool executes.
 * Follows AGY edit_file semantics: all Edits match the pre-edit original text.
 */
export function simulateTodoEdit(currentContent, toolName, args = {}) {
  if (toolName === "write_file") {
    const content =
      typeof args.Content === "string"
        ? args.Content
        : typeof args.content === "string"
          ? args.content
          : "";
    const append = Boolean(args.Append ?? args.append);
    if (append && currentContent !== null) {
      return { ok: true, nextContent: currentContent + content };
    }
    return { ok: true, nextContent: content };
  }

  if (toolName === "edit_file") {
    if (currentContent === null) {
      return { ok: false, skipped: true };
    }
    const rawEdits = Array.isArray(args.Edits)
      ? args.Edits
      : Array.isArray(args.edits)
        ? args.edits
        : typeof args.Target === "string" || typeof args.target === "string"
          ? [
              {
                Target: args.Target ?? args.target,
                Replacement: args.Replacement ?? args.replacement ?? ""
              }
            ]
          : [];

    if (rawEdits.length === 0) {
      return { ok: false, skipped: true };
    }

    // Locate all spans against original currentContent (non-overlapping, matching AGY spec)
    const spans = [];
    for (const edit of rawEdits) {
      const target = edit?.Target ?? edit?.target;
      const replacement = edit?.Replacement ?? edit?.replacement ?? "";
      if (typeof target !== "string" || target.length === 0) {
        return { ok: false, skipped: true };
      }
      let searchFrom = 0;
      let foundAny = false;
      while (true) {
        const idx = currentContent.indexOf(target, searchFrom);
        if (idx < 0) break;
        foundAny = true;
        spans.push({ start: idx, end: idx + target.length, replacement: String(replacement) });
        searchFrom = idx + target.length;
      }
      if (!foundAny) {
        // AGY edit_file fails atomically if any Target is missing
        return { ok: false, skipped: true };
      }
    }

    spans.sort((a, b) => a.start - b.start);
    for (let i = 1; i < spans.length; i++) {
      if (spans[i].start < spans[i - 1].end) {
        // Overlapping edits fail atomically in AGY edit_file
        return { ok: false, skipped: true };
      }
    }

    let out = "";
    let cursor = 0;
    for (const span of spans) {
      out += currentContent.slice(cursor, span.start) + span.replacement;
      cursor = span.end;
    }
    out += currentContent.slice(cursor);
    return { ok: true, nextContent: out };
  }

  return { ok: false, skipped: true };
}

function extractChecklistId(text) {
  const m = /^\s*(?:`|\*\*)?([A-Za-z]+\d+(?:[._-][A-Za-z0-9]+)*)(?:`|\*\*)?(?=$|[\s:：(（)）\]】\-—])/.exec(
    String(text || "")
  );
  return m ? m[1].toLowerCase() : null;
}

function cleanMeaningfulReason(raw) {
  return String(raw || "")
    .trim()
    .replace(/^[\s:：\-—–→>()（）\[\]【】|,/]+/, "")
    .replace(/[\s)）\]】.。]+$/, "")
    .trim();
}

function hasExplicitDropReason(oldText, newText) {
  const oldTrim = String(oldText || "").trim();
  const newTrim = String(newText || "").trim();
  if (!newTrim || newTrim === oldTrim) return false;

  if (newTrim.startsWith(oldTrim)) {
    const meaningful = cleanMeaningfulReason(newTrim.slice(oldTrim.length));
    return meaningful.length >= 2;
  }

  // Contract-preserving drop: allows replacing stale ` → ` progress tails with an explicit drop reason
  const { contract: oldContract, note: oldNote } = splitTaskContractAndNote(oldTrim);
  if (oldContract && newTrim.startsWith(oldContract)) {
    const suffix = newTrim.slice(oldContract.length);
    const meaningful = cleanMeaningfulReason(suffix);
    if (meaningful.length < 2) return false;
    if (oldNote && meaningful === cleanMeaningfulReason(oldNote)) return false;
    return true;
  }

  return false;
}

function hasCompactIdDropReason(oldText, newText, oldKey) {
  if (!oldKey) return false;
  const newTrim = String(newText || "").trim();
  if (!newTrim || newTrim === String(oldText || "").trim()) return false;
  // Strip leading task ID + markdown wrappers (e.g. `**L1-V2C**` or `` `S1.2` ``)
  const stripped = newTrim.replace(/^\s*(?:`|\*\*)?[A-Za-z]+\d+(?:[._-][A-Za-z0-9]+)*(?:`|\*\*)?/, "");
  const meaningful = cleanMeaningfulReason(stripped);
  if (meaningful.length < 2) return false;
  // Reject faked drops that merely truncate a substring of the original task title
  const oldLower = String(oldText || "").toLowerCase();
  if (oldLower.includes(meaningful.toLowerCase())) return false;
  return true;
}

/**
 * Validate a proposed mutation of todo.md against:
 * 1. Hard 6144-byte (6 KB) ceiling
 * 2. IMMUTABLE ZONE physical lock (only Frozen Ledger [ ]->[x] + trailing pointer or DOMAIN ROUTER tail append)
 * 3. Same-stage anti-shortcutting ratchet inside OVERWRITE ZONE while unfinished [ ]/[~] items remain:
 *    - Premature Ledger [ ]->[x] blocked until OVERWRITE ZONE clears
 *    - STAGE_RULES and stage DENY_PATHS are append-only until stage cutover
 *    - Unfinished [ ]/[~] items cannot be silently deleted, weakened/rewritten, or dropped [-] without reason
 */
export function validateTodoMutation(currentContent, nextContent, { allowHumanToggle = false } = {}) {
  const nextBytes = Buffer.byteLength(String(nextContent || ""), "utf8");
  if (nextBytes > MAX_TODO_BYTES) {
    return {
      ok: false,
      reason: `[baby-agy:size-lock] todo.md exceeds ${MAX_TODO_BYTES}B (${nextBytes}B); refresh → progress tails in-place, drop stale items as [-] with reason, fold [x]/[-] items, or offload details to docs/domains/.`
    };
  }

  if (currentContent === null) {
    return { ok: true };
  }

  const cur = parseTodoMd(currentContent);
  if (!cur.hasImmutableZone) {
    return { ok: true };
  }

  const nxt = parseTodoMd(nextContent);
  if (!nxt.hasImmutableZone) {
    return {
      ok: false,
      reason: "[baby-agy:immutable-lock] Cannot remove IMMUTABLE ZONE marker."
    };
  }

  if (cur.hasOverwriteZone && !nxt.hasOverwriteZone) {
    return {
      ok: false,
      reason: "[baby-agy:immutable-lock] Cannot remove OVERWRITE ZONE marker."
    };
  }

  if (nxt.immutableLines.length < cur.immutableLines.length) {
    return {
      ok: false,
      reason: `[baby-agy:immutable-lock] Cannot delete lines in IMMUTABLE ZONE (${cur.immutableLines.length}->${nxt.immutableLines.length}). Only Ledger [ ]->[x]+pointer or appending rows to DOMAIN ROUTER is allowed.`
    };
  }

  // Build lookup of DOMAIN ROUTER table end positions (relative to cur.immutableLines)
  const routerEndMap = new Map();
  for (const bound of cur.routerTableBounds || []) {
    routerEndMap.set(bound.endRowIdx, bound);
  }

  // Two-pointer alignment: every existing line must match in order;
  // insertions are allowed ONLY as valid new rows appended at the tail of a DOMAIN ROUTER table.
  let ci = 0;
  let ni = 0;
  let ledgerNewlyCheckedCount = 0;

  const consumeAppendedRouterRows = () => {
    const bound = routerEndMap.get(ci);
    if (!bound) return;
    while (nxt.immutableLines.length - ni > cur.immutableLines.length - ci) {
      if (isValidDomainRouterRow(nxt.immutableLines[ni], bound)) {
        ni++;
      } else {
        break;
      }
    }
  };

  while (ci < cur.immutableLines.length && ni < nxt.immutableLines.length) {
    consumeAppendedRouterRows();
    if (ni >= nxt.immutableLines.length) break;

    const oldLine = cur.immutableLines[ci];
    const newLine = nxt.immutableLines[ni];

    if (oldLine === newLine) {
      ci++;
      ni++;
      continue;
    }

    const absLineNo = cur.immutableStart + ci + 1;
    if (!cur.ledgerLineIndices.has(ci)) {
      return {
        ok: false,
        reason: `[baby-agy:immutable-lock] Cannot edit L${absLineNo} (only Ledger [ ]->[x]+pointer or DOMAIN ROUTER tail row append allowed).`
      };
    }

    const oldItem = parseChecklistLine(oldLine);
    const newItem = parseChecklistLine(newLine);
    if (!oldItem || !newItem || oldItem.prefix !== newItem.prefix) {
      return {
        ok: false,
        reason: `[baby-agy:immutable-lock] Ledger L${absLineNo} structure is immutable.`
      };
    }

    if (newItem.status === "in_progress" || newItem.status === "dropped") {
      return {
        ok: false,
        reason: `[baby-agy:immutable-lock] Ledger L${absLineNo} only allows [ ]->[x]; [~]/[-] forbidden.`
      };
    }

    if (oldItem.checked && !newItem.checked) {
      return {
        ok: false,
        reason: `[baby-agy:immutable-lock] Ledger L${absLineNo} is frozen [x]; cannot uncheck.`
      };
    }

    const oldBody = oldItem.rawBody.trimEnd();
    const newBody = newItem.rawBody.trimEnd();
    if (!newBody.startsWith(oldBody)) {
      return {
        ok: false,
        reason: `[baby-agy:immutable-lock] Ledger L${absLineNo} only allows [ ]->[x] and appending a trailing pointer.`
      };
    }

    if (!oldItem.checked && newItem.checked) {
      ledgerNewlyCheckedCount++;
    }

    ci++;
    ni++;
  }

  // Handle DOMAIN ROUTER table sitting at the very end of IMMUTABLE ZONE
  consumeAppendedRouterRows();

  if (ci !== cur.immutableLines.length || ni !== nxt.immutableLines.length) {
    return {
      ok: false,
      reason: `[baby-agy:immutable-lock] New lines in IMMUTABLE ZONE are allowed only at the tail of DOMAIN ROUTER (${cur.immutableLines.length}->${nxt.immutableLines.length}).`
    };
  }

  // Same-stage anti-shortcutting ratchet inside OVERWRITE ZONE (active only while unfinished [ ]/[~] remain).
  // Once all items in the current stage are resolved (cur.pendingItems.length === 0), OVERWRITE ZONE unlocks
  // for clean replacement into the next stage.
  if (cur.hasOverwriteZone && nxt.hasOverwriteZone && cur.pendingItems.length > 0) {
    // 1. Block premature Ledger [ ] -> [x] while current stage still has unresolved [ ]/[~] items
    //    or when attempting to swap stage headings before clearing the active stage.
    const stageHeadingChanged = Boolean(
      cur.activeStageTitle && nxt.activeStageTitle && cur.activeStageTitle !== nxt.activeStageTitle
    );
    if (ledgerNewlyCheckedCount > 0 && (nxt.pendingItems.length > 0 || stageHeadingChanged)) {
      const firstUnfinished = (nxt.pendingItems[0] || cur.pendingItems[0]).text.slice(0, 64);
      return {
        ok: false,
        reason: `[baby-agy:premature-ledger-tick] Cannot tick Ledger [x] while active stage still has unfinished item(s) ("${firstUnfinished}"). Complete and verify OVERWRITE ZONE items before cutting over.`
      };
    }

    // 2. Same-stage STAGE_RULES & stage DENY_PATHS append-only lock
    for (const oldRule of cur.stageRules || []) {
      const preserved = (nxt.stageRules || []).some((nr) => nr.startsWith(oldRule));
      if (!preserved) {
        return {
          ok: false,
          reason: `[baby-agy:stage-rule-lock] Cannot delete or alter STAGE_RULES mid-stage ("${oldRule.slice(0, 64)}"). Append-only during stage; replace only after all [ ] items are resolved.`
        };
      }
    }
    const nextDenySet = new Set(nxt.denyPaths || []);
    for (const oldDeny of cur.stageDenyPaths || []) {
      if (!nextDenySet.has(oldDeny)) {
        return {
          ok: false,
          reason: `[baby-agy:stage-rule-lock] Cannot remove stage DENY_PATHS (${oldDeny}) mid-stage; replace only on stage cutover.`
        };
      }
    }

    // 3. Anti-scope-cut & anti-rewrite checklist ratchet for unfinished [ ]/[~] items
    const nextItems = nxt.overwriteChecklist || [];
    const matchedNextIndices = new Set();

    for (const oldItem of cur.pendingItems) {
      const oldText = oldItem.text.trim();
      const { contract: oldContract } = splitTaskContractAndNote(oldText);
      let matchedIdx = -1;
      for (let j = 0; j < nextItems.length; j++) {
        if (matchedNextIndices.has(j)) continue;
        const candText = nextItems[j].text.trim();
        const { contract: candContract } = splitTaskContractAndNote(candText);
        if (candText.startsWith(oldText) || (oldContract && candContract.startsWith(oldContract))) {
          matchedIdx = j;
          break;
        }
      }

      if (matchedIdx >= 0) {
        matchedNextIndices.add(matchedIdx);
        const nxtItem = nextItems[matchedIdx];
        if (nxtItem.status === "dropped" && !allowHumanToggle && !hasExplicitDropReason(oldText, nxtItem.text)) {
          return {
            ok: false,
            reason: `[baby-agy:scope-cut] Marking [-] on "${oldText.slice(0, 64)}" requires an explicit drop/supersede reason (e.g. — 原因: ... / — superseded by ...) so scope cuts stay visible.`
          };
        }
        continue;
      }

      const oldKey = extractChecklistId(oldText);
      if (oldKey) {
        // Legitimate refinement: splitting 1 unchecked item (e.g. S1.2) into >=2 unchecked sub-items (S1.2a, S1.2b / S1.2.1, S1.2.2)
        const splitSubItems = nextItems.filter((niItem) => {
          if (niItem.status !== "pending" && niItem.status !== "in_progress") return false;
          const nk = extractChecklistId(niItem.text);
          return Boolean(nk && nk !== oldKey && nk.startsWith(oldKey));
        });
        if (splitSubItems.length >= 2) {
          continue;
        }

        // Compact [-] tombstone for superseded/dropped tasks: keeps task ID + explicit new reason
        // without forcing obsolete 500-900B progress tails to stay inside the 6 KB todo.md budget.
        let compactDropIdx = -1;
        for (let j = 0; j < nextItems.length; j++) {
          if (matchedNextIndices.has(j)) continue;
          if (nextItems[j].status === "dropped" && extractChecklistId(nextItems[j].text) === oldKey) {
            compactDropIdx = j;
            break;
          }
        }
        if (compactDropIdx >= 0) {
          const dropItem = nextItems[compactDropIdx];
          if (allowHumanToggle || hasCompactIdDropReason(oldText, dropItem.text, oldKey)) {
            matchedNextIndices.add(compactDropIdx);
            continue;
          }
          return {
            ok: false,
            reason: `[baby-agy:scope-cut] Marking [-] on "${oldText.slice(0, 64)}" requires an explicit new reason (e.g. — superseded by ...) rather than truncating the original title.`
          };
        }

        // Same task ID still present but contract text was weakened/rewritten
        const rewritten = nextItems.find((niItem) => extractChecklistId(niItem.text) === oldKey);
        if (rewritten) {
          return {
            ok: false,
            reason: `[baby-agy:checklist-rewrite] Cannot rewrite checklist contract "${oldText.slice(0, 64)}" mid-stage. Preserve the contract before \` → \` (refresh progress after \` → \` in-place, or mark [-] with reason).`
          };
        }
      }

      return {
        ok: false,
        reason: `[baby-agy:scope-cut] Cannot silently delete or rewrite unfinished item "${oldText.slice(0, 64)}" mid-stage. Complete it [x], split into sub-items, or mark [-] with an explicit reason.`
      };
    }
  }

  return { ok: true };
}

/**
 * Detect shell commands that obviously overwrite, truncate, move, or delete todo.md.
 */
export function commandOverwritesTodo(commandLine, repoRoot = null) {
  if (!commandLine || typeof commandLine !== "string") return false;

  const todoVariants = ["(?:\\.\\/)?todo\\.md"];
  if (repoRoot) {
    const absPosix = path.resolve(repoRoot, "todo.md").split(path.sep).join("/");
    todoVariants.push(escapeRegExp(absPosix));
  }
  const targetPattern = `(?:["']?(?:${todoVariants.join("|")})["']?)(?=$|[\\s"'&|;)])`;

  const patterns = [
    // Shell output redirection: > todo.md, >> todo.md, >| todo.md, 1> todo.md
    new RegExp(`(?:^|[^\\w-])\\d*>{1,2}\\|?\\s*${targetPattern}`),
    // tee todo.md / tee -a todo.md
    new RegExp(`\\btee\\b(?:\\s+-[a-zA-Z]+)*\\s+${targetPattern}`),
    // sed -i / perl -i in-place edit on todo.md
    new RegExp(`\\b(?:sed|perl)\\b[^\\n|;]*\\s-[a-zA-Z]*i\\b[^\\n|;]*${targetPattern}`),
    // rm / truncate targeting todo.md
    new RegExp(`\\b(?:rm|truncate)\\b[^\\n|;]*${targetPattern}`),
    // mv / cp destination is todo.md
    new RegExp(`\\b(?:mv|cp)\\b[^\\n|;]+\\s+${targetPattern}`),
    // git checkout / restore reverting todo.md
    new RegExp(`\\bgit\\s+(?:checkout|restore)\\b[^\\n|;]*${targetPattern}`),
    // agy-fast CLI edit targeting todo.md
    new RegExp(`\\bagy-fast-mcp\\b[^\\n|;]*--cli\\s+edit\\b[^\\n|;]*${targetPattern}`)
  ];

  return patterns.some((re) => re.test(commandLine));
}

/**
 * Detect shell commands that write/modify business files inside repoRoot
 * (used by bootstrap gate when todo.md does not exist yet).
 */
export function commandWritesBusinessFile(commandLine, repoRoot = null) {
  if (!commandLine || typeof commandLine !== "string") return false;
  const cmd = commandLine.trim();
  if (!cmd) return false;

  // agy-fast CLI edit bypass via shell
  if (/\bagy-fast-mcp\b[^\n|;]*--cli\s+edit\b/.test(cmd)) {
    return true;
  }

  // Mask single/double-quoted payloads so JS/Python/jq comparisons like `a > b` inside quotes never false-trigger
  const unquoted = cmd.replace(/'[^']*'/g, " '' ").replace(/"(?:\\.|[^"\\])*"/g, ' "" ');

  // Extract explicit shell output redirection / tee / sed -i targets
  const writeTargetPatterns = [
    /(?:^|[\s;|&(])(?:\d*)>{1,2}\|?\s+([^\s"'&|;)]+)/g,
    /\btee\b(?:\s+-[a-zA-Z]+)*\s+([^\s"'&|;)]+)/g,
    /\b(?:sed|perl)\b[^\n|;]*\s-[a-zA-Z]*i(?:\S*)?\s+(?:(?:-e\s+)?\S+\s+)*([^\s"'&|;)]+)/g
  ];

  for (const re of writeTargetPatterns) {
    let m;
    while ((m = re.exec(unquoted)) !== null) {
      const rawTarget = m[1];
      if (!rawTarget || rawTarget === "''" || rawTarget === '""') continue;
      if (rawTarget === "/dev/null" || rawTarget.startsWith("&") || rawTarget.startsWith("-")) continue;
      if (rawTarget.startsWith("/tmp/") || rawTarget.startsWith("/var/tmp/")) continue;

      let rel = rawTarget.replace(/^\.\//, "");
      if (path.isAbsolute(rawTarget)) {
        if (!repoRoot) continue;
        const r = path.relative(path.resolve(repoRoot), path.resolve(rawTarget));
        if (!r || r.startsWith("..") || path.isAbsolute(r)) continue;
        rel = r.split(path.sep).join("/");
      }

      if (!isDocOnlyPath(rel)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Check if a repo-relative POSIX path hits any DENY_PATHS prefix.
 */
export function matchDenyPath(relPath, denyPaths = []) {
  if (!relPath || !Array.isArray(denyPaths) || denyPaths.length === 0) return null;
  const norm = normalizeRelativeRulePath(relPath);
  if (!norm) return null;

  for (const rawDeny of denyPaths) {
    const clean = normalizeRelativeRulePath(rawDeny);
    if (!clean) continue;
    if (norm === clean || norm.startsWith(clean + "/")) {
      return clean;
    }
  }
  return null;
}

/**
 * Check if a shell command line references any DENY_PATHS prefix.
 */
export function commandHitsDenyPaths(commandLine, denyPaths = [], repoRoot = null) {
  if (!commandLine || !Array.isArray(denyPaths) || denyPaths.length === 0) return null;
  const rootPrefix = repoRoot ? escapeRegExp(path.resolve(repoRoot).split(path.sep).join("/") + "/") : null;

  for (const rawDeny of denyPaths) {
    const clean = normalizeRelativeRulePath(rawDeny);
    if (!clean) continue;
    const escaped = escapeRegExp(clean);
    const prefixGroup = rootPrefix ? `(?:\\.\\/|${rootPrefix})?` : `(?:\\.\\/)?`;
    const re = new RegExp(`(?:^|[\\s"'=:(])${prefixGroup}${escaped}(?=$|[\\s"'/:;)|&>])`);
    if (re.test(commandLine)) {
      return clean;
    }
  }
  return null;
}

/**
 * Find matching DOMAIN ROUTER entry for a repo-relative path.
 */
export function matchDomainRouterEntry(relPath, domainRouter = []) {
  if (!relPath || !Array.isArray(domainRouter) || domainRouter.length === 0) return null;
  const norm = normalizeRelativeRulePath(relPath).toLowerCase();
  for (const entry of domainRouter) {
    if (normalizeRelativeRulePath(entry.path).toLowerCase() === norm) {
      return entry;
    }
  }
  return null;
}

/**
 * Determine whether the user's latest prompt explicitly requested a domain/doc.
 */
export function userExplicitlyRequestedDomain(lastUserInput, entry) {
  if (!lastUserInput || typeof lastUserInput !== "string" || !entry) return false;
  const inputLower = lastUserInput.toLowerCase();
  const docPathLower = normalizeRelativeRulePath(entry.path).toLowerCase();
  if (docPathLower && inputLower.includes(docPathLower)) {
    return true;
  }
  const baseName = docPathLower.split("/").pop();
  if (baseName && baseName.length >= 4 && inputLower.includes(baseName)) {
    return true;
  }
  const domain = String(entry.domain || "").trim();
  if (!domain) return false;
  // For ASCII identifiers, enforce word boundaries to avoid partial-word false positives
  if (/^[a-z0-9_-]+$/i.test(domain)) {
    if (domain.length < 2) return false;
    const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(domain.toLowerCase())}(?=$|[^a-z0-9_-])`);
    return re.test(inputLower);
  }
  return domain.length >= 2 && inputLower.includes(domain.toLowerCase());
}

/**
 * Classify whether a repo-relative path is a documentation-only file
 * (used by Stop gate to avoid firing on pure docs/todo edits).
 */
export function isDocOnlyPath(relPath) {
  if (!relPath) return true;
  const norm = normalizeRelativeRulePath(relPath).toLowerCase();
  if (norm === "todo.md") return true;
  if (norm === "docs" || norm.startsWith("docs/")) return true;
  if (/\.(?:md|mdx|txt|rst)$/i.test(norm)) return true;
  return false;
}

function splitShellSegments(cmd) {
  const segments = [];
  let cur = "";
  let quote = null;
  let escaped = false;

  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      cur += ch;
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      cur += ch;
      escaped = true;
      continue;
    }
    if (quote === '"') {
      cur += ch;
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&") {
      if (cur.trim()) segments.push(cur.trim());
      cur = "";
      if ((ch === "|" && cmd[i + 1] === "|") || (ch === "&" && cmd[i + 1] === "&")) {
        i++;
      }
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) segments.push(cur.trim());
  return segments;
}

function tokenizeShellSegment(seg) {
  const tokens = [];
  let cur = "";
  let quote = null;
  let escaped = false;
  let hasToken = false;

  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      hasToken = true;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      hasToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
      } else {
        cur += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(cur);
        cur = "";
        hasToken = false;
      }
      continue;
    }
    cur += ch;
    hasToken = true;
  }
  if (hasToken) tokens.push(cur);
  return tokens;
}

function inspectShellForGitGuard(commandLine, repoRoot, depth) {
  if (!commandLine || typeof commandLine !== "string" || depth > 2) return null;
  const segments = splitShellSegments(commandLine);
  const tmpDir = os.tmpdir().replace(/\/+$/, "");
  const resolvedRoot = repoRoot ? path.resolve(repoRoot).replace(/\/+$/, "") : null;

  for (const seg of segments) {
    const tokens = tokenizeShellSegment(seg);
    let idx = 0;
    // Skip leading env assignments (FOO=bar) and wrapper commands (sudo, env, command)
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        idx++;
        continue;
      }
      if (t === "sudo" || t === "env" || t === "command") {
        idx++;
        while (idx < tokens.length && tokens[idx].startsWith("-")) idx++;
        continue;
      }
      break;
    }
    if (idx >= tokens.length) continue;

    const cmd = path.basename(tokens[idx]);
    const rest = tokens.slice(idx + 1);

    // Unwrap `sh -c "..."` / `bash -lc "..."`
    if (cmd === "sh" || cmd === "bash" || cmd === "zsh") {
      for (let i = 0; i < rest.length - 1; i++) {
        if (/^-[a-zA-Z]*c$/.test(rest[i])) {
          const nested = inspectShellForGitGuard(rest[i + 1], repoRoot, depth + 1);
          if (nested) return nested;
        }
      }
      continue;
    }

    if (cmd === "git") {
      let gi = 0;
      while (gi < rest.length && rest[gi].startsWith("-")) {
        const flag = rest[gi];
        gi++;
        if ((flag === "-C" || flag === "-c" || flag === "--git-dir" || flag === "--work-tree") && gi < rest.length) {
          gi++;
        }
      }
      const sub = rest[gi] || "";
      const subArgs = rest.slice(gi + 1);

      if (sub === "reset" && subArgs.includes("--hard")) {
        return "git reset --hard";
      }

      if (sub === "checkout") {
        const ddIdx = subArgs.indexOf("--");
        const pathArgs = ddIdx >= 0 ? subArgs.slice(ddIdx + 1) : subArgs.filter((a) => !a.startsWith("-"));
        if (pathArgs.some((a) => a === "." || a === "./")) {
          return "git checkout .";
        }
      }

      if (sub === "restore") {
        const nonFlags = subArgs.filter((a) => !a.startsWith("-") && a !== "--");
        if (nonFlags.some((a) => a === "." || a === "./")) {
          return "git restore .";
        }
      }

      if (sub === "clean") {
        const hasForce = subArgs.some((a) => a === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
        const hasDryRun = subArgs.some((a) => a === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(a));
        if (hasForce && !hasDryRun) {
          return "git clean -f";
        }
      }

      if (sub === "push") {
        const hasForce = subArgs.some((a) => a === "--force" || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(a));
        if (hasForce) {
          return "git push --force";
        }
      }
      continue;
    }

    if (cmd === "rm") {
      let recursive = false;
      let force = false;
      const targets = [];
      let endOfOpts = false;
      for (const tok of rest) {
        if (!endOfOpts && tok === "--") {
          endOfOpts = true;
          continue;
        }
        if (!endOfOpts && tok.startsWith("-")) {
          if (tok === "--recursive") recursive = true;
          else if (tok === "--force") force = true;
          else if (/^-[a-zA-Z]+$/.test(tok)) {
            if (/[rR]/.test(tok)) recursive = true;
            if (/f/.test(tok)) force = true;
          }
          continue;
        }
        targets.push(tok);
      }

      if (recursive && force) {
        for (const t of targets) {
          if (!t) continue;
          const cleanT = t.replace(/\/+$/, "") || "/";
          if (resolvedRoot && path.isAbsolute(cleanT) && path.resolve(cleanT) === resolvedRoot) {
            return `rm -rf ${t}`;
          }
          if (
            t.startsWith("/tmp/") ||
            t.startsWith("/var/tmp/") ||
            (tmpDir && t.startsWith(tmpDir + "/"))
          ) {
            continue;
          }
          if (
            cleanT === "." ||
            cleanT === ".." ||
            cleanT === "/" ||
            cleanT === "/*" ||
            cleanT === "~" ||
            cleanT === "*" ||
            cleanT === "./*"
          ) {
            return `rm -rf ${t}`;
          }
        }
      }
    }
  }

  return null;
}

/**
 * Destructive Git / Shell fuse (inspired by omp gitGuard).
 * Quote-aware command tokenizer: catches quoted targets (`rm -rf "."`, `bash -c "git reset --hard"`)
 * while never false-triggering on `echo "..."` / `rg '...'`.
 */
export function commandHitsGitGuard(commandLine, repoRoot = null) {
  return inspectShellForGitGuard(commandLine, repoRoot, 0);
}

// Strictly commands whose behavior is 100% covered by native `read_file`.
// `tail` is intentionally excluded because `read_file` cannot read backwards from EOF.
const BASH_READ_CMDS = new Set(["cat", "head", "nl", "less", "more"]);
const BASH_SEARCH_CMDS = new Set(["grep", "egrep", "fgrep", "rg", "find"]);
const SED_LINE_PRINT_EXPR_RE = /^\d+(?:,(?:\d+|\$))?p$/;

function hasUnquotedRedirection(seg) {
  let quote = null;
  let escaped = false;
  for (let i = 0; i < seg.length; i++) {
    const ch = seg[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">" || ch === "<") return true;
  }
  return false;
}

/**
 * omp-style bashInterceptor: catches standalone shell file-read commands (`cat`, `head`, `tail`,
 * `nl`, `sed -n`) and redirects them to native `read_file` (7ms, 0 cloud review, tracked by
 * enforceSeenLines). Never blocks pipelines, redirections, `tail -f`, or `/dev/`/`/proc/`/`/tmp/`.
 * Optional `BABY_AGY_INTERCEPT_SEARCH=1` also intercepts standalone `grep`/`rg`/`find`.
 */
export function commandHitsBashInterceptor(commandLine, env = process.env) {
  if (!commandLine || typeof commandLine !== "string") return null;
  if (env?.BABY_AGY_BASH_INTERCEPTOR === "0") return null;

  const segments = splitShellSegments(commandLine);
  // Only intercept standalone single commands (pipelines like `cat a | wc -l` are legitimate)
  if (segments.length !== 1) return null;
  const seg = segments[0];
  if (hasUnquotedRedirection(seg)) return null;

  const tokens = tokenizeShellSegment(seg);
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  if (idx >= tokens.length) return null;

  const cmd = path.basename(tokens[idx]);
  const args = tokens.slice(idx + 1);
  const nonFlags = args.filter((a) => a && !a.startsWith("-"));

  if (BASH_READ_CMDS.has(cmd)) {
    if (nonFlags.length === 0) return null;
    if (nonFlags.some((t) => t === "-" || t.startsWith("/dev/") || t.startsWith("/proc/") || t.startsWith("/tmp/"))) {
      return null;
    }
    return {
      cmd,
      suggestion: "Use read_file (StartLine/EndLine) instead of shell file dumps so reads are fast, bounded, and tracked by enforceSeenLines."
    };
  }

  if (cmd === "sed") {
    const isQuiet = args.includes("-n") && !args.some((a) => /^-[a-zA-Z]*i/.test(a));
    if (isQuiet) {
      // Extract expression (either `-e <expr>` or first non-flag arg) and only intercept pure line-range prints (e.g. `1,50p`)
      let expr = null;
      let target = null;
      const eIdx = args.indexOf("-e");
      if (eIdx >= 0 && eIdx + 1 < args.length) {
        expr = args[eIdx + 1];
        const remaining = args.filter((_, i) => i !== eIdx && i !== eIdx + 1 && !args[i].startsWith("-"));
        target = remaining[remaining.length - 1] || null;
      } else if (nonFlags.length >= 2) {
        expr = nonFlags[0];
        target = nonFlags[nonFlags.length - 1];
      }
      if (
        expr &&
        target &&
        SED_LINE_PRINT_EXPR_RE.test(expr.trim()) &&
        !target.startsWith("/dev/") &&
        !target.startsWith("/proc/") &&
        !target.startsWith("/tmp/")
      ) {
        return {
          cmd: "sed -n",
          suggestion: "Use read_file (StartLine/EndLine) instead of `sed -n` for bounded line reads tracked by enforceSeenLines."
        };
      }
    }
  }

  if (env?.BABY_AGY_INTERCEPT_SEARCH === "1" && BASH_SEARCH_CMDS.has(cmd)) {
    if (cmd === "find" && args.some((a) => a === "-exec" || a === "-execdir" || a === "-delete" || a === "-ok")) {
      return null;
    }
    return {
      cmd,
      suggestion: "Use batch_search instead of standalone shell grep/rg/find."
    };
  }

  return null;
}

const SECRET_PLACEHOLDER_RE = /(?:example|dummy|sample|placeholder|your[_-]|xxxx|00000000|12345678|redacted|fake|mock)/i;
const HIGH_CONFIDENCE_SECRET_PATTERNS = [
  // PEM private key requires header + actual Base64 key body (avoids false positives on docs/examples showing only the header)
  {
    kind: "Private Key",
    re: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----\r?\n(?:(?:Proc-Type|DEK-Info):[^\r\n]+\r?\n)*\r?\n?[A-Za-z0-9+/]{24,}={0,2}/
  },
  { kind: "GitHub Token", re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/ },
  { kind: "GitHub Fine-Grained PAT", re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/ },
  { kind: "AWS Access Key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: "Anthropic API Key", re: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/ },
  { kind: "OpenAI API Key", re: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}\b/ },
  { kind: "Google API Key", re: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { kind: "Slack Token", re: /\bxox[baprs]-[0-9A-Za-z-]{20,}\b/ },
  { kind: "Stripe Live Key", re: /\b(?:sk|rk)_live_[0-9A-Za-z]{20,}\b/ }
];

/**
 * Scan written/edited text for high-confidence hardcoded credentials.
 * Never echoes the raw secret value back in diagnostics.
 */
export function detectHardcodedSecrets(text) {
  if (!text || typeof text !== "string") return null;
  for (const { kind, re } of HIGH_CONFIDENCE_SECRET_PATTERNS) {
    const m = re.exec(text);
    if (!m) continue;
    const matched = m[0];
    if (SECRET_PLACEHOLDER_RE.test(matched)) continue;
    return { kind };
  }
  return null;
}

const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist|defaults?)$/i;

/**
 * Identify sensitive local credential files (.env, private keys, .npmrc/.netrc).
 */
export function isSensitiveSecretFilePath(relPath) {
  if (!relPath || typeof relPath !== "string") return false;
  const norm = normalizeRelativeRulePath(relPath);
  if (!norm) return false;
  if (SAFE_ENV_TEMPLATE_RE.test(norm)) return false;
  const base = path.basename(norm).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) return true;
  if (base === ".npmrc" || base === ".netrc" || base === "credentials.json") return true;
  if (base === "id_rsa" || base === "id_ed25519" || base === "id_ecdsa") return true;
  if (/\.(?:pem|key|p12|pfx)$/i.test(base)) return true;
  return false;
}
