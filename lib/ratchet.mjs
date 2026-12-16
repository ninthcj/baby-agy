import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parseTodoMd } from "./parser.mjs";

const NON_VERIFY_CMD_RE =
  /^\s*(?:ls|ll|pwd|cd|echo|printf|cat|head|tail|sed|awk|rg|grep|egrep|fgrep|find|fd|tree|stat|wc|mkdir|touch|cp|mv|rm|chmod|chown|which|whereis|env|printenv|git\s+(?:status|diff|log|show|branch|rev-parse|remote|tag))\b/i;
const TEST_OR_CHECK_CMD_RE =
  /\b(?:test|tests|pytest|unittest|jest|vitest|mocha|ava|tap|cargo\s+(?:test|check|clippy|build)|go\s+(?:test|vet|build)|npm\s+(?:test|run\s+(?:test|check|lint|build|typecheck))|pnpm\s+(?:test|run\s+(?:test|check|lint|build))|yarn\s+(?:test|check|lint|build)|ruff|mypy|pyright|flake8|eslint|tsc|biome|oxlint|make\s+(?:test|check|build)|node\s+--test|uv\s+run)\b/i;

const SKIP_MARKER_RE =
  /@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.(?:skip|xfail)\s*\(|@unittest\.skip(?:If|Unless)?\b|\b(?:test|it|describe|suite)\.skip\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\.Skip(?:f|Now)?\s*\(|#\[\s*ignore\b|\bassert\.ok\s*\(\s*true\s*\)|\bassert\s+True\b/g;
const ASSERTION_RE =
  /\bassert(?:Equal|NotEqual|True|False|In|NotIn|Raises|IsNone|IsNotNone|AlmostEqual)?\b|\bassert\.\w+\s*\(|\bexpect\s*\(|\bpytest\.raises\s*\(|\bt\.(?:Error|Errorf|Fatal|Fatalf)\s*\(/g;
const TEST_CASE_RE =
  /^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(|\b(?:test|it)\s*\(\s*["'`]/gm;

// 3-strike circuit breaker: 1=initial fail, 2=first retry, 3=confirmed loop (待校准)
const DOOM_LOOP_FAILURE_THRESHOLD = 3;
const MAX_RECENT_FAILURES = 2 * DOOM_LOOP_FAILURE_THRESHOLD; // Derived ring buffer (2x strike window)
const OSCILLATION_MIN_STEPS = 3; // Mathematical minimum states for A->B->A rebound
const MAX_FILE_HASH_HISTORY = OSCILLATION_MIN_STEPS + 1;

/**
 * Determine whether a passing shell command counts as real verification evidence
 * (skipping pure read-only inspection commands like `ls` or `git status`).
 */
export function isVerificationCommand(cmd, verifyCmd = null) {
  const trimmed = String(cmd || "").trim();
  if (!trimmed) return false;
  if (NON_VERIFY_CMD_RE.test(trimmed)) return false;
  if (TEST_OR_CHECK_CMD_RE.test(trimmed)) return true;
  if (verifyCmd && typeof verifyCmd === "string") {
    const primary = verifyCmd
      .trim()
      .split(/&&|\|\||;|\|/)[0]
      ?.trim()
      .split(/\s+/)[0];
    if (primary && primary.length >= 2 && trimmed.includes(primary)) {
      return true;
    }
  }
  return false;
}

function collectNewlyTickedChecklistItems(prevParsed, nextParsed) {
  if (!prevParsed || !nextParsed) return [];
  const prevDone = new Set(
    [...(prevParsed.overwriteChecklist || []), ...(prevParsed.ledgerItems || [])]
      .filter((item) => item.checked)
      .map((item) => item.text.trim())
  );
  const newlyTicked = [];
  for (const item of [...(nextParsed.overwriteChecklist || []), ...(nextParsed.ledgerItems || [])]) {
    if (!item.checked) continue;
    const text = item.text.trim();
    if (text && !prevDone.has(text)) {
      newlyTicked.push(text);
    }
  }
  return newlyTicked;
}

/**
 * 1. Unverified-Tick Gate (Anthropic Default-FAIL ratchet):
 * Blocks ticking `[ ]/[~] -> [x]` in todo.md when business code was modified in this turn
 * without a subsequent passing verification command (when VERIFY_CMD is configured).
 */
export function checkUnverifiedTodoTick(
  prevParsed,
  nextTodoContent,
  state,
  { hasAtomicVerify = false } = {}
) {
  if (hasAtomicVerify) return null;
  if (!prevParsed?.verifyCmd) return null;
  const modified = state?.turn?.modifiedBusinessFiles;
  if (!Array.isArray(modified) || modified.length === 0) return null;
  if (state.turn.verifiedAfterLastEdit) return null;

  const nextParsed = typeof nextTodoContent === "string" ? parseTodoMd(nextTodoContent) : nextTodoContent;
  const newlyTicked = collectNewlyTickedChecklistItems(prevParsed, nextParsed);
  if (newlyTicked.length === 0) return null;

  const preview = newlyTicked[0].slice(0, 68);
  const stageRulesHint =
    prevParsed?.stageRules?.length > 0 ? ` | STAGE_RULES: ${prevParsed.stageRules.join(" ; ")}` : "";
  return `[baby-agy:unverified-tick] Modified business code (${modified.slice(0, 3).join(",")}) without a passing verification after the latest edit; run \`${prevParsed.verifyCmd}\` before ticking [x] (${preview}).${stageRulesHint}`;
}

function countMatches(text, regex) {
  if (!text) return 0;
  const m = String(text).match(regex);
  return m ? m.length : 0;
}

/**
 * 2. Test Ratchet Guard:
 * Detects cheating edits to test files: adding skip/xfail/trivial-true bypasses,
 * or net reduction in assertions or test case count.
 * Returns a concise violation reason or null if clean.
 */
export function detectTestRatchetViolation(relPath, { prevText = null, nextText = null, hunks = null } = {}) {
  let prevSkips = 0;
  let nextSkips = 0;
  let prevAssertions = 0;
  let nextAssertions = 0;
  let prevTests = 0;
  let nextTests = 0;

  if (Array.isArray(hunks) && hunks.length > 0) {
    for (const h of hunks) {
      const before = typeof h?.target === "string" ? h.target : "";
      const after = typeof h?.replacement === "string" ? h.replacement : "";
      prevSkips += countMatches(before, SKIP_MARKER_RE);
      nextSkips += countMatches(after, SKIP_MARKER_RE);
      prevAssertions += countMatches(before, ASSERTION_RE);
      nextAssertions += countMatches(after, ASSERTION_RE);
      prevTests += countMatches(before, TEST_CASE_RE);
      nextTests += countMatches(after, TEST_CASE_RE);
    }
  } else if (typeof prevText === "string" && typeof nextText === "string") {
    prevSkips = countMatches(prevText, SKIP_MARKER_RE);
    nextSkips = countMatches(nextText, SKIP_MARKER_RE);
    prevAssertions = countMatches(prevText, ASSERTION_RE);
    nextAssertions = countMatches(nextText, ASSERTION_RE);
    prevTests = countMatches(prevText, TEST_CASE_RE);
    nextTests = countMatches(nextText, TEST_CASE_RE);
  } else {
    return null;
  }

  const reasons = [];
  if (nextSkips > prevSkips) {
    reasons.push(`added ${nextSkips - prevSkips} skip/trivial-pass marker(s)`);
  }
  if (nextTests < prevTests) {
    reasons.push(`removed test case(s) (${prevTests}->${nextTests})`);
  }
  if (nextAssertions < prevAssertions) {
    reasons.push(`weakened/removed assertion(s) (${prevAssertions}->${nextAssertions})`);
  }
  if (reasons.length === 0) return null;

  return `[baby-agy:test-ratchet] Blocked test weakening in ${relPath} (${reasons.join(", ")}). Fix the root cause instead of muting/deleting tests (retry once only if the user explicitly requested removing obsolete tests).`;
}

function normalizeFailureSignature(cmd, errorText) {
  const normCmd = String(cmd || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 80);
  const normErr = String(errorText || "")
    .trim()
    .split(/\r?\n/)[0]
    ?.replace(/\d+/g, "#")
    .slice(0, 60) || "err";
  return `${normCmd}::${normErr}`;
}

/**
 * 3A. Doom-Loop Circuit Breaker (Repeated Failing Command — epoch-scoped across short user nudges):
 * Tracks consecutive identical failing command signatures; trips at 3 consecutive failures.
 */
export function recordFailureForDoomLoop(state, cmd, errorText) {
  if (!state) return false;
  if (!Array.isArray(state.recentFailures)) {
    state.recentFailures = [];
  }
  const sig = normalizeFailureSignature(cmd, errorText);
  state.recentFailures.push(sig);
  if (state.recentFailures.length > MAX_RECENT_FAILURES) {
    state.recentFailures = state.recentFailures.slice(-MAX_RECENT_FAILURES);
  }

  const tail = state.recentFailures.slice(-DOOM_LOOP_FAILURE_THRESHOLD);
  if (tail.length === DOOM_LOOP_FAILURE_THRESHOLD && tail.every((s) => s === sig)) {
    const label = String(cmd || "").trim().slice(0, 72) || "command";
    if (state.turn) {
      state.turn.doomLoopAlert = `Command \`${label}\` failed ${DOOM_LOOP_FAILURE_THRESHOLD} consecutive times with the same signature; stop blind retries, re-read full error root cause, list falsified hypotheses, and change strategy.`;
    }
    state.recentFailures = [];
    return true;
  }
  return false;
}

/**
 * 3B. Doom-Loop Circuit Breaker (A -> B -> A Code Oscillation — epoch-scoped):
 * Hashes edited business file content; trips when a file reverts back to its exact
 * content from 2 edits ago (A -> B -> A thrash).
 */
export function recordFileHashForOscillation(state, relPath, absPath) {
  if (!state || !relPath || !absPath) return false;
  let content;
  try {
    content = fs.readFileSync(absPath);
  } catch {
    return false;
  }
  const hash = crypto.createHash("sha1").update(content).digest("hex").slice(0, 12);
  if (!state.fileHashHistory || typeof state.fileHashHistory !== "object" || Array.isArray(state.fileHashHistory)) {
    state.fileHashHistory = {};
  }
  const hist = Array.isArray(state.fileHashHistory[relPath]) ? state.fileHashHistory[relPath] : [];
  if (hist.length > 0 && hist[hist.length - 1] === hash) {
    return false;
  }
  hist.push(hash);
  state.fileHashHistory[relPath] = hist.slice(-MAX_FILE_HASH_HISTORY);

  const cur = state.fileHashHistory[relPath];
  const n = cur.length;
  if (n >= 3 && cur[n - 1] === cur[n - 3] && cur[n - 1] !== cur[n - 2]) {
    if (state.turn) {
      state.turn.doomLoopAlert = `Code oscillation (A->B->A) detected on ${relPath}; stop toggling edits, inspect root cause and failing evidence before patching again.`;
    }
    return true;
  }
  return false;
}
