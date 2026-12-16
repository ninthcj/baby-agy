import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handlePreInvocation, handlePreToolUse, handleSessionStart } from "../lib/handlers.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeBaseTodo(extraBody = "") {
  return `# Repo Anchor

<!-- ===================================================================== -->
<!-- 区域一：不可覆盖区（IMMUTABLE ZONE）—— 严禁删改 -->
<!-- ===================================================================== -->

## 【不可覆盖区】1. 铁律

- **DENY_PATHS:** \`.lattice-archive/, legacy/\`
- **VERIFY_CMD:** \`npm test\`

1. 铁律一：严禁偷看旧归档。

## 【不可覆盖区】2. 领域路由表（DOMAIN ROUTER）

| 领域 | 触发条件 | 文档路径 | 一句话边界 |
| :--- | :--- | :--- | :--- |
| \`auth\` | 修改鉴权 | \`docs/domains/auth.md\` | 登录与令牌 |
| \`billing\` | 修改计费 | \`docs/domains/billing.md\` | 账单与扣费 |

## 【不可覆盖区】3. 阶段冻结台账（Ledger）

- [x] **S0**：初始化
- [ ] **S1**：鉴权实现

<!-- ===================================================================== -->
<!-- 区域二：当前阶段进度区（OVERWRITE ZONE） -->
<!-- ===================================================================== -->

## 【当前阶段进度区】当前唯一活跃阶段：S1

- **ACTIVE_DOMAINS:** \`auth\`

- [ ] \`S1.1\` 登录校验
- [ ] \`S1.2\` 令牌刷新
${extraBody}`;
}

