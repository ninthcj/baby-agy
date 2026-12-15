import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { handleEvent } from "../lib/handlers.mjs";

function makeRealGitRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "baby-agy-fssync-"));
  spawnSync("git", ["init", "-q"], { cwd: repo });
  spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
  spawnSync("git", ["config", "user.name", "Test"], { cwd: repo });

  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/existing.js"), "export const a = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(repo, "todo.md"),
    [
      "# FS Sync Repo",
      "<!-- IMMUTABLE ZONE -->",
      "## Ledger",
      "- [ ] S0",
      "<!-- OVERWRITE ZONE -->",
      "- **ACTIVE_DOMAINS:** `core`",
      "- [ ] Step A",
      "- [ ] Step B",
      ""
    ].join("\n"),
    "utf8"
  );
  spawnSync("git", ["add", "."], { cwd: repo });
  spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
  return repo;
}

test("Tool-agnostic disk sync detects business edits & todo.md updates made by ANY unknown plugin/script", () => {
  const repo = makeRealGitRepo();
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".bridge.json") };
  const base = {
    conversationId: "fs-sync-1",
    workspacePaths: [repo],
    artifactDirectoryPath: path.join(repo, ".art"),
    cwd: repo
  };

  try {
    // Pre-existing dirty file BEFORE turn starts should NOT cause false positive on pure Q&A
    fs.writeFileSync(path.join(repo, "src/pre_dirty.js"), "old\n", "utf8");

    handleEvent({ ...base, hookEventName: "SessionStart" }, env);
    handleEvent({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);

    // Pure Q&A without touching any file during this turn -> Stop allows even though pre_dirty.js exists!
    const pureQaStop = handleEvent(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(pureQaStop.decision, "allow");

    // Turn 2: an UNKNOWN external tool / future MCP edits src/existing.js directly on disk (NO PostToolUse called!)
    handleEvent({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    const targetFile = path.join(repo, "src/existing.js");
    fs.writeFileSync(targetFile, "export const a = 2;\n", "utf8");

    // Stop catches it via git worktree delta without knowing the tool name!
    const stopCaught = handleEvent(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopCaught.decision, "continue");
    assert.match(stopCaught.reason, /src\/existing\.js/);

    // Now an UNKNOWN tool / manual editor checks off Step A directly in todo.md (NO PostToolUse called!)
    const todoFile = path.join(repo, "todo.md");
    const updatedTodo = fs.readFileSync(todoFile, "utf8").replace("- [ ] Step A", "- [x] Step A (done)");
    fs.writeFileSync(todoFile, updatedTodo, "utf8");
    // Bump mtime explicitly to avoid same-ms coarse FS timestamp collision in fast tests
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(todoFile, future, future);

    // Next PreInvocation automatically detects disk diff -> emits one-shot milestone transition Step A -> Step B!
    const preSync = handleEvent({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    assert.ok(preSync.injectSteps?.[0]?.systemMessage?.systemMessage);
    assert.match(preSync.injectSteps[0].systemMessage.systemMessage, /Step A/);
    assert.match(preSync.injectSteps[0].systemMessage.systemMessage, /Step B/);

    // Subsequent idle PreInvocation with unchanged todo.md is strictly silent ({})
    const preIdle = handleEvent({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    assert.deepEqual(preIdle, {});

    // Turn 3: unknown tool modifies business file AND updates todo.md directly on disk -> Stop allows cleanly!
    handleEvent({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    fs.writeFileSync(targetFile, "export const a = 3;\n", "utf8");
    const updatedTodo2 = fs.readFileSync(todoFile, "utf8").replace("- [ ] Step B", "- [x] Step B (done)");
    fs.writeFileSync(todoFile, updatedTodo2, "utf8");
    const future2 = new Date(Date.now() + 4000);
    fs.utimesSync(todoFile, future2, future2);

    const stopAfterDiskTodo = handleEvent(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopAfterDiskTodo.decision, "allow");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
