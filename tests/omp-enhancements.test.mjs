import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  handleEvent,
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop
} from "../lib/handlers.mjs";
import { parseTodoMd } from "../lib/parser.mjs";
import { validateTodoMutation } from "../lib/guard.mjs";
import { buildHandoffPrompt, getSidecarState, toggleTodoChecklistItem } from "../lib/sidecar-service.mjs";
import { createStandaloneServer } from "../sidecars/agy/server.mjs";
import { renderStatusLine } from "../cli/statusline.mjs";
import { renderWatchFrame } from "../cli/watch.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeTodo(overwriteBody = "- [ ] `S1.1` 登录校验 (`src/auth.js`)\n- [ ] `S1.2` 令牌刷新 (`src/token.js`)", stageTitle = "S1（鉴权闭环）") {
  return `# Repo Anchor

<!-- ===================================================================== -->
<!-- 区域一：不可覆盖区（IMMUTABLE ZONE）—— 严禁删改 -->
<!-- ===================================================================== -->

## 【不可覆盖区】1. 铁律
- **DENY_PATHS:** \`.archive/, legacy/\`
- **VERIFY_CMD:** \`node --test\`

## 【不可覆盖区】2. 领域路由表（DOMAIN ROUTER）
| 领域 | 触发条件 | 文档路径 | 一句话边界 |
| :--- | :--- | :--- | :--- |
| \`auth\` | 修改鉴权 | \`docs/domains/auth.md\` | 登录与令牌 |

## 【不可覆盖区】3. 阶段冻结台账（Ledger）
- [x] **S0**：初始化
- [ ] **S1**：鉴权实现

<!-- ===================================================================== -->
<!-- 区域二：当前阶段进度区（OVERWRITE ZONE） -->
<!-- ===================================================================== -->

## 【当前阶段进度区】当前唯一活跃阶段：${stageTitle}
- **ACTIVE_DOMAINS:** \`auth\`

${overwriteBody}
`;
}

