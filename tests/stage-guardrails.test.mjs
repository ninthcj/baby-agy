import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTodoMd } from "../lib/parser.mjs";
import { validateTodoMutation } from "../lib/guard.mjs";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop
} from "../lib/handlers.mjs";
import { buildHandoffPrompt, getSidecarState, toggleTodoChecklistItem } from "../lib/sidecar-service.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeStageTodo({
  rulesBlock = `### 阶段注意事项
- 纯离线蒸馏，严禁联网抓取语料
- 禁 mock 假数据，结案交 5 条真实样例`,
  stageDeny = "- **DENY_PATHS:** `phase2/, scripts/crawler/`",
  items = `- [ ] \`S1.1\` 跑满全量 7 库并输出 20 条样例
- [ ] \`S1.2\` 补齐溯源三态校验`
} = {}) {
  return `# Project \`todo.md\`
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** \`.archive/\`
- **VERIFY_CMD:** \`node --test\`
## Core Rules
1. Never read archived legacy files.
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Core pipeline | \`docs/domains/core.md\` | \`src/\` |
## Ledger
- [x] **S0**: Bootstrap
- [ ] **S1**: Offline distillation
- [ ] **S2**: Cross-review
<!-- OVERWRITE ZONE -->
## S1 (Offline Distillation)
- **ACTIVE_DOMAINS:** \`core\`
${stageDeny}
${rulesBlock}
${items}
`;
}

test("parseTodoMd parses STAGE_RULES (heading, inline, indented) and unions stage DENY_PATHS", () => {
  // 1. Heading bullets + stage DENY_PATHS
  const p1 = parseTodoMd(makeStageTodo());
  assert.equal(p1.activeStageTitle, "S1 (Offline Distillation)");
  assert.deepEqual(p1.stageRules, [
    "纯离线蒸馏，严禁联网抓取语料",
    "禁 mock 假数据，结案交 5 条真实样例"
  ]);
  assert.deepEqual(p1.stageDenyPaths, ["phase2", "scripts/crawler"]);
  assert.deepEqual(p1.denyPaths, [".archive", "phase2", "scripts/crawler"]);

  // 2. Inline directive split on ';' and '；' (preserving commas inside a rule)
  const p2 = parseTodoMd(
    makeStageTodo({
      rulesBlock: "- **STAGE_RULES:** 纯离线，禁爬外网；禁 mock 假数据; 结案交真实样例"
    })
  );
  assert.deepEqual(p2.stageRules, ["纯离线，禁爬外网", "禁 mock 假数据", "结案交真实样例"]);

  // 3. Bold label + indented bullets
  const p3 = parseTodoMd(
    makeStageTodo({
      rulesBlock: "- **STAGE_RULES:**\n  - Rule A, with comma\n  - Rule B"
    })
  );
  assert.deepEqual(p3.stageRules, ["Rule A, with comma", "Rule B"]);
});