test("non-git directory without todo.md silently allows all tool calls", () => {
  const dir = makeTempDir("baby-agy-nongit-");
  try {
    const res = handlePreToolUse({
      hookEventName: "PreToolUse",
      conversationId: "conv-nongit",
      workspacePaths: [dir],
      cwd: dir,
      artifactDirectoryPath: path.join(dir, ".artifacts"),
      toolCall: {
        id: "t1",
        name: "write_file",
        args: { Path: path.join(dir, "src/index.js"), Content: "console.log(1);" }
      }
    });
    assert.deepEqual(res, { decision: "allow" });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("git repo without todo.md enforces bootstrap gate on business code but allows docs/** and todo.md", () => {
  const repo = makeTempDir("baby-agy-bootstrap-");
  fs.mkdirSync(path.join(repo, ".git"));
  const basePayload = {
    hookEventName: "PreToolUse",
    conversationId: "conv-boot",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    // Business code edit -> DENY
    const denyBiz = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t1",
        name: "write_file",
        args: { Path: path.join(repo, "src/app.js"), Content: "export const x = 1;" }
      }
    });
    assert.equal(denyBiz.decision, "deny");
    assert.match(denyBiz.reason, /subagent/i);
    assert.match(denyBiz.reason, /docs\/domains/);

    // docs/domains/auth.md -> ALLOW
    const allowDocs = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t2",
        name: "write_file",
        args: { Path: path.join(repo, "docs/domains/auth.md"), Content: "# Auth" }
      }
    });
    assert.deepEqual(allowDocs, { decision: "allow" });

    // todo.md creation (<= 6KB) -> ALLOW
    const allowTodo = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t3",
        name: "write_file",
        args: { Path: path.join(repo, "todo.md"), Content: makeBaseTodo() }
      }
    });
    assert.deepEqual(allowTodo, { decision: "allow" });

    // Emergency bypass -> ALLOW
    const bypass = handlePreToolUse(
      {
        ...basePayload,
        toolCall: {
          id: "t4",
          name: "write_file",
          args: { Path: path.join(repo, "src/app.js"), Content: "export const x = 1;" }
        }
      },
      { AGY_TODO_BYPASS: "1" }
    );
    assert.deepEqual(bypass, { decision: "allow" });

    const bypassBaby = handlePreToolUse(
      {
        ...basePayload,
        toolCall: {
          id: "t5",
          name: "write_file",
          args: { Path: path.join(repo, "src/app.js"), Content: "export const x = 1;" }
        }
      },
      { BABY_AGY_BYPASS: "1" }
    );
    assert.deepEqual(bypassBaby, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("IMMUTABLE ZONE physical lock + 6 KB cap + run_command overwrite protection", () => {
  const repo = makeTempDir("baby-agy-immut-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  const initial = makeBaseTodo();
  fs.writeFileSync(todoPath, initial, "utf8");

  const basePayload = {
    hookEventName: "PreToolUse",
    conversationId: "conv-immut",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    // 1. Modifying rule in IMMUTABLE ZONE -> DENY
    const editRule = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t1",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "1. 铁律一：严禁偷看旧归档。",
          Replacement: "1. 铁律一：随便看旧归档。"
        }
      }
    });
    assert.equal(editRule.decision, "deny");
    assert.match(editRule.reason, /immutable-lock/);

    // 2. Checking ledger [ ] -> [x] while OVERWRITE ZONE still has unfinished [ ] -> DENY (premature-ledger-tick)
    const prematureLedger = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t2-premature",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "- [ ] **S1**：鉴权实现",
          Replacement: "- [x] **S1**：鉴权实现（`src/auth/`, `npm test` 12/12）"
        }
      }
    });
    assert.equal(prematureLedger.decision, "deny");
    assert.match(prematureLedger.reason, /premature-ledger-tick/);

    // Once OVERWRITE ZONE items are all [x], checking ledger [ ] -> [x] + pointer -> ALLOW
    const completedStage = initial
      .replace("- [ ] `S1.1` 登录校验", "- [x] `S1.1` 登录校验")
      .replace("- [ ] `S1.2` 令牌刷新", "- [x] `S1.2` 令牌刷新");
    fs.writeFileSync(todoPath, completedStage, "utf8");

    const checkLedger = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t2",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "- [ ] **S1**：鉴权实现",
          Replacement: "- [x] **S1**：鉴权实现（`src/auth/`, `npm test` 12/12）"
        }
      }
    });
    assert.deepEqual(checkLedger, { decision: "allow" });

    // 3. Unchecking frozen ledger [x] -> [ ] -> DENY
    const uncheckLedger = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t3",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "- [x] **S0**：初始化",
          Replacement: "- [ ] **S0**：初始化"
        }
      }
    });
    assert.equal(uncheckLedger.decision, "deny");

    // 4. Overwriting OVERWRITE ZONE completely after current stage completes -> ALLOW
    const nextStage = completedStage.replace(
      "- [x] `S1.1` 登录校验\n- [x] `S1.2` 令牌刷新",
      "- [ ] `S2.1` 计费账单"
    );
    const overwriteStage = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t4",
        name: "write_file",
        args: { Path: todoPath, Content: nextStage, Overwrite: true }
      }
    });
    assert.deepEqual(overwriteStage, { decision: "allow" });

    // Restore unfinished stage for remaining IMMUTABLE ZONE mutation checks
    fs.writeFileSync(todoPath, initial, "utf8");

    // 5. Exceeding 6144 bytes -> DENY
    const bloated = makeBaseTodo("\n" + "x".repeat(6200));
    const denySize = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5",
        name: "write_file",
        args: { Path: todoPath, Content: bloated, Overwrite: true }
      }
    });
    assert.equal(denySize.decision, "deny");
    assert.match(denySize.reason, /6144/);

    // 6. Multi-edit (Edits array) touching IMMUTABLE ZONE -> DENY
    const denyMultiEdit = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5b",
        name: "edit_file",
        args: {
          Path: todoPath,
          Edits: [
            { Target: "- [ ] `S1.1` 登录校验", Replacement: "- [x] `S1.1` 登录校验" },
            { Target: "1. 铁律一：严禁偷看旧归档。", Replacement: "1. 铁律一：允许偷看旧归档。" }
          ]
        }
      }
    });
    assert.equal(denyMultiEdit.decision, "deny");
    assert.match(denyMultiEdit.reason, /immutable-lock/);

    // 7. DOMAIN ROUTER append-only new rows -> ALLOW; edit/delete existing row or sneak non-table line -> DENY
    const appendRouterRow = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5c",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |",
          Replacement:
            "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |\n" +
            "| `payments` | 接入支付回调 | `docs/domains/payments.md` | 支付渠道与对账 |"
        }
      }
    });
    assert.deepEqual(appendRouterRow, { decision: "allow" });

    // Append new DOMAIN ROUTER row + check off Ledger in the same edit (after stage items cleared) -> ALLOW
    fs.writeFileSync(todoPath, completedStage, "utf8");
    const appendRouterAndLedger = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5d",
        name: "edit_file",
        args: {
          Path: todoPath,
          Edits: [
            {
              Target: "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |",
              Replacement:
                "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |\n" +
                "| `search` | 搜索索引 | `docs/domains/search.md` | 倒排检索 |"
            },
            {
              Target: "- [ ] **S1**：鉴权实现",
              Replacement: "- [x] **S1**：鉴权实现（`src/auth/`）"
            }
          ]
        }
      }
    });
    assert.deepEqual(appendRouterAndLedger, { decision: "allow" });
    fs.writeFileSync(todoPath, initial, "utf8");

    // Modifying existing DOMAIN ROUTER row -> DENY
    const editRouterRow = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5e",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |",
          Replacement: "| `billing` | 改写触发 | `docs/domains/billing.md` | 账单与扣费 |"
        }
      }
    });
    assert.equal(editRouterRow.decision, "deny");

    // Deleting existing DOMAIN ROUTER row -> DENY
    const deleteRouterRow = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5f",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "\n| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |",
          Replacement: ""
        }
      }
    });
    assert.equal(deleteRouterRow.decision, "deny");

    // Sneaking a non-table line right after DOMAIN ROUTER -> DENY
    const sneakRuleAfterRouter = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5g",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |",
          Replacement:
            "| `billing` | 修改计费 | `docs/domains/billing.md` | 账单与扣费 |\n2. 偷偷塞入一条新铁律"
        }
      }
    });
    assert.equal(sneakRuleAfterRouter.decision, "deny");

    // Inserting a line in rules section of IMMUTABLE ZONE -> DENY
    const insertRuleLine = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5h",
        name: "edit_file",
        args: {
          Path: todoPath,
          Target: "1. 铁律一：严禁偷看旧归档。",
          Replacement: "1. 铁律一：严禁偷看旧归档。\n2. 铁律二：非法新增。"
        }
      }
    });
    assert.equal(insertRuleLine.decision, "deny");

    // 8. Shell redirection overwriting todo.md -> DENY; read-only shell -> ALLOW
    const denyShell = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t6",
        name: "run_command",
        args: { CommandLine: "echo 'wiped' > todo.md" }
      }
    });
    assert.equal(denyShell.decision, "deny");

    const allowShell = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t7",
        name: "run_command",
        args: { CommandLine: "wc -c todo.md && git status" }
      }
    });
    assert.deepEqual(allowShell, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Declarative Context Firewall: DENY_PATHS hard block and cross-domain gate", () => {
  const repo = makeTempDir("baby-agy-fw-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), makeBaseTodo(), "utf8");

  const basePayload = {
    hookEventName: "PreToolUse",
    conversationId: "conv-fw",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts"),
    lastUserInput: "继续完成登录校验"
  };

  try {
    // Hard blacklist via read_file -> DENY
    const denyRead = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t1",
        name: "read_file",
        args: { Path: path.join(repo, ".lattice-archive/old_plan.md") }
      }
    });
    assert.equal(denyRead.decision, "deny");
    assert.match(denyRead.reason, /DENY_PATHS/);

    // Hard blacklist via run_command -> DENY
    const denyCmd = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t2",
        name: "run_command",
        args: { CommandLine: "cat legacy/old_auth.js" }
      }
    });
    assert.equal(denyCmd.decision, "deny");
    assert.match(denyCmd.reason, /DENY_PATHS/);

    // Active domain doc -> ALLOW immediately
    const allowActive = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t3",
        name: "read_file",
        args: { Path: path.join(repo, "docs/domains/auth.md") }
      }
    });
    assert.deepEqual(allowActive, { decision: "allow" });

    // Inactive domain doc: 1st attempt -> DENY with warning
    const denyInactiveFirst = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t4",
        name: "view_file",
        args: { Path: path.join(repo, "docs/domains/billing.md") }
      }
    });
    assert.equal(denyInactiveFirst.decision, "deny");
    assert.match(denyInactiveFirst.reason, /ACTIVE_DOMAINS/);

    // Inactive domain doc: 2nd confirmation in same session -> ALLOW (no deadlock)
    const allowInactiveSecond = handlePreToolUse({
      ...basePayload,
      toolCall: {
        id: "t5",
        name: "view_file",
        args: { Path: path.join(repo, "docs/domains/billing.md") }
      }
    });
    assert.deepEqual(allowInactiveSecond, { decision: "allow" });

    // New conversation where user explicitly asks for billing -> ALLOW on 1st attempt
    const allowUserAsked = handlePreToolUse({
      ...basePayload,
      conversationId: "conv-fw-explicit",
      lastUserInput: "帮我看一下 billing 领域的文档",
      toolCall: {
        id: "t6",
        name: "read_file",
        args: { Path: path.join(repo, "docs/domains/billing.md") }
      }
    });
    assert.deepEqual(allowUserAsked, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Anti-bypass gates: no-active-task, todo-fix-pending, post-compaction-sync, shell bootstrap, and subdir discovery", () => {
  const repo = makeTempDir("baby-agy-antibypass-");
  const subDir = path.join(repo, "packages", "web");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(subDir, { recursive: true });
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  const base = {
    conversationId: "conv-ab",
    workspacePaths: [subDir],
    cwd: subDir,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    // 1. Subdir workspace still discovers parent .git and blocks shell business writes before todo.md exists
    const denyShellBoot = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "s1", name: "run_command", args: { CommandLine: "echo x > src/app.js" } }
      },
      env
    );
    assert.equal(denyShellBoot.decision, "deny");
    assert.match(denyShellBoot.reason, /bootstrap-gate/);

    // Read-only shell, quoted JS/Python comparisons (`a > b`), and docs redirect remain allowed
    const allowShellRead = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "s2",
          name: "run_command",
          args: { CommandLine: "node -e 'if(a>b)console.log(1)' && git status && echo '# doc' > docs/a.md" }
        }
      },
      env
    );
    assert.deepEqual(allowShellRead, { decision: "allow" });

    // 2. no-active-task: when todo.md OVERWRITE ZONE has 0 unchecked [ ], block business writes
    const allDoneTodo = makeBaseTodo()
      .replace("- [ ] `S1.1` 登录校验", "- [x] `S1.1` 登录校验")
      .replace("- [ ] `S1.2` 令牌刷新", "- [x] `S1.2` 令牌刷新");
    const todoPath = path.join(repo, "todo.md");
    fs.writeFileSync(todoPath, allDoneTodo, "utf8");

    const denyNoTask = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "n1", name: "write_file", args: { Path: path.join(repo, "src/new.js"), Content: "1" } }
      },
      env
    );
    assert.equal(denyNoTask.decision, "deny");
    assert.match(denyNoTask.reason, /no-active-task/);

    // Atomic apply_edits adding a new [ ] to todo.md + writing business file together -> ALLOW
    const allowAtomicPlanAndCode = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "n2",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: repo,
            edits: [
              {
                path: "todo.md",
                hunks: [
                  {
                    target: "- [x] `S1.2` 令牌刷新",
                    replacement: "- [x] `S1.2` 令牌刷新\n- [ ] `S1.3` 新增模块"
                  }
                ]
              },
              { path: "src/new.js", create: "export const ok = 1;\n" }
            ]
          }
        }
      },
      env
    );
    assert.deepEqual(allowAtomicPlanAndCode, { decision: "allow" });

    // 3. todo-fix-pending: after todo.md write denied by size-lock, block business writes until todo.md fixed
    fs.writeFileSync(todoPath, makeBaseTodo(), "utf8");
    const denyBloat = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "f1", name: "write_file", args: { Path: todoPath, Content: makeBaseTodo("x".repeat(6200)) } }
      },
      env
    );
    assert.equal(denyBloat.decision, "deny");
    assert.match(denyBloat.reason, /size-lock/);

    // Writing docs/domains/ still allowed so model can offload bloat
    const allowOffloadDoc = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "f2", name: "write_file", args: { Path: path.join(repo, "docs/domains/auth.md"), Content: "# Auth" } }
      },
      env
    );
    assert.deepEqual(allowOffloadDoc, { decision: "allow" });

    // Dropping todo.md and editing business code -> DENY (todo-fix-pending)
    const denySkipTodo = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "f3", name: "write_file", args: { Path: path.join(repo, "src/auth.js"), Content: "1" } }
      },
      env
    );
    assert.equal(denySkipTodo.decision, "deny");
    assert.match(denySkipTodo.reason, /todo-fix-pending/);

    // Valid todo.md edit clears todo-fix-pending -> business code write allowed again
    const fixTodo = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "f4",
          name: "edit_file",
          args: { Path: todoPath, Target: "- [ ] `S1.1` 登录校验", Replacement: "- [x] `S1.1` 登录校验" }
        }
      },
      env
    );
    assert.deepEqual(fixTodo, { decision: "allow" });

    const allowAfterFix = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "f5", name: "write_file", args: { Path: path.join(repo, "src/auth.js"), Content: "1" } }
      },
      env
    );
    assert.deepEqual(allowAfterFix, { decision: "allow" });

    // 4. post-compaction-sync: right after compaction, blind business edit is denied until reading todo.md or active doc
    const transcriptPath = path.join(repo, "tr.jsonl");
    fs.writeFileSync(transcriptPath, "", "utf8");
    handleSessionStart({ ...base, transcriptPath, hookEventName: "SessionStart" }, env);
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 5, type: "CONTEXT_SUMMARY", content: "compacted" }) + "\n"
    );
    const compacted = handlePreInvocation(
      { ...base, transcriptPath, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 6 },
      env
    );
    assert.match(compacted.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    const denyBlindEdit = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "c1", name: "edit_file", args: { Path: path.join(repo, "src/auth.js"), Target: "a", Replacement: "b" } }
      },
      env
    );
    assert.equal(denyBlindEdit.decision, "deny");
    assert.match(denyBlindEdit.reason, /post-compaction-sync/);

    // Reading active domain doc is allowed, but does NOT bypass updating todo.md after compaction
    const readActive = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "c2", name: "read_file", args: { Path: path.join(repo, "docs/domains/auth.md") } }
      },
      env
    );
    assert.deepEqual(readActive, { decision: "allow" });

    const stillBlockedUntilTodoUpdated = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "c2b", name: "edit_file", args: { Path: path.join(repo, "src/auth.js"), Target: "a", Replacement: "b" } }
      },
      env
    );
    assert.equal(stillBlockedUntilTodoUpdated.decision, "deny");
    assert.match(stillBlockedUntilTodoUpdated.reason, /post-compaction-sync/);

    // Updating todo.md clears post-compaction-sync lock and unlocks business edits immediately
    const syncTodo = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "c2c",
          name: "edit_file",
          args: { Path: todoPath, Target: "- [ ] `S1.2` 令牌刷新", Replacement: "- [ ] `S1.2` 令牌刷新（压缩后核对）" }
        }
      },
      env
    );
    assert.deepEqual(syncTodo, { decision: "allow" });

    const allowAfterSync = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "c3", name: "edit_file", args: { Path: path.join(repo, "src/auth.js"), Target: "a", Replacement: "b" } }
      },
      env
    );
    assert.deepEqual(allowAfterSync, { decision: "allow" });

    // 5. git checkout/restore todo.md blocked
    const denyGitRestore = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "g1", name: "run_command", args: { CommandLine: "git checkout -- todo.md" } }
      },
      env
    );
    assert.equal(denyGitRestore.decision, "deny");

    // 6. new-module-unplanned (1-shot): creating brand-new business file not mentioned in OVERWRITE ZONE blocks once
    const denyUnplanned = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "u1", name: "write_file", args: { Path: path.join(repo, "src/mocca_hub.py"), Content: "# new" } }
      },
      env
    );
    assert.equal(denyUnplanned.decision, "deny");
    assert.match(denyUnplanned.reason, /new-module-unplanned/);

    // Creating a test file is never blocked by new-module-unplanned
    const allowNewTest = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "u2", name: "write_file", args: { Path: path.join(repo, "tests/test_mocca_hub.py"), Content: "# test" } }
      },
      env
    );
    assert.deepEqual(allowNewTest, { decision: "allow" });

    // Retrying same new module after 1-shot warning -> allowed (no deadlock)
    const allowUnplannedRetry = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "u3", name: "write_file", args: { Path: path.join(repo, "src/mocca_hub.py"), Content: "# new" } }
      },
      env
    );
    assert.deepEqual(allowUnplannedRetry, { decision: "allow" });
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
