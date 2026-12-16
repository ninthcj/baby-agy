import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop
} from "../lib/handlers.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TODO_WITH_TASKS = `# Project Anchor

<!-- IMMUTABLE ZONE -->
## 铁律
- **VERIFY_CMD:** \`node --test\`

## 阶段冻结台账（Ledger）
- [ ] **S0**：实现核心功能

<!-- OVERWRITE ZONE -->
## 当前唯一活跃阶段：S0
- **ACTIVE_DOMAINS:** \`core\`

- [ ] \`S0.1\` 实现状态机
- [ ] \`S0.2\` 实现防火墙
`;

test("MILESTONE_DONE: pure Q&A allows Stop; business edit without todo update blocks once; continuationActive always allows", () => {
  const repo = makeTempDir("baby-agy-stop-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), TODO_WITH_TASKS, "utf8");

  const base = {
    conversationId: "conv-stop",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 1. Pure Q&A turn -> Stop allows
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    const pureQaStop = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.deepEqual(pureQaStop, { decision: "allow" });

    // 2. Pure docs edit -> Stop allows
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      toolCall: {
        id: "t1",
        name: "write_file",
        args: { Path: path.join(repo, "docs/domains/core.md"), Content: "# Core" }
      }
    }, env);
    const docsOnlyStop = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.deepEqual(docsOnlyStop, { decision: "allow" });

    // 3. Business code edit without todo.md update -> Stop returns continue ONCE
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      toolCall: {
        id: "t2",
        name: "edit_file",
        args: { Path: path.join(repo, "src/engine.mjs"), Target: "a", Replacement: "b" }
      }
    }, env);

    // Non-NO_TOOL_CALL termination (e.g. ERROR) -> allow
    const errorStop = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "ERROR"
    }, env);
    assert.deepEqual(errorStop, { decision: "allow" });

    // Normal NO_TOOL_CALL -> continue (1st time)
    const blockOnce = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.equal(blockOnce.decision, "continue");
    assert.match(blockOnce.reason, /milestone-closeout/);
    assert.match(blockOnce.reason, /node --test/);

    // Anti-loop: continuationActive: true MUST always allow
    const afterCont = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.deepEqual(afterCont, { decision: "allow" });

    // Even if continuationActive were somehow false again in same turn, stopBlockedOnce prevents repeat
    const secondTry = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.deepEqual(secondTry, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("MILESTONE_DONE: checking [ ] -> [x] in todo.md triggers immediate one-shot transition on next PreInvocation (even mid-turn)", () => {
  const repo = makeTempDir("baby-agy-trans-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(todoPath, TODO_WITH_TASKS, "utf8");

  const base = {
    conversationId: "conv-trans",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);

    // Edit business code + run VERIFY_CMD (`node --test`) + check off S0.1 in todo.md
    handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      toolCall: {
        id: "t1",
        name: "write_file",
        args: { Path: path.join(repo, "src/state.mjs"), Content: "export const ok = true;" }
      }
    }, env);
    handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      toolCall: {
        id: "t1-verify",
        name: "run_command",
        args: { CommandLine: "node --test" }
      }
    }, env);

    const editArgs = {
      Path: todoPath,
      Target: "- [ ] `S0.1` 实现状态机",
      Replacement: "- [x] `S0.1` 实现状态机"
    };
    const preRes = handlePreToolUse({
      ...base,
      hookEventName: "PreToolUse",
      toolCall: { id: "t2", name: "edit_file", args: editArgs }
    }, env);
    assert.deepEqual(preRes, { decision: "allow" });

    // Apply edit to disk and notify PostToolUse
    fs.writeFileSync(
      todoPath,
      TODO_WITH_TASKS.replace(editArgs.Target, editArgs.Replacement),
      "utf8"
    );
    const postRes = handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      toolCall: { id: "t2", name: "edit_file", args: editArgs }
    }, env);
    assert.deepEqual(postRes, {});

    // Stop should allow because todo.md was updated this turn
    const stopRes = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.deepEqual(stopRes, { decision: "allow" });

    // Mid-turn invocationNum === 1 IMMEDIATELY consumes transition ONCE and locks onto S0.2
    const midTurn = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 1
    }, env);
    const msg = midTurn.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /milestone-transition/);
    assert.match(msg, /S0\.1/);
    assert.match(msg, /S0\.2/);
    assert.match(msg, /\(saved\)/);
    assert.ok(!msg.includes("/compact"), "model-side milestone-transition must not spam /compact");

    // Next invocation in same turn -> strictly {} (already consumed, zero spam)
    const afterConsumedSameTurn = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 2
    }, env);
    assert.deepEqual(afterConsumedSameTurn, {});

    // Check off final remaining item S0.2 in the SAME turn -> immediately triggers stageAllDone on invocationNum === 3
    const currentAfterS01 = fs.readFileSync(todoPath, "utf8");
    const editS02 = {
      Path: todoPath,
      Target: "- [ ] `S0.2` 实现防火墙",
      Replacement: "- [x] `S0.2` 实现防火墙"
    };
    handlePreToolUse({
      ...base,
      hookEventName: "PreToolUse",
      toolCall: { id: "t3", name: "edit_file", args: editS02 }
    }, env);
    fs.writeFileSync(
      todoPath,
      currentAfterS01.replace(editS02.Target, editS02.Replacement),
      "utf8"
    );
    handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      toolCall: { id: "t3", name: "edit_file", args: editS02 }
    }, env);

    const stageDoneTurn = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 3
    }, env);
    const stageDoneMsg = stageDoneTurn.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(stageDoneMsg, /All \[ \] done/);
    assert.match(stageDoneMsg, /replace OVERWRITE ZONE/);

    // Subsequent turn invocationNum === 0 -> strictly {} (already consumed)
    const nextTurnClean = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 0
    }, env);
    assert.deepEqual(nextTurnClean, {});

    // Failed PostToolUse (error present) MUST NOT mark business file modified
    handlePostToolUse({
      ...base,
      hookEventName: "PostToolUse",
      error: "permission denied",
      toolCall: {
        id: "t4",
        name: "write_file",
        args: { Path: path.join(repo, "src/fail.mjs"), Content: "x" }
      }
    }, env);
    const stopAfterFailedWrite = handleStop({
      ...base,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    }, env);
    assert.deepEqual(stopAfterFailedWrite, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("MILESTONE_DONE: two consecutive [ ] -> [x] edits before PreInvocation merge completed items without overwriting", () => {
  const repo = makeTempDir("baby-agy-merge-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(todoPath, TODO_WITH_TASKS, "utf8");

  const base = {
    conversationId: "conv-merge",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // First edit: S0.1
    const edit1 = {
      Path: todoPath,
      Target: "- [ ] `S0.1` 实现状态机",
      Replacement: "- [x] `S0.1` 实现状态机"
    };
    handlePreToolUse({ ...base, hookEventName: "PreToolUse", toolCall: { id: "e1", name: "edit_file", args: edit1 } }, env);
    const after1 = TODO_WITH_TASKS.replace(edit1.Target, edit1.Replacement);
    fs.writeFileSync(todoPath, after1, "utf8");
    handlePostToolUse({ ...base, hookEventName: "PostToolUse", toolCall: { id: "e1", name: "edit_file", args: edit1 } }, env);

    // Second edit before next PreInvocation: S0.2
    const edit2 = {
      Path: todoPath,
      Target: "- [ ] `S0.2` 实现防火墙",
      Replacement: "- [x] `S0.2` 实现防火墙"
    };
    handlePreToolUse({ ...base, hookEventName: "PreToolUse", toolCall: { id: "e2", name: "edit_file", args: edit2 } }, env);
    fs.writeFileSync(todoPath, after1.replace(edit2.Target, edit2.Replacement), "utf8");
    handlePostToolUse({ ...base, hookEventName: "PostToolUse", toolCall: { id: "e2", name: "edit_file", args: edit2 } }, env);

    const inv = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    const msg = inv.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /S0\.1/);
    assert.match(msg, /S0\.2/);
    assert.match(msg, /All \[ \] done/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("SessionStart pre-digests NEXT/READ/VERIFY/DENY header and strips decorative comment banners losslessly", () => {
  const repo = makeTempDir("baby-agy-predigest-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  const rawTodo = `# Demo
<!-- ===================================================================== -->
<!-- IMMUTABLE ZONE -->
<!-- ===================================================================== -->
- **DENY_PATHS:** \`legacy/\`
- **VERIFY_CMD:** \`npm test\`
| 领域 | 触发条件 | 文档路径 | 一句话边界 |
| :--- | :--- | :--- | :--- |
| \`core\` | 核心 | \`docs/domains/core.md\` | 引擎 |
<!-- ===================================================================== -->
<!-- OVERWRITE ZONE -->
<!-- ===================================================================== -->
- **ACTIVE_DOMAINS:** \`core\`
- [ ] \`T1\` 首个未完成任务
`;
  fs.writeFileSync(todoPath, rawTodo, "utf8");

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  try {
    const res = handleSessionStart(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-pd",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: path.join(repo, ".artifacts")
      },
      env
    );
    const msg = res.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /NEXT: `T1` 首个未完成任务/);
    assert.match(msg, /READ:docs\/domains\/core\.md/);
    assert.match(msg, /VERIFY:npm test/);
    assert.match(msg, /DENY:legacy/);
    assert.equal(msg.includes("=========="), false, "Decorative comment banners must be stripped");
    assert.equal(fs.readFileSync(todoPath, "utf8"), rawTodo, "On-disk todo.md must remain untouched");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