test("Stage anti-shortcutting locks: STAGE_RULES, stage DENY_PATHS, scope-cut, checklist-rewrite, premature Ledger", () => {
  const cur = makeStageTodo();

  // 1. Deleting a STAGE_RULES line mid-stage -> DENY (stage-rule-lock)
  const delRule = validateTodoMutation(
    cur,
    cur.replace("- 禁 mock 假数据，结案交 5 条真实样例\n", "")
  );
  assert.equal(delRule.ok, false);
  assert.match(delRule.reason, /stage-rule-lock/);

  // 2. Weakening a STAGE_RULES line mid-stage -> DENY (stage-rule-lock)
  const weakenRule = validateTodoMutation(
    cur,
    cur.replace("纯离线蒸馏，严禁联网抓取语料", "尽量离线，必要时可联网")
  );
  assert.equal(weakenRule.ok, false);
  assert.match(weakenRule.reason, /stage-rule-lock/);

  // 3. Appending a new STAGE_RULES line mid-stage -> ALLOW
  const appendRule = validateTodoMutation(
    cur,
    cur.replace(
      "- 禁 mock 假数据，结案交 5 条真实样例",
      "- 禁 mock 假数据，结案交 5 条真实样例\n- 严禁静默吞异常"
    )
  );
  assert.deepEqual(appendRule, { ok: true });

  // 4. Removing stage-level DENY_PATHS mid-stage -> DENY (stage-rule-lock)
  const dropStageDeny = validateTodoMutation(
    cur,
    cur.replace("- **DENY_PATHS:** `phase2/, scripts/crawler/`", "- **DENY_PATHS:** `phase2/`")
  );
  assert.equal(dropStageDeny.ok, false);
  assert.match(dropStageDeny.reason, /stage-rule-lock/);

  // 5. Silently deleting an unfinished [ ] item mid-stage -> DENY (scope-cut)
  const deleteTask = validateTodoMutation(cur, cur.replace("- [ ] `S1.2` 补齐溯源三态校验\n", ""));
  assert.equal(deleteTask.ok, false);
  assert.match(deleteTask.reason, /scope-cut/);

  // 6. Marking [-] without an explicit reason -> DENY (scope-cut)
  const bareDrop = validateTodoMutation(
    cur,
    cur.replace("- [ ] `S1.2` 补齐溯源三态校验", "- [-] `S1.2` 补齐溯源三态校验")
  );
  assert.equal(bareDrop.ok, false);
  assert.match(bareDrop.reason, /scope-cut/);

  // 7. Marking [-] WITH explicit appended reason -> ALLOW
  const explainedDrop = validateTodoMutation(
    cur,
    cur.replace(
      "- [ ] `S1.2` 补齐溯源三态校验",
      "- [-] `S1.2` 补齐溯源三态校验（原因：用户确认迁至 S2）"
    )
  );
  assert.deepEqual(explainedDrop, { ok: true });

  // 8. Rewriting/weakening checklist text before/while ticking [x] -> DENY (checklist-rewrite)
  const rewriteTick = validateTodoMutation(
    cur,
    cur.replace(
      "- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例",
      "- [x] `S1.1` 跑通 1 条样例"
    )
  );
  assert.equal(rewriteTick.ok, false);
  assert.match(rewriteTick.reason, /checklist-rewrite/);

  // 9. Ticking [x] while preserving original text and appending proof -> ALLOW
  const honestTick = validateTodoMutation(
    cur,
    cur.replace(
      "- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例",
      "- [x] `S1.1` 跑满全量 7 库并输出 20 条样例（实跑 7/7 库，输出 20 条）"
    )
  );
  assert.deepEqual(honestTick, { ok: true });

  // 10. Legitimate sub-splitting of 1 [ ] item into >=2 [ ] sub-items -> ALLOW
  const splitTask = validateTodoMutation(
    cur,
    cur.replace(
      "- [ ] `S1.2` 补齐溯源三态校验",
      "- [ ] `S1.2a` 补齐溯源解析\n- [ ] `S1.2b` 补齐三态单测"
    )
  );
  assert.deepEqual(splitTask, { ok: true });

  // 11. Premature Ledger [x] while S1.2 is still [ ] -> DENY (premature-ledger-tick)
  const prematureLedger = validateTodoMutation(
    cur,
    cur
      .replace("- [ ] **S1**: Offline distillation", "- [x] **S1**: Offline distillation")
      .replace("- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例", "- [x] `S1.1` 跑满全量 7 库并输出 20 条样例")
  );
  assert.equal(prematureLedger.ok, false);
  assert.match(prematureLedger.reason, /premature-ledger-tick/);

  // 12. Premature Ledger [x] + stage wipe while unfinished items remain -> DENY (premature-ledger-tick)
  const prematureCutover = validateTodoMutation(
    cur,
    cur
      .replace("- [ ] **S1**: Offline distillation", "- [x] **S1**: Offline distillation")
      .replace("## S1 (Offline Distillation)", "## S2 (Cross-review)")
      .replace(
        "- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例\n- [ ] `S1.2` 补齐溯源三态校验",
        "- [ ] `S2.1` 双模型交叉盲审"
      )
  );
  assert.equal(prematureCutover.ok, false);
  assert.match(prematureCutover.reason, /premature-ledger-tick/);

  // 13. Atomic final tick (all remaining items [x] + Ledger [x] together in same stage) -> ALLOW
  const atomicFinal = validateTodoMutation(
    cur,
    cur
      .replace("- [ ] **S1**: Offline distillation", "- [x] **S1**: Offline distillation (`docs/s1.md`)")
      .replace("- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例", "- [x] `S1.1` 跑满全量 7 库并输出 20 条样例")
      .replace("- [ ] `S1.2` 补齐溯源三态校验", "- [x] `S1.2` 补齐溯源三态校验")
  );
  assert.deepEqual(atomicFinal, { ok: true });

  // 14. Clean cutover AFTER current stage is all done: replacing STAGE_RULES, stage DENY_PATHS, and checklist -> ALLOW
  const allDone = cur
    .replace("- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例", "- [x] `S1.1` 跑满全量 7 库并输出 20 条样例")
    .replace("- [ ] `S1.2` 补齐溯源三态校验", "- [x] `S1.2` 补齐溯源三态校验");
  const nextStage = `# Project \`todo.md\`
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** \`.archive/\`
- **VERIFY_CMD:** \`node --test\`
## Core Rules
1. Never read archived legacy files.
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Core pipeline | \`docs/domains/core.md\` | \`src/\` |
## Ledger
- [x] **S0**: Bootstrap
- [x] **S1**: Offline distillation (\`out/s1.json\`)
- [ ] **S2**: Cross-review
<!-- OVERWRITE ZONE -->
## S2 (Cross-review)
- **ACTIVE_DOMAINS:** \`core\`
### STAGE_RULES
- 双模型交叉盲审，禁止单模型自审
- [ ] \`S2.1\` 运行双模型交叉评审
`;
  const cleanCutover = validateTodoMutation(allDone, nextStage);
  assert.deepEqual(cleanCutover, { ok: true });
});

