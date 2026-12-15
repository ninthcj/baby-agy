import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleEvent } from "../lib/handlers.mjs";

function makeTempRepo(withTodo = true) {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "baby-agy-fast-"));
  fs.mkdirSync(path.join(repo, ".git"));
  if (withTodo) {
    fs.writeFileSync(
      path.join(repo, "todo.md"),
      [
        "# Fast Compat Test",
        "<!-- IMMUTABLE ZONE -->",
        "- **DENY_PATHS:** `.archive/, secrets/`",
        "- 铁律：严禁删改此行",
        "| 领域 | 触发条件 | 文档路径 | 一句话边界 |",
        "| --- | --- | --- | --- |",
        "| core | 改核心 | docs/domains/core.md | 核心边界 |",
        "| billing | 改计费 | docs/domains/billing.md | 计费边界 |",
        "## Ledger",
        "- [ ] S0",
        "<!-- OVERWRITE ZONE -->",
        "- **ACTIVE_DOMAINS:** `core`",
        "- [ ] T1",
        "- [ ] T2",
        ""
      ].join("\n"),
      "utf8"
    );
  }
  return repo;
}

test("agy-fast apply_edits allows valid bootstrap & todo.md edits, blocks illegal mutations, and auto-syncs milestones", () => {
  const noTodoRepo = makeTempRepo(false);
  const env = { BABY_AGY_BRIDGE_PATH: path.join(noTodoRepo, ".bridge.json") };
  const baseNoTodo = {
    conversationId: "fast-boot-1",
    workspacePaths: [noTodoRepo],
    artifactDirectoryPath: path.join(noTodoRepo, ".art"),
    cwd: noTodoRepo
  };

  try {
    // Business code edit without todo.md -> deny
    const r1 = handleEvent(
      {
        ...baseNoTodo,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "f1",
          name: "mcp_agy-fast_fast_apply_edits",
          args: { cwd: noTodoRepo, edits: [{ path: "src/app.js", create: "1" }] }
        }
      },
      env
    );
    assert.equal(r1.decision, "deny");
    assert.match(r1.reason, /bootstrap-gate/);

    // Batch creating docs + valid todo.md (<= 6KB) -> allow seamlessly
    const r2 = handleEvent(
      {
        ...baseNoTodo,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "f2",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: noTodoRepo,
            edits: [
              { path: "docs/domains/core.md", create: "# core" },
              { path: "todo.md", create: "# Repo\n<!-- IMMUTABLE ZONE -->\n- [ ] S0\n<!-- OVERWRITE ZONE -->\n- [ ] T1\n" }
            ]
          }
        }
      },
      env
    );
    assert.equal(r2.decision, "allow");

    // Creating oversized todo.md (> 6KB) -> deny
    const r3 = handleEvent(
      {
        ...baseNoTodo,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "f2b",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: noTodoRepo,
            edits: [{ path: "todo.md", create: "x".repeat(7000) }]
          }
        }
      },
      env
    );
    assert.equal(r3.decision, "deny");
    assert.match(r3.reason, /size-lock/);
  } finally {
    fs.rmSync(noTodoRepo, { recursive: true, force: true });
  }

  const repo = makeTempRepo(true);
  const env2 = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".bridge.json") };
  const base = {
    conversationId: "fast-edit-1",
    workspacePaths: [repo],
    artifactDirectoryPath: path.join(repo, ".art"),
    cwd: repo
  };

  try {
    // Illegal IMMUTABLE ZONE edit via lazy call_mcp_tool apply_edits -> deny
    const blockImmutable = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "f3",
          name: "call_mcp_tool",
          args: {
            ServerName: "agy-fast_fast",
            ToolName: "apply_edits",
            Arguments: {
              cwd: repo,
              edits: JSON.stringify([
                {
                  path: "todo.md",
                  hunks: [{ target: "- 铁律：严禁删改此行", replacement: "- 随便改掉" }]
                }
              ])
            }
          }
        }
      },
      env2
    );
    assert.equal(blockImmutable.decision, "deny");
    assert.match(blockImmutable.reason, /immutable-lock/);

    // Atomic batch editing BOTH business code + valid todo.md check-off -> allow + auto-sync milestone + Stop passes!
    const batchArgs = {
      cwd: repo,
      edits: [
        { path: "src/index.mjs", hunks: [{ target: "a", replacement: "b" }] },
        { path: "todo.md", hunks: [{ target: "- [ ] T1", replacement: "- [x] T1" }] }
      ]
    };

    const allowBatch = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "f4", name: "mcp_agy-fast_fast_apply_edits", args: batchArgs }
      },
      env2
    );
    assert.equal(allowBatch.decision, "allow");

    // Simulate actual disk write of todo.md
    const todoFile = path.join(repo, "todo.md");
    fs.writeFileSync(todoFile, fs.readFileSync(todoFile, "utf8").replace("- [ ] T1", "- [x] T1"), "utf8");

    handleEvent(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "f4", name: "mcp_agy-fast_fast_apply_edits", args: batchArgs }
      },
      env2
    );

    // Because todo.md was updated in the same batch, Stop allows cleanly
    const stopRes = handleEvent(
      {
        ...base,
        hookEventName: "Stop",
        continuationActive: false,
        terminationReason: "NO_TOOL_CALL"
      },
      env2
    );
    assert.equal(stopRes.decision, "allow");

    // Next PreInvocation fires one-shot milestone transition for T1 -> locks focus to T2
    const nextPre = handleEvent(
      {
        ...base,
        hookEventName: "PreInvocation",
        invocationNum: 1
      },
      env2
    );
    assert.ok(nextPre.injectSteps?.[0]?.systemMessage?.systemMessage);
    assert.match(nextPre.injectSteps[0].systemMessage.systemMessage, /T1/);
    assert.match(nextPre.injectSteps[0].systemMessage.systemMessage, /T2/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("agy-fast apply_edits modifying business file alone triggers Stop closeout once", () => {
  const repo = makeTempRepo(true);
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".bridge.json") };
  const base = {
    conversationId: "fast-stop-1",
    workspacePaths: [repo],
    artifactDirectoryPath: path.join(repo, ".art"),
    cwd: repo
  };

  try {
    const args = { cwd: repo, edits: [{ path: "src/worker.mjs", hunks: [] }] };
    assert.equal(
      handleEvent({ ...base, hookEventName: "PreToolUse", toolCall: { id: "s1", name: "mcp_agy-fast_fast_apply_edits", args } }, env).decision,
      "allow"
    );
    handleEvent({ ...base, hookEventName: "PostToolUse", toolCall: { id: "s1", name: "mcp_agy-fast_fast_apply_edits", args } }, env);

    const stopRes = handleEvent(
      { ...base, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopRes.decision, "continue");
    assert.match(stopRes.reason, /src\/worker\.mjs/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("agy-fast read/search/check tools respect DENY_PATHS and inactive domain gate", () => {
  const repo = makeTempRepo(true);
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".bridge.json") };
  const base = {
    conversationId: "fast-fw-1",
    workspacePaths: [repo],
    artifactDirectoryPath: path.join(repo, ".art"),
    lastUserInput: "fix core logic",
    cwd: repo
  };

  try {
    const searchDeny = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "r1",
          name: "mcp_agy-fast_fast_batch_search",
          args: { cwd: repo, queries: [{ type: "text", pattern: "foo", path: ".archive/old.py" }] }
        }
      },
      env
    );
    assert.equal(searchDeny.decision, "deny");
    assert.match(searchDeny.reason, /deny-path/);

    const outlineDeny = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "r2",
          name: "mcp_agy-fast_fast_quick_outline",
          args: { cwd: repo, paths: ["docs/domains/billing.md"] }
        }
      },
      env
    );
    assert.equal(outlineDeny.decision, "deny");
    assert.match(outlineDeny.reason, /domain-gate/);

    const sliceAllow = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "r3",
          name: "mcp_agy-fast_fast_read_slices",
          args: { cwd: repo, lineRanges: ["docs/domains/core.md:1-30"] }
        }
      },
      env
    );
    assert.equal(sliceAllow.decision, "allow");

    const checkDenyTodo = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "r4",
          name: "mcp_agy-fast_fast_run_checks",
          args: { cwd: repo, commands: [{ command: "echo hi > todo.md" }] }
        }
      },
      env
    );
    assert.equal(checkDenyTodo.decision, "deny");
    assert.match(checkDenyTodo.reason, /immutable-lock/);

    const checkDenySecret = handleEvent(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "r5",
          name: "mcp_agy-fast_fast_run_checks",
          args: { cwd: repo, commands: [{ command: "cat secrets/token.txt" }] }
        }
      },
      env
    );
    assert.equal(checkDenySecret.decision, "deny");
    assert.match(checkDenySecret.reason, /deny-path/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
