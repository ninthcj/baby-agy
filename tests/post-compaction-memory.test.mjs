import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  clearResolvedDeadEnds,
  formatDeadEndsForCompaction,
  inspectCommandOutcome,
  recordDeadEnd
} from "../lib/ratchet.mjs";
import { formatGitDiffHunks, readGitDiffStat } from "../lib/wip-checkpoint.mjs";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart
} from "../lib/handlers.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTodo() {
  return `# Project \`todo.md\`
<!-- IMMUTABLE ZONE -->
- **VERIFY_CMD:** \`uv run pytest -q\`
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Core | \`docs/domains/core.md\` | \`src/\` |
## Ledger
- [ ] **S1**: Core work
<!-- OVERWRITE ZONE -->
## S1
- **ACTIVE_DOMAINS:** \`core\`
- [~] \`S1.1\` Implement parser
`;
}

test("inspectCommandOutcome detects AGY v2.38+ non-zero exits in payload.result even when payload.error is empty", () => {
  // 1. Non-zero exit inside payload.result (AGY status=DONE, error="") -> failed with root-cause tail line
  const pyFail = inspectCommandOutcome({
    error: "",
    result:
      "Command exited with code 1.\n\nCommand output:\nTraceback (most recent call last):\n  File \"src/a.py\", line 12\nModuleNotFoundError: No module named 'lattice.core.config'\n"
  });
  assert.equal(pyFail.failed, true);
  assert.equal(pyFail.exitCode, 1);
  assert.match(pyFail.summary, /ModuleNotFoundError: No module named 'lattice\.core\.config'/);

  // 2. Clean exit 0 whose stdout happens to contain the word "ERROR" -> NOT failed
  const cleanZero = inspectCommandOutcome({
    error: "",
    result: "Command exited with code 0.\n\nCommand output:\npassed: test_handles_ERROR_path\n"
  });
  assert.equal(cleanZero.failed, false);
  assert.equal(cleanZero.backgrounded, false);

  // 3. Backgrounded command -> neither failed nor passed
  const bg = inspectCommandOutcome({
    error: "",
    result: "Command is still running in the background. TaskId: bg-123\n"
  });
  assert.equal(bg.failed, false);
  assert.equal(bg.backgrounded, true);

  // 4. agy-fast run_checks failure inside result text
  const checksFail = inspectCommandOutcome(
    { error: "", result: "Checks: 1/2 passed\n## [FAIL] pytest\nAssertionError: expected 3 got 2\n" },
    { isRunChecks: true }
  );
  assert.equal(checksFail.failed, true);
  assert.match(checksFail.summary, /AssertionError: expected 3 got 2/);
});