test("Lifecycle integration: stage DENY_PATHS firewall, STAGE_RULES surfacing (SessionStart/Stop/unverified-tick/Sidecar/Handoff)", () => {
  const repo = makeTempDir("baby-agy-stage-guard-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "phase2"), { recursive: true });
  fs.writeFileSync(path.join(repo, "src/run.js"), "export const ok = 1;\n", "utf8");
  fs.writeFileSync(path.join(repo, "phase2/secret.js"), "export const p2 = 2;\n", "utf8");
  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(todoPath, makeStageTodo(), "utf8");

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  const base = {
    conversationId: "conv-stage-guard",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    // 1. SessionStart elevates STAGE_RULES + stage DENY_PATHS into header
    const startRes = handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    const startMsg = startRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(startMsg, /STAGE_RULES:.*纯离线蒸馏.*禁 mock 假数据/);
    assert.match(startMsg, /DENY:.*\.archive,phase2,scripts\/crawler/);

    // 2. Stage-level DENY_PATHS blocks reading phase2/ and running crawler scripts
    const denyP2Read = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "r1", name: "read_file", args: { Path: path.join(repo, "phase2/secret.js") } }
      },
      env
    );
    assert.equal(denyP2Read.decision, "deny");
    assert.match(denyP2Read.reason, /DENY_PATHS.*phase2/);

    const denyCrawlerCmd = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "r2", name: "run_command", args: { CommandLine: "node scripts/crawler/fetch.js" } }
      },
      env
    );
    assert.equal(denyCrawlerCmd.decision, "deny");
    assert.match(denyCrawlerCmd.reason, /DENY_PATHS.*scripts\/crawler/);

    // 3. Edit src/run.js without verifying -> unverified-tick & Stop closeout both surface STAGE_RULES
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "rd1", name: "read_file", args: { Path: path.join(repo, "src/run.js") } }
      },
      env
    );
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "ed1",
          name: "edit_file",
          args: { Path: path.join(repo, "src/run.js"), Target: "ok = 1", Replacement: "ok = 2" }
        }
      },
      env
    );

    const denyUnverified = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "tk1",
          name: "edit_file",
          args: {
            Path: todoPath,
            Target: "- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例",
            Replacement: "- [x] `S1.1` 跑满全量 7 库并输出 20 条样例"
          }
        }
      },
      env
    );
    assert.equal(denyUnverified.decision, "deny");
    assert.match(denyUnverified.reason, /unverified-tick/);
    assert.match(denyUnverified.reason, /STAGE_RULES:.*纯离线蒸馏/);

    const stopRes = handleStop(
      { ...base, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL" },
      env
    );
    assert.equal(stopRes.decision, "continue");
    assert.match(stopRes.reason, /milestone-closeout/);
    assert.match(stopRes.reason, /STAGE_RULES:.*禁 mock 假数据/);

    // 4. Sidecar state exposes stageRules, handoff prompt includes STAGE_RULES, and human toggle to [-] still works
    const sidecarState = getSidecarState(repo, env);
    assert.deepEqual(sidecarState.todo.stageRules, [
      "纯离线蒸馏，严禁联网抓取语料",
      "禁 mock 假数据，结案交 5 条真实样例"
    ]);
    const handoff = buildHandoffPrompt({ repoRoot: repo }, env);
    assert.equal(handoff.ok, true);
    assert.match(handoff.prompt, /STAGE_RULES:.*纯离线蒸馏/);

    const s12Item = sidecarState.todo.checklist.find((c) => c.text.includes("S1.2"));
    const humanDrop = toggleTodoChecklistItem(
      { repoRoot: repo, lineIndex: s12Item.lineIndex, status: "dropped" },
      env
    );
    assert.equal(humanDrop.ok, true);

    // 5. Completing remaining item surfaces Verify STAGE_RULES on stage-done milestone-transition
    const updatedTodo = fs
      .readFileSync(todoPath, "utf8")
      .replace("- [ ] `S1.1` 跑满全量 7 库并输出 20 条样例", "- [x] `S1.1` 跑满全量 7 库并输出 20 条样例");
    fs.writeFileSync(todoPath, updatedTodo, "utf8");
    const preInv = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 1 },
      env
    );
    const transMsg = preInv.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(transMsg, /milestone-transition/);
    assert.match(transMsg, /Verify STAGE_RULES:.*纯离线蒸馏/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
