import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MAX_TODO_BYTES } from "./protocol.mjs";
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
// Dead-end tombstone budget derived from MAX_TODO_BYTES (1/8 = 768B, half of WIP/UserSpine 1536B)
const DEAD_ENDS_INJECT_BUDGET_BYTES = Math.floor(MAX_TODO_BYTES / 8);
const DEAD_ENDS_MIN_REPEAT_COUNT = 2; // Mathematical minimum for a repeated failure

const BACKGROUNDED_RESULT_RE = /\b(?:still running in the background|running in the background|backgrounded|TaskId:)\b/i;
const EXIT_NONZERO_RE = /Command exited with code ([1-9]\d*)\b/;
const RUN_CHECKS_FAIL_RE = /(?:^## \[FAIL\]|\[VERIFY FAIL\]|\bChecks:\s*\d+\/\d+\s+passed.*\bfailed\b)/im;
const HIGH_SIGNAL_ERROR_LINE_RE =
  /(?:Error:|Exception:|AssertionError|FAILED\s+|ModuleNotFoundError|SyntaxError|TypeError|ValueError|NameError|AttributeError|ImportError|KeyError|IOException|OperationalError|PermissionError|Cannot find module|error\[E\d+\]|\[FAIL\])/i;
const GENERIC_TRACEBACK_HEADER_RE = /^\s*(?:Traceback \(most recent call last\):|Command exited with code \d+\.?|Command output:?)\s*$/i;

/**
 * Extract the most informative error line from a failing tool error/result payload.
 * Scans bottom-up because Python, Node, pytest, Rust, and Go print root causes at the tail.
 */
export function extractMeaningfulErrorLine(errorText, resultText = "", exitCode = null) {
  const combined = [String(resultText || ""), String(errorText || "")].filter(Boolean).join("\n");
  const lines = combined
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !GENERIC_TRACEBACK_HEADER_RE.test(l) && !/^[-=]{4,}$/.test(l));

  for (let i = lines.length - 1; i >= 0; i--) {
    if (HIGH_SIGNAL_ERROR_LINE_RE.test(lines[i])) {
      return lines[i].slice(0, 120);
    }
  }
  if (lines.length > 0) {
    return lines[lines.length - 1].slice(0, 120);
  }
  if (Number.isInteger(exitCode) && exitCode > 0) {
    return `exit ${exitCode}`;
  }
  return "command failed";
}

/**
 * Inspect AGY PostToolUse payload (error + v2.38.0+ result) for real command outcome.
 * In AGY 2.0, non-zero `run_command` exits frequently arrive with status=DONE and empty
 * `payload.error`, reporting `Command exited with code N.` inside `payload.result`.
 */
export function inspectCommandOutcome(payload = {}, { isRunChecks = false } = {}) {
  const errText = typeof payload.error === "string" ? payload.error.trim() : "";
  const resText = typeof payload.result === "string" ? payload.result : "";

  if (errText) {
    const codeMatch = /(?:exit(?:ed)?(?:\s+with)?\s+(?:status|code)\s+)([1-9]\d*)/i.exec(errText);
    const exitCode = codeMatch ? Number(codeMatch[1]) : null;
    return {
      failed: true,
      backgrounded: false,
      exitCode,
      summary: extractMeaningfulErrorLine(errText, resText, exitCode)
    };
  }

  if (!resText) {
    return { failed: false, backgrounded: false, exitCode: 0, summary: "" };
  }

  const head = resText.slice(0, 400);
  if (BACKGROUNDED_RESULT_RE.test(head) && !/Command exited with code \d+/.test(head)) {
    return { failed: false, backgrounded: true, exitCode: null, summary: "" };
  }

  const exitMatch = EXIT_NONZERO_RE.exec(head);
  if (exitMatch) {
    const exitCode = Number(exitMatch[1]);
    return {
      failed: true,
      backgrounded: false,
      exitCode,
      summary: extractMeaningfulErrorLine("", resText, exitCode)
    };
  }

  if (isRunChecks && RUN_CHECKS_FAIL_RE.test(resText)) {
    return {
      failed: true,
      backgrounded: false,
      exitCode: 1,
      summary: extractMeaningfulErrorLine("", resText, 1)
    };
  }

  return { failed: false, backgrounded: false, exitCode: 0, summary: "" };
}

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

