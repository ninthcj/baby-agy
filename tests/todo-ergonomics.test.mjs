import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  formatCompactNextText,
  parseTodoMd,
  splitTaskContractAndNote
} from "../lib/parser.mjs";
import { validateTodoMutation } from "../lib/guard.mjs";
import { diffNewlyCompleted } from "../lib/fs-sync.mjs";
import { handlePreInvocation, handleSessionStart } from "../lib/handlers.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeLatticeShapedTodo(overwriteBody, padImmBytes = 0) {
  const padLine = padImmBytes > 0 ? `\n- Notes: ${"x".repeat(padImmBytes)}` : "";
  return `# Lattice \`todo.md\`
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** \`.lattice-archive/\`
- **VERIFY_CMD:** \`uv run pytest -q\`
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Core compiler | \`docs/domains/core.md\` | \`src/core/\` |${padLine}
## Ledger
- [x] **S0**: Bootstrap
- [ ] **S1**: Layer 1 closure
<!-- OVERWRITE ZONE -->
## Layer 1 Closure + Astra-6
- **ACTIVE_DOMAINS:** \`core\`
${overwriteBody}
`;
}

test("splitTaskContractAndNote ignores inline/backtick arrows and splits live progress tails", () => {
  const line =
    "**L1-SEAL（封板）**：实跑 `ar-SA→ja-JP` + P0→P5 对照表 → W1 180/180 绿 → 7 席盲审 REJECT";
  const parts = splitTaskContractAndNote(line);
  assert.equal(parts.contract, "**L1-SEAL（封板）**：实跑 `ar-SA→ja-JP` + P0→P5 对照表");
  assert.equal(parts.note, "W1 180/180 绿 → 7 席盲审 REJECT");
  assert.equal(parts.latestNote, "7 席盲审 REJECT");

  const asciiArrow = "`T1` Build parser -> pass 1 -> pass 2";
  const asciiParts = splitTaskContractAndNote(asciiArrow);
  assert.equal(asciiParts.contract, "`T1` Build parser");
  assert.equal(asciiParts.latestNote, "pass 2");

  const compact = formatCompactNextText(line, 120);
  assert.match(compact, /L1-SEAL/);
  assert.match(compact, /7 席盲审 REJECT/);
  assert.ok(!compact.includes("W1 180/180 绿"), "intermediate stale arrow hops must collapse");
});

test("validateTodoMutation decouples immutable contract from mutable progress tails and allows compact [-] tombstones", () => {
  const bloatedLine =
    "  - [~] **L1-V2C**：全仓回归 + 5 方向串行 GPU + `es→en` 投影 → W3A 实跑中 → W4B 302/302 绿 → W6 305/305 绿";
  const parenIdLine =
    "  - [~] **L1-SEAL（第 1 层专项验收封板）**：实跑 `ar-SA→ja-JP` 对照表 → 180/180 绿 → 7 席盲审 REJECT";
  const cur = makeLatticeShapedTodo(`${parenIdLine}\n${bloatedLine}\n  - [~] \`A6-P1\` 零成本体检`);

  // 1. Refreshing multi-hop progress tail in-place while preserving contract -> ALLOW
  const refreshed = validateTodoMutation(
    cur,
    cur.replace(
      bloatedLine,
      "  - [~] **L1-V2C**：全仓回归 + 5 方向串行 GPU + `es→en` 投影 → Neon S1 v5 PASS (12/12)"
    )
  );
  assert.deepEqual(refreshed, { ok: true });

  // 2. Weakening the contract before ` → ` -> DENY (checklist-rewrite)
  const weakened = validateTodoMutation(
    cur,
    cur.replace(
      bloatedLine,
      "  - [~] **L1-V2C**：只跑单测 → Neon S1 v5 PASS"
    )
  );
  assert.equal(weakened.ok, false);
  assert.match(weakened.reason, /checklist-rewrite/);

  // 3. Bare-flipping [~] -> [-] while keeping the exact same old progress tail -> DENY (scope-cut)
  const bareFlip = validateTodoMutation(
    cur,
    cur.replace(bloatedLine, bloatedLine.replace("- [~]", "- [-]"))
  );
  assert.equal(bareFlip.ok, false);
  assert.match(bareFlip.reason, /scope-cut/);

  // 4. Contract-preserving drop that sheds stale ` → ` tail and states a new reason -> ALLOW
  const contractDrop = validateTodoMutation(
    cur,
    cur.replace(
      bloatedLine,
      "  - [-] **L1-V2C**：全仓回归 + 5 方向串行 GPU + `es→en` 投影 — superseded by A6-P5"
    )
  );
  assert.deepEqual(contractDrop, { ok: true });

  // 5. Compact ID tombstone sheds 800B log while recording explicit new reason (including full-width paren IDs) -> ALLOW
  const compactDrop = validateTodoMutation(
    cur,
    cur
      .replace(bloatedLine, "  - [-] **L1-V2C** — superseded by A6-P5")
      .replace(parenIdLine, "  - [-] **L1-SEAL**（原因：合入 A6-P5 统一封板）")
  );
  assert.deepEqual(compactDrop, { ok: true });

  // 6. Faking a compact drop by merely truncating original contract text without a new reason -> DENY (scope-cut)
  const fakeDrop = validateTodoMutation(
    cur,
    cur.replace(bloatedLine, "  - [-] **L1-V2C** 全仓回归")
  );
  assert.equal(fakeDrop.ok, false);
  assert.match(fakeDrop.reason, /scope-cut/);

  // 7. diffNewlyCompleted matches when [~] refreshes its ` → ` tail while ticking [x]
  const prevSnap = parseTodoMd(cur).overwriteChecklist;
  const completedTodo = cur.replace(
    bloatedLine,
    "  - [x] **L1-V2C**：全仓回归 + 5 方向串行 GPU + `es→en` 投影 → 12/12 PASS"
  );
  const nextSnap = parseTodoMd(completedTodo).overwriteChecklist;
  const newlyDone = diffNewlyCompleted(prevSnap, nextSnap);
  assert.equal(newlyDone.length, 1);
  assert.match(newlyDone[0], /L1-V2C/);
});

