import fs from "node:fs";
import path from "node:path";
import { isDomainEntryActive, normalizeRelativeRulePath } from "./parser.mjs";
import { matchDenyPath } from "./guard.mjs";

const CODE_OR_CONFIG_EXT_RE =
  /\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|c|cc|cpp|h|hpp|rb|php|swift|cs|vue|svelte|html|css|scss|json|yaml|yml|toml|sql|sh|bash|zsh|md)$/i;
const DISALLOWED_PATH_CHARS_RE = /[\s*?<>~$|()[\]=]|::|:\/\/|\.\./;
const FENCED_CODE_RE = /```[\s\S]*?```/g;
const INLINE_CODE_RE = /`([^`\n]{2,180})`/g;

/**
 * Expand a single brace group such as `lib/{handlers,protocol}.mjs`.
 * Returns [] if malformed or containing nested braces.
 */
export function expandBracePath(rawToken) {
  const token = String(rawToken || "").trim();
  if (!token) return [];
  const open = token.indexOf("{");
  const close = token.indexOf("}");
  if (open < 0 && close < 0) return [token];
  if (open < 0 || close < open || token.indexOf("{", open + 1) >= 0 || token.indexOf("}", close + 1) >= 0) {
    return [];
  }
  const prefix = token.slice(0, open);
  const suffix = token.slice(close + 1);
  const inner = token.slice(open + 1, close);
  const parts = inner
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return [];
  return parts.map((p) => `${prefix}${p}${suffix}`);
}

function normalizeCandidateToken(raw) {
  let s = String(raw || "").trim();
  if (!s) return "";
  // Strip line-range suffix (e.g. lib/foo.mjs:10-20) or anchor (#L10)
  s = s.replace(/#[^#]*$/, "").replace(/:\d+(?:-\d+)?$/, "");
  s = s.replace(/^["'`]+|["'`,;:.]+$/g, "").trim();
  s = s.replace(/\\/g, "/").replace(/^\.\//, "");
  return s;
}

function splitOutsideBraces(text) {
  const out = [];
  let cur = "";
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") {
      depth++;
      cur += ch;
    } else if (ch === "}") {
      depth = Math.max(0, depth - 1);
      cur += ch;
    } else if (depth === 0 && /[\s,，;；+]/.test(ch)) {
      if (cur.trim()) out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

function extractBoundaryRules(boundaryText) {
  if (!boundaryText || typeof boundaryText !== "string") return [];
  const rawTokens = new Set();
  for (const m of boundaryText.matchAll(/`([^`\n]+)`/g)) {
    rawTokens.add(m[1].trim());
  }
  // Also scan plain comma/space-separated path-like tokens (preserving commas inside {a,b})
  const stripped = boundaryText.replace(/`[^`\n]+`/g, " ");
  for (const trimmed of splitOutsideBraces(stripped)) {
    if (trimmed && (trimmed.includes("/") || CODE_OR_CONFIG_EXT_RE.test(trimmed))) {
      rawTokens.add(trimmed);
    }
  }

  const rules = [];
  for (const raw of rawTokens) {
    const norm = normalizeCandidateToken(raw);
    if (!norm || norm.startsWith("/") || norm.includes("://") || norm.includes("..")) continue;
    const expanded = expandBracePath(norm);
    for (const item of expanded) {
      if (!item) continue;
      if (item.endsWith("/*")) {
        const dir = item.slice(0, -2).replace(/\/+$/, "");
        if (dir) rules.push({ kind: "dir", value: dir });
      } else if (item.endsWith("/")) {
        const dir = item.replace(/\/+$/, "");
        if (dir) rules.push({ kind: "dir", value: dir });
      } else if (!item.includes("*") && !item.includes("?")) {
        rules.push({ kind: "exact", value: item });
      }
    }
  }
  return rules;
}

function fileMatchesBoundaryRules(relFile, rules) {
  for (const rule of rules) {
    if (rule.kind === "exact" && relFile === rule.value) return true;
    if (rule.kind === "dir" && (relFile === rule.value || relFile.startsWith(`${rule.value}/`))) {
      return true;
    }
  }
  return false;
}

/**
 * Resolve exact docs affected by a set of modified repo-relative files using DOMAIN ROUTER boundaries.
 * Falls back to ACTIVE_DOMAINS when no boundary matches; prepends ACTIVE_PLAN when declared.
 */
export function resolveAffectedDocsForFiles(modifiedFiles = [], parsed = null) {
  if (!parsed) {
    return { docs: [], matchedByBoundary: false };
  }
  const files = Array.isArray(modifiedFiles)
    ? modifiedFiles.map((f) => normalizeRelativeRulePath(f)).filter(Boolean)
    : [];

  const matched = [];
  if (files.length > 0 && Array.isArray(parsed.domainRouter)) {
    for (const entry of parsed.domainRouter) {
      const rules = extractBoundaryRules(entry.boundary);
      if (rules.length === 0) continue;
      if (files.some((f) => fileMatchesBoundaryRules(f, rules))) {
        if (entry.path && !matched.includes(entry.path)) {
          matched.push(entry.path);
        }
      }
    }
  }

  const matchedByBoundary = matched.length > 0;
  const baseDocs = matchedByBoundary
    ? matched
    : (parsed.domainRouter || [])
        .filter((entry) => isDomainEntryActive(entry, parsed.activeDomains))
        .map((entry) => entry.path)
        .filter(Boolean);

  const docs = [];
  if (parsed.activePlan) {
    docs.push(parsed.activePlan);
  }
  for (const d of baseDocs) {
    if (!docs.includes(d)) docs.push(d);
  }
  return { docs, matchedByBoundary };
}

const DEFAULT_MAX_DRIFT_ISSUES = 5; // 1-shot alert display cap (待校准)

/**
 * 10ms deterministic broken-path probe: scans ONLY current-truth docs
 * (DOMAIN ROUTER paths + ACTIVE_DOMAINS docs) for backticked concrete repo file paths
 * that no longer exist on disk. Never scans OVERWRITE ZONE or ACTIVE_PLAN bodies so
 * planned future files never cause false positives.
 */
export function findBrokenDocPaths(repoRoot, parsed, { maxIssues = DEFAULT_MAX_DRIFT_ISSUES } = {}) {
  if (!repoRoot || !parsed) return [];
  const denyPaths = Array.isArray(parsed.denyPaths) ? parsed.denyPaths : [];
  const issues = [];
  const seen = new Set();

  const recordIssue = (doc, brokenPath) => {
    const key = `${doc}::${brokenPath}`;
    if (seen.has(key) || issues.length >= maxIssues) return;
    seen.add(key);
    issues.push({ doc, brokenPath });
  };

  // 1. Verify DOMAIN ROUTER registered doc paths exist on disk
  for (const entry of parsed.domainRouter || []) {
    const docPath = normalizeRelativeRulePath(entry.path);
    if (!docPath || matchDenyPath(docPath, denyPaths)) continue;
    const abs = path.join(repoRoot, docPath);
    if (!fs.existsSync(abs)) {
      recordIssue("todo.md", docPath);
    }
  }

  // 2. Scan active domain docs for dead concrete repo file paths
  const activeDocs = (parsed.domainRouter || [])
    .filter((entry) => isDomainEntryActive(entry, parsed.activeDomains))
    .map((entry) => normalizeRelativeRulePath(entry.path))
    .filter(Boolean);

  for (const docRel of activeDocs) {
    if (issues.length >= maxIssues) break;
    if (matchDenyPath(docRel, denyPaths)) continue;
    const absDoc = path.join(repoRoot, docRel);
    let content;
    try {
      content = fs.readFileSync(absDoc, "utf8");
    } catch {
      continue;
    }

    const bodyNoFences = content.replace(FENCED_CODE_RE, " ");
    for (const m of bodyNoFences.matchAll(INLINE_CODE_RE)) {
      if (issues.length >= maxIssues) break;
      const raw = normalizeCandidateToken(m[1]);
      if (!raw || raw.startsWith("/") || raw.startsWith(".") || !raw.includes("/")) continue;
      if (DISALLOWED_PATH_CHARS_RE.test(raw)) continue;

      const expanded = expandBracePath(raw);
      if (expanded.length === 0) continue;
      for (const candidate of expanded) {
        if (issues.length >= maxIssues) break;
        if (!candidate.includes("/") || !CODE_OR_CONFIG_EXT_RE.test(candidate)) continue;
        if (matchDenyPath(candidate, denyPaths)) continue;
        if (!fs.existsSync(path.join(repoRoot, candidate))) {
          recordIssue(docRel, candidate);
        }
      }
    }
  }

  return issues;
}