function normalizeCmdHead(cmd) {
  return String(cmd || "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 64);
}

/**
 * 4. Zero-Token Dead-End Tombstones (TRIED_AND_FAILED):
 * Records failing command fingerprints silently during normal turns (0 steady-state tokens).
 * Injected ONLY on POST_COMPACTION so the model does not repeat already-falsified dead ends.
 */
export function recordDeadEnd(state, { cmd = "", error = "", files = [] } = {}) {
  if (!state) return false;
  const cleanErr = String(error || "").trim().slice(0, 110);
  if (!cleanErr) return false;
  const cleanCmd = normalizeCmdHead(cmd) || "command";
  const sig = normalizeFailureSignature(cleanCmd, cleanErr);
  const cleanFiles = Array.isArray(files)
    ? [...new Set(files.filter((f) => typeof f === "string" && f.length > 0))].slice(-3)
    : [];

  if (!Array.isArray(state.deadEnds)) {
    state.deadEnds = [];
  }

  const existing = state.deadEnds.find((item) => item.sig === sig);
  if (existing) {
    existing.count = (existing.count || 1) + 1;
    existing.error = cleanErr;
    if (cleanFiles.length > 0) existing.files = cleanFiles;
    existing.at = Date.now();
  } else {
    state.deadEnds.push({
      sig,
      cmd: cleanCmd,
      error: cleanErr,
      files: cleanFiles,
      count: 1,
      at: Date.now()
    });
    if (state.deadEnds.length > MAX_RECENT_FAILURES) {
      state.deadEnds = state.deadEnds.slice(-MAX_RECENT_FAILURES);
    }
  }
  return true;
}

/**
 * Prune dead-end entries once resolved:
 * - Same command now passes -> always remove (proven fixed).
 * - Different verification command passes -> remove one-off (count < 2) failures,
 *   while retaining abandoned recurring dead-ends (count >= 2) whose own command never passed.
 */
export function clearResolvedDeadEnds(state, { cmd = "", isVerify = false } = {}) {
  if (!state || !Array.isArray(state.deadEnds) || state.deadEnds.length === 0) return false;
  const cleanCmd = normalizeCmdHead(cmd);
  const before = state.deadEnds.length;
  state.deadEnds = state.deadEnds.filter((item) => {
    if (cleanCmd && item.cmd === cleanCmd) return false;
    if (isVerify && (item.count || 1) < DEAD_ENDS_MIN_REPEAT_COUNT) return false;
    return true;
  });
  return state.deadEnds.length !== before;
}

/**
 * Format active dead-end tombstones for POST_COMPACTION injection within DEAD_ENDS_INJECT_BUDGET_BYTES.
 * Returns "" when empty (zero bytes injected).
 */
export function formatDeadEndsForCompaction(deadEnds = [], maxBytes = DEAD_ENDS_INJECT_BUDGET_BYTES) {
  if (!Array.isArray(deadEnds) || deadEnds.length === 0) return "";
  const sorted = [...deadEnds]
    .filter((e) => e && typeof e.error === "string" && e.error.trim())
    .sort((a, b) => (b.count || 1) - (a.count || 1) || (b.at || 0) - (a.at || 0));
  if (sorted.length === 0) return "";

  const header = "TRIED_AND_FAILED (unresolved or abandoned — do not repeat blindly):";
  const lines = [header];
  let usedBytes = Buffer.byteLength(header, "utf8");

  for (const item of sorted) {
    const countTag = (item.count || 1) >= DEAD_ENDS_MIN_REPEAT_COUNT ? ` (${item.count}x)` : "";
    const filesTag = Array.isArray(item.files) && item.files.length > 0 ? ` [${item.files.join(", ")}]` : "";
    const line = `- \`${item.cmd || "cmd"}\`${countTag}: ${item.error}${filesTag}`;
    const nextBytes = usedBytes + 1 + Buffer.byteLength(line, "utf8");
    if (nextBytes > maxBytes) break;
    lines.push(line);
    usedBytes = nextBytes;
  }

  return lines.length > 1 ? lines.join("\n") : "";
}