test("parseTodoMd picks latest leaf [~] for NEXT, skips parent containers, and surfaces WIP_FOCUS + 5KB TODO_BUDGET", () => {
  const repo = makeTempDir("baby-agy-ergonomics-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  const body = [
    "  - [~] **L1-SEAL**：古老封板项 → W1 → W2 → REJECT",
    "  - [~] **L1-V2D**：Astra-5 父容器：",
    "    - [~] **L1-V2D3**：5+2 重投影",
    "  - [x] `A6-P0` 数学定稿",
    "  - [~] `A6-P1` 零成本体检(例句闭包+零频空洞)",
    "  - [ ] `A6-P2` 闭卷消融"
  ].join("\n");
  // Pad IMMUTABLE ZONE so total size crosses 5 KB soft target (5120B <= size < 6144B)
  const heavyTodo = makeLatticeShapedTodo(body, 4800);
  assert.ok(Buffer.byteLength(heavyTodo, "utf8") >= 5120 && Buffer.byteLength(heavyTodo, "utf8") <= 6144);
  fs.writeFileSync(todoPath, heavyTodo, "utf8");

  const parsed = parseTodoMd(heavyTodo);
  // Parent container L1-V2D must be excluded from leafInProgressItems
  assert.equal(parsed.inProgressItems.length, 4);
  assert.equal(parsed.leafInProgressItems.length, 3);
  // Latest leaf [~] must be A6-P1, NOT stale L1-SEAL or parent L1-V2D
  assert.equal(parsed.nextItem?.text, "`A6-P1` 零成本体检(例句闭包+零频空洞)");

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };
  const base = {
    conversationId: "conv-ergonomics",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  try {
    const startRes = handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    const startMsg = startRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(startMsg, /NEXT \[~\]: `A6-P1`/);
    assert.match(startMsg, /WIP_FOCUS: 3 concurrent \[~\] items/);
    assert.match(startMsg, /TODO_BUDGET:.*\/6144B/);

    // Tick A6-P1 -> [x] on disk and confirm milestone-transition includes budget cue
    fs.writeFileSync(
      todoPath,
      heavyTodo.replace(
        "  - [~] `A6-P1` 零成本体检(例句闭包+零频空洞)",
        "  - [x] `A6-P1` 零成本体检(例句闭包+零频空洞) → 0空洞"
      ),
      "utf8"
    );
    const preInv = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    const transMsg = preInv.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(transMsg, /milestone-transition/);
    assert.match(transMsg, /todo\.md \d+%/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