test("Dead-end tombstones: silent during steady turns, prune resolved one-offs, retain abandoned >=2x & unresolved across compaction", () => {
  const repo = makeTempDir("baby-agy-deadends-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/app.py"), "x = 1\n", "utf8");
  fs.writeFileSync(path.join(repo, "todo.md"), makeTodo(), "utf8");

  const transcriptPath = path.join(repo, ".artifacts", "transcript.jsonl");
  fs.mkdirSync(path.dirname(transcriptPath), { recursive: true });
  fs.writeFileSync(transcriptPath, "", "utf8");

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  const base = {
    conversationId: "conv-deadends",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Edit src/app.py
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: path.join(repo, "src/app.py") } } },
      env
    );
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "e1", name: "edit_file", args: { Path: path.join(repo, "src/app.py"), Target: "x = 1", Replacement: "x = 2" } }
      },
      env
    );

    // 1. Failing run_command with empty payload.error MUST block unverified-tick AND record dead-end
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "",
        result: "Command exited with code 1.\n\nCommand output:\nModuleNotFoundError: No module named 'lattice.core.config'\n",
        toolCall: { id: "c1", name: "run_command", args: { CommandLine: "uv run pytest -q tests/test_a.py" } }
      },
      env
    );

    // Ticking [x] now MUST be blocked by unverified-tick (previously missed when payload.error === "")
    const blockedTick = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t1",
          name: "edit_file",
          args: {
            Path: path.join(repo, "todo.md"),
            Target: "- [~] `S1.1` Implement parser",
            Replacement: "- [x] `S1.1` Implement parser"
          }
        }
      },
      env
    );
    assert.equal(blockedTick.decision, "deny");
    assert.match(blockedTick.reason, /unverified-tick/);

    // 2. Backgrounded command must NOT clear failure or falsely verify
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "",
        result: "Command is still running in the background. TaskId: bg-1",
        toolCall: { id: "c2", name: "run_command", args: { CommandLine: "uv run pytest -q" } }
      },
      env
    );

    // 3. Steady-state PreInvocation stays strictly silent ({}) — zero token tax
    const steady = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    assert.deepEqual(steady, {});

    // 4. Abandoned recurring dead-end (2x) survives a different passing verification command
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "",
        result: "Command exited with code 1.\n\nCommand output:\nsqlite3.OperationalError: no such column: created_at\n",
        toolCall: { id: "c3", name: "run_command", args: { CommandLine: "python3 scripts/old_query.py" } }
      },
      env
    );
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "",
        result: "Command exited with code 1.\n\nCommand output:\nsqlite3.OperationalError: no such column: created_at\n",
        toolCall: { id: "c4", name: "run_command", args: { CommandLine: "python3 scripts/old_query.py" } }
      },
      env
    );

    // Passing `uv run pytest -q tests/test_a.py` clears its own resolved error, keeps 2x abandoned `old_query.py`
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "",
        result: "Command exited with code 0.\n\nCommand output:\n1 passed\n",
        toolCall: { id: "c5", name: "run_command", args: { CommandLine: "uv run pytest -q tests/test_a.py" } }
      },
      env
    );

    // 5. Simulate AGY CHECKPOINT compaction -> POST_COMPACTION surfaces TRIED_AND_FAILED for abandoned 2x dead-end ONLY
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 50, type: "CHECKPOINT", content: "compacted" }) + "\n",
      "utf8"
    );
    const postCompact = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    const msg = postCompact.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /\[baby-agy:post-compaction\]/);
    assert.match(msg, /TRIED_AND_FAILED/);
    assert.match(msg, /old_query\.py.*\(2x\).*no such column: created_at/);
    assert.ok(!msg.includes("lattice.core.config"), "resolved one-off failure must be pruned before compaction");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("formatDeadEndsForCompaction enforces 768B budget cap and clearResolvedDeadEnds prunes exact passing command", () => {
  const state = { deadEnds: [] };
  for (let i = 0; i < 6; i++) {
    recordDeadEnd(state, {
      cmd: `cmd_${i} --very-long-flag-name-for-budget-testing`,
      error: `RuntimeError: failure number ${i} with extended diagnostic payload ${"z".repeat(60)}`,
      files: [`src/mod_${i}.py`]
    });
  }
  const formatted = formatDeadEndsForCompaction(state.deadEnds);
  assert.ok(Buffer.byteLength(formatted, "utf8") <= 768);
  assert.match(formatted, /TRIED_AND_FAILED/);

  // Same command passing removes even a >=2x failure
  recordDeadEnd(state, { cmd: "cmd_0 --very-long-flag-name-for-budget-testing", error: "RuntimeError: failure number 0 with extended diagnostic payload " + "z".repeat(60) });
  clearResolvedDeadEnds(state, { cmd: "cmd_0 --very-long-flag-name-for-budget-testing", isVerify: false });
  assert.ok(!state.deadEnds.some((d) => d.cmd.startsWith("cmd_0")));
});

test("formatGitDiffHunks parses single-line, range, pure-delete, lockfile, binary, and real git repos cleanly", () => {
  const sampleDiff = [
    "diff --git a/src/guard.mjs b/src/guard.mjs",
    "--- a/src/guard.mjs",
    "+++ b/src/guard.mjs",
    "@@ -10,0 +11,4 @@ export function validateTodoMutation(cur, nxt) {",
    "+a",
    "+b",
    "+c",
    "+d",
    "@@ -50 +54 @@ function helper() {",
    "-old",
    "+new",
    "@@ -80,3 +84,0 @@ function cleanup() {",
    "-d1",
    "-d2",
    "-d3",
    "@@ -120,1 +121,1 @@ function extraHunk() {",
    "-x",
    "+y",
    "diff --git a/package-lock.json b/package-lock.json",
    "@@ -1,2 +1,2 @@",
    "-1",
    "+2",
    "diff --git a/assets/logo.png b/assets/logo.png",
    "Binary files a/assets/logo.png and b/assets/logo.png differ"
  ].join("\n");

  const out = formatGitDiffHunks(sampleDiff);
  assert.match(out, /src\/guard\.mjs \(\+6\/-5\): L11-14 export function validateTodoMutation\(cur…, L54 function helper\(\), L84 function cleanup\(\), \+1 more/);
  assert.match(out, /package-lock\.json \(\+1\/-1\)(?!:)/);
  assert.match(out, /assets\/logo\.png \(binary\)/);

  // Real git repo test (both unborn HEAD fallback and committed HEAD)
  const repo = makeTempDir("baby-agy-git-hunks-");
  try {
    spawnSync("git", ["init"], { cwd: repo });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });
    fs.writeFileSync(
      path.join(repo, "app.py"),
      "def alpha():\n    return 1\n\ndef beta():\n    return 2\n",
      "utf8"
    );
    // Unborn HEAD (no commit yet) -> must not crash
    assert.equal(readGitDiffStat(repo), "");

    spawnSync("git", ["add", "app.py"], { cwd: repo });
    spawnSync("git", ["commit", "-m", "init"], { cwd: repo });
    fs.writeFileSync(
      path.join(repo, "app.py"),
      "def alpha():\n    return 1\n\ndef beta():\n    return 42\n",
      "utf8"
    );
    const liveStat = readGitDiffStat(repo);
    assert.match(liveStat, /app\.py \(\+1\/-1\): L5 def beta\(\)/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