test("enforceSeenLines blocks editing existing unread business files, allows after read, and resets on POST_COMPACTION", () => {
  const repo = makeTempDir("baby-agy-seen-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs/domains"), { recursive: true });
  const todoPath = path.join(repo, "todo.md");
  const authPath = path.join(repo, "src/auth.js");
  const tokenPath = path.join(repo, "src/token.js");
  const transcriptPath = path.join(repo, "tr.jsonl");

  fs.writeFileSync(todoPath, makeTodo(), "utf8");
  fs.writeFileSync(authPath, "export const v = 1;\n", "utf8");
  fs.writeFileSync(tokenPath, "export const t = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "docs/domains/auth.md"), "# Auth\n", "utf8");
  fs.writeFileSync(transcriptPath, "", "utf8");

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  const base = {
    conversationId: "conv-seen",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 1. Editing existing unread business file via edit_file -> DENY
    const denyEdit = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "s1", name: "edit_file", args: { Path: authPath, Target: "1", Replacement: "2" } }
      },
      env
    );
    assert.equal(denyEdit.decision, "deny");
    assert.match(denyEdit.reason, /unread-file/);

    // 2. Editing existing unread business file via agy-fast apply_edits -> DENY
    const denyFast = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "s2",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { cwd: repo, edits: [{ path: "src/token.js", hunks: [{ target: "1", replacement: "2" }] }] }
        }
      },
      env
    );
    assert.equal(denyFast.decision, "deny");
    assert.match(denyFast.reason, /unread-file/);

    // 3. Brand-new file mentioned in todo.md or doc file is NOT blocked by unread-file
    const allowDoc = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "s3", name: "edit_file", args: { Path: path.join(repo, "docs/domains/auth.md"), Target: "Auth", Replacement: "Auth v2" } }
      },
      env
    );
    assert.deepEqual(allowDoc, { decision: "allow" });

    // 4. Reading src/auth.js via read_file + src/token.js via agy-fast read_slices unlocks both
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: authPath } } },
      env
    );
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "r2", name: "mcp_agy-fast_fast_read_slices", args: { cwd: repo, lineRanges: ["src/token.js:1-10"] } }
      },
      env
    );

    const allowEdit = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "s4", name: "edit_file", args: { Path: authPath, Target: "1", Replacement: "2" } }
      },
      env
    );
    assert.deepEqual(allowEdit, { decision: "allow" });
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "s4", name: "edit_file", args: { Path: authPath } } },
      env
    );

    // 5. Trigger POST_COMPACTION -> clears seenFiles AND folds only modified FILES: (RW)/(W), omitting read-only (R)!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 12, type: "CHECKPOINT", content: "summary" }) + "\n"
    );
    const compactRes = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 13 },
      env
    );
    const compactMsg = compactRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(compactMsg, /post-compaction/);
    assert.match(compactMsg, /FILES:.*\(RW\)\s+src\/auth\.js/);
    assert.equal(compactMsg.includes("(R)"), false, "read-only (R) files must not pollute post-compaction header");

    // Clear post-compaction-sync by updating todo.md
    const syncTodo = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "c1",
          name: "edit_file",
          args: { Path: todoPath, Target: "- [ ] `S1.1` 登录校验 (`src/auth.js`)", Replacement: "- [~] `S1.1` 登录校验 (`src/auth.js`)" }
        }
      },
      env
    );
    assert.deepEqual(syncTodo, { decision: "allow" });

    // Even after syncing todo.md, editing src/auth.js is STILL blocked by unread-file because compaction reset seenFiles!
    const denyAfterCompact = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "c2", name: "edit_file", args: { Path: authPath, Target: "1", Replacement: "3" } }
      },
      env
    );
    assert.equal(denyAfterCompact.decision, "deny");
    assert.match(denyAfterCompact.reason, /unread-file/);

    // Fresh read_file re-unlocks
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "c3", name: "read_file", args: { Path: authPath } } },
      env
    );
    const allowAfterReRead = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "c4", name: "edit_file", args: { Path: authPath, Target: "1", Replacement: "3" } }
      },
      env
    );
    assert.deepEqual(allowAfterReRead, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("unexpectedStopDetection blocks premature Stop after failing run_command or transcript [VERIFY FAIL], clears on pass", () => {
  const repo = makeTempDir("baby-agy-unexp-stop-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  const transcriptPath = path.join(repo, "tr.jsonl");
  fs.writeFileSync(todoPath, makeTodo(), "utf8");
  fs.writeFileSync(transcriptPath, "", "utf8");

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  const base = {
    conversationId: "conv-unexp",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);

    // Edit business code AND update todo.md (so milestone-closeout alone wouldn't fire!)
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w1", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w2", name: "edit_file", args: { Path: todoPath } } },
      env
    );

    // Case A: run_command fails with payload.error -> Stop returns continue (unexpected-stop)
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "Command exited with code 1",
        toolCall: { id: "cmd1", name: "run_command", args: { CommandLine: "node --test" } }
      },
      env
    );

    const stopBlocked = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopBlocked.decision, "continue");
    assert.match(stopBlocked.reason, /unexpected-stop/);
    assert.match(stopBlocked.reason, /node --test/);

    // Anti-loop: continuationActive: true always allows
    const stopContAllow = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: true, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.deepEqual(stopContAllow, { decision: "allow" });

    // Next turn: passing run_command clears lastCheckFailed -> Stop allows
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w3", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w4", name: "edit_file", args: { Path: todoPath } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", error: "exit 1", toolCall: { id: "cmd2", name: "run_command", args: { CommandLine: "npm test" } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "cmd3", name: "run_command", args: { CommandLine: "npm test" } } },
      env
    );
    const stopAfterPass = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.deepEqual(stopAfterPass, { decision: "allow" });

    // Case B: MCP verify failure in transcript tail (no payload.error) -> Stop catches [VERIFY FAIL]
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w5", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w6", name: "edit_file", args: { Path: todoPath } } },
      env
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "USER_INPUT", content: "fix auth" }) +
        "\n" +
        JSON.stringify({ type: "GENERIC", content: "Created At: now\nCompleted At: now\nApplied edits to 2 file(s): [VERIFY FAIL (exit 1) — fix before proceeding]" }) +
        "\n"
    );
    const stopTranscriptFail = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopTranscriptFail.decision, "continue");
    assert.match(stopTranscriptFail.reason, /unexpected-stop/);
    assert.match(stopTranscriptFail.reason, /VERIFY FAIL/);

    // Case C: PLANNER_RESPONSE prose & read_file output quoting error strings MUST NOT false-trigger unexpected-stop
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w7", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w8", name: "edit_file", args: { Path: todoPath } } },
      env
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "USER_INPUT", content: "review transcript" }) +
        "\n" +
        JSON.stringify({ type: "GENERIC", content: "Created At: now\nShowing lines 1-20 of 20\n1: Command exited with code 1\n2: Applied edits to 1 file(s): [VERIFY FAIL (exit 1)]" }) +
        "\n" +
        JSON.stringify({ type: "PLANNER_RESPONSE", content: "Previously it showed Command exited with code 1, now fixed." }) +
        "\n"
    );
    const stopNoFalsePositive = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.deepEqual(stopNoFalsePositive, { decision: "allow" });

    // Case D: agy-fast run_checks failure caught & cleared by subsequent passing Checks
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w9", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w10", name: "edit_file", args: { Path: todoPath } } },
      env
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "USER_INPUT", content: "run checks" }) +
        "\n" +
        JSON.stringify({ type: "GENERIC", content: "Created At: now\nChecks: 1 passed, 1 failed (wall: 420ms)\n- [FAIL] test" }) +
        "\n"
    );
    const stopChecksFail = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopChecksFail.decision, "continue");
    assert.match(stopChecksFail.reason, /unexpected-stop/);

    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w11", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w12", name: "edit_file", args: { Path: todoPath } } },
      env
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "GENERIC", content: "Created At: now\nChecks: 2 passed (wall: 310ms)" }) + "\n"
    );
    const stopChecksPass = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.deepEqual(stopChecksPass, { decision: "allow" });

    // Case E: apply_edits(dryRun: true) MUST NOT mark business files modified
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "dry1",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { cwd: repo, dryRun: true, edits: [{ path: "src/auth.js", hunks: [{ target: "a", replacement: "b" }] }] }
        }
      },
      env
    );
    const stopAfterDryRun = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.deepEqual(stopAfterDryRun, { decision: "allow" });

    // Case F: POSIX probe commands (rg/grep exiting 1 with empty output = "no match") MUST NOT trigger unexpected-stop
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w13", name: "write_file", args: { Path: path.join(repo, "src/auth.js") } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w14", name: "edit_file", args: { Path: todoPath } } },
      env
    );
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", error: "exit 1", toolCall: { id: "rg1", name: "run_command", args: { CommandLine: "rg old_symbol src/" } } },
      env
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "USER_INPUT", content: "verify cleanup" }) +
        "\n" +
        JSON.stringify({ type: "GENERIC", content: "Created At: now\nCommand exited with code 1.\n\nCommand output:\n" }) +
        "\n"
    );
    const stopAfterRgNoMatch = handleStop(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.deepEqual(stopAfterRgNoMatch, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("gitGuard blocks destructive git/shell commands across run_command & agy-fast while allowing safe/quoted commands", () => {
  const repo = makeTempDir("baby-agy-gitguard-");
  fs.mkdirSync(path.join(repo, ".git"));
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  const base = {
    hookEventName: "PreToolUse",
    conversationId: "conv-gg",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    const blockedCmds = [
      "git reset --hard HEAD~1",
      "git checkout -- .",
      'git checkout -- "."',
      "git restore .",
      "git clean -fd",
      "git push --force origin main",
      "git push -f origin main",
      "rm -rf .",
      'rm -rf "."',
      'rm -rf "/"',
      `rm -rf "${repo.split(path.sep).join("/")}"`,
      `rm -rf ${repo.split(path.sep).join("/")}`,
      'bash -c "git reset --hard"',
      "git status && git clean -fdx"
    ];
    for (const cmd of blockedCmds) {
      const res = handlePreToolUse(
        { ...base, toolCall: { id: "g", name: "run_command", args: { CommandLine: cmd } } },
        env
      );
      assert.equal(res.decision, "deny", `Expected deny for: ${cmd}`);
      assert.match(res.reason, /git-guard/);
    }

    // Also blocks via agy-fast run_checks and apply_edits(verify)
    const fastCheckDeny = handleEvent(
      {
        ...base,
        toolCall: {
          id: "fg1",
          name: "mcp_agy-fast_fast_run_checks",
          args: { cwd: repo, commands: [{ command: "git reset --hard" }] }
        }
      },
      env
    );
    assert.equal(fastCheckDeny.decision, "deny");
    assert.match(fastCheckDeny.reason, /git-guard/);

    // Safe / quoted / dry-run / tmp commands MUST be allowed
    const safeCmds = [
      'echo "git reset --hard"',
      "rg 'git push --force' src/",
      "git clean -nd",
      "git push --force-with-lease origin feat",
      "rm -rf /tmp/baby-agy-scratch-dir",
      "git status --short"
    ];
    for (const cmd of safeCmds) {
      const res = handlePreToolUse(
        { ...base, toolCall: { id: "s", name: "run_command", args: { CommandLine: cmd } } },
        env
      );
      assert.deepEqual(res, { decision: "allow" }, `Expected allow for: ${cmd}`);
    }

    // Emergency bypass still works
    const bypass = handlePreToolUse(
      { ...base, toolCall: { id: "b", name: "run_command", args: { CommandLine: "git reset --hard" } } },
      { ...env, BABY_AGY_BYPASS: "1" }
    );
    assert.deepEqual(bypass, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Four-state Todo ([ ] / [~] / [x] / [-]) parsing, NEXT priority, Ledger protection, CLI & Sidecar + /api/handoff", async () => {
  const repo = makeTempDir("baby-agy-4state-");
  spawnSync("git", ["init"], { cwd: repo });
  const todoPath = path.join(repo, "todo.md");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json"), NO_COLOR: "1" };

  const fourStateTodo = makeTodo(
    [
      "- [x] `S1.1` 登录校验",
      "- [ ] `S1.2` 普通待办",
      "- [~] `S1.3` 正在攻关的令牌刷新",
      "- [-] `S1.4` 已否决的旧方案（勿复活）"
    ].join("\n")
  );
  fs.writeFileSync(todoPath, fourStateTodo, "utf8");
  fs.writeFileSync(path.join(repo, "dirty.txt"), "hello\n", "utf8");

  const server = createStandaloneServer({ env });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();

  try {
    const parsed = parseTodoMd(fourStateTodo);
    assert.equal(parsed.completedItems.length, 1);
    assert.equal(parsed.inProgressItems.length, 1);
    assert.equal(parsed.droppedItems.length, 1);
    assert.equal(parsed.pendingItems.length, 2); // [ ] + [~], excludes [-]
    assert.equal(parsed.nextItem?.text, "`S1.3` 正在攻关的令牌刷新");
    assert.equal(parsed.stageAllDone, false);

    // Stage is all done when remaining items are only [x] and [-]
    const doneWithDropped = parseTodoMd(
      makeTodo("- [x] `S1.1` 登录校验\n- [-] `S1.4` 已否决方案")
    );
    assert.equal(doneWithDropped.pendingItems.length, 0);
    assert.equal(doneWithDropped.stageAllDone, true);

    // Frozen Ledger in IMMUTABLE ZONE still forbids [~] and [-]
    const badLedgerWip = validateTodoMutation(
      fourStateTodo,
      fourStateTodo.replace("- [ ] **S1**：鉴权实现", "- [~] **S1**：鉴权实现")
    );
    assert.equal(badLedgerWip.ok, false);
    const badLedgerDrop = validateTodoMutation(
      fourStateTodo,
      fourStateTodo.replace("- [ ] **S1**：鉴权实现", "- [-] **S1**：鉴权实现")
    );
    assert.equal(badLedgerDrop.ok, false);

    // Sidecar state marks [~] as isNext and supports explicit status toggle
    const st = getSidecarState({ repo }, env);
    assert.equal(st.todo.inProgressCount, 1);
    assert.equal(st.todo.droppedCount, 1);
    assert.equal(st.todo.checklist.find((i) => i.isNext)?.text, "`S1.3` 正在攻关的令牌刷新");

    // CLI statusLine and watch frame render [~] and [-]
    const sl = renderStatusLine({ workspace: { current_dir: repo } }, env);
    assert.match(sl, /\[~\]/);
    assert.match(sl, /S1\.3/);
    const wf = renderWatchFrame(st, {}, { color: false, width: 96 });
    assert.match(wf, /\[~\]\s+WIP/);
    assert.match(wf, /\[-\]\s+\[DROPPED\]/);

    // Restore [-] to [ ] via explicit status: "pending"
    const droppedItem = st.todo.checklist.find((i) => i.dropped);
    const restored = toggleTodoChecklistItem(
      { repoRoot: repo, lineIndex: droppedItem.lineIndex, status: "pending", expectedText: droppedItem.text },
      env
    );
    assert.equal(restored.ok, true);
    assert.equal(restored.todo.droppedCount, 0);

    // HTTP GET /api/handoff returns compact handoff prompt without decorative banners
    const handoffRes = await fetch(`http://127.0.0.1:${port}/api/handoff?repo=${encodeURIComponent(repo)}`);
    assert.equal(handoffRes.status, 200);
    const handoff = await handoffRes.json();
    assert.equal(handoff.ok, true);
    assert.match(handoff.prompt, /\[Baby AGY Handoff\]/);
    assert.match(handoff.prompt, /NEXT: \[~\] `S1\.3`/);
    assert.match(handoff.prompt, /VERIFY_CMD: node --test/);
    assert.match(handoff.prompt, /GIT_DIRTY/);
    assert.match(handoff.prompt, /dirty\.txt/);
    assert.equal(handoff.prompt.includes("=========="), false);

    // Direct buildHandoffPrompt matches
    const direct = buildHandoffPrompt({ repoRoot: repo }, env);
    assert.equal(direct.ok, true);
    assert.ok(direct.bytes > 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
