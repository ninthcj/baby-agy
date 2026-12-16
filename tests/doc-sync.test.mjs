import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTodoMd } from "../lib/parser.mjs";
import { expandBracePath, findBrokenDocPaths, resolveAffectedDocsForFiles } from "../lib/doc-sync.mjs";
import {
  handlePostToolUse,
  handlePreInvocation,
  handleSessionStart,
  handleStop
} from "../lib/handlers.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TODO_WITH_PLAN = `# Demo todo.md
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** \`docs/plans/archive/, legacy/\`
- **VERIFY_CMD:** \`node --test\`
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Core runtime | \`docs/domains/core.md\` | \`lib/{engine,state}.mjs\` |
| \`cli\` | CLI commands | \`docs/domains/cli.md\` | \`cli/\` |
## Ledger
- [ ] **S1**: Build v1
<!-- OVERWRITE ZONE -->
## S1 (Active Stage)
- **ACTIVE_DOMAINS:** \`core\`
- **ACTIVE_PLAN:** \`docs/plans/s1.md\`
- [ ] \`S1.1\` Implement engine and cli wiring
`;

test("expandBracePath and resolveAffectedDocsForFiles match exact, dir, and brace boundaries with ACTIVE_PLAN", () => {
  assert.deepEqual(expandBracePath("lib/{engine,state}.mjs"), ["lib/engine.mjs", "lib/state.mjs"]);
  assert.deepEqual(expandBracePath("cli/watch.mjs"), ["cli/watch.mjs"]);
  assert.deepEqual(expandBracePath("lib/{a,{b}}"), []);

  const parsed = parseTodoMd(TODO_WITH_PLAN);
  assert.equal(parsed.activePlan, "docs/plans/s1.md");

  // Editing cli/watch.mjs targets docs/domains/cli.md even when ACTIVE_DOMAINS is core!
  const cliHit = resolveAffectedDocsForFiles(["cli/watch.mjs"], parsed);
  assert.equal(cliHit.matchedByBoundary, true);
  assert.deepEqual(cliHit.docs, ["docs/plans/s1.md", "docs/domains/cli.md"]);

  // Editing lib/engine.mjs matches brace rule lib/{engine,state}.mjs
  const coreHit = resolveAffectedDocsForFiles(["lib/engine.mjs"], parsed);
  assert.equal(coreHit.matchedByBoundary, true);
  assert.deepEqual(coreHit.docs, ["docs/plans/s1.md", "docs/domains/core.md"]);

  // Unmatched file falls back to ACTIVE_DOMAINS + ACTIVE_PLAN
  const fallback = resolveAffectedDocsForFiles(["scripts/misc.mjs"], parsed);
  assert.equal(fallback.matchedByBoundary, false);
  assert.deepEqual(fallback.docs, ["docs/plans/s1.md", "docs/domains/core.md"]);

  // ACTIVE_PLAN: none -> null
  const noPlan = parseTodoMd(TODO_WITH_PLAN.replace("docs/plans/s1.md", "none"));
  assert.equal(noPlan.activePlan, null);
});

test("findBrokenDocPaths detects stale refs in ACTIVE_DOMAINS & DOMAIN ROUTER without false positives on fenced code or future plan files", () => {
  const repo = makeTempDir("baby-agy-doc-drift-");
  try {
    fs.mkdirSync(path.join(repo, "lib"), { recursive: true });
    fs.mkdirSync(path.join(repo, "cli"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs", "domains"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs", "plans"), { recursive: true });

    fs.writeFileSync(path.join(repo, "lib", "engine.mjs"), "export const ok = 1;\n", "utf8");
    // lib/state.mjs intentionally missing to trigger drift!
    fs.writeFileSync(
      path.join(repo, "docs", "domains", "core.md"),
      [
        "# Core",
        "Entrypoints: `lib/{engine,state}.mjs` and `lib/deleted-helper.mjs:10-20`.",
        "Archived ref (must be ignored via DENY_PATHS): `docs/plans/archive/old.md`.",
        "Placeholders (must be ignored): `lib/*.mjs`, `<root>/foo.mjs`, `/abs/path.mjs`.",
        "```js",
        "// Fenced snippet (must be ignored): `lib/fake-in-code-block.mjs`",
        "```"
      ].join("\n"),
      "utf8"
    );
    fs.writeFileSync(path.join(repo, "docs", "domains", "cli.md"), "# CLI\n", "utf8");
    // Plan mentions future file lib/not-created-yet.mjs -> must NOT be flagged!
    fs.writeFileSync(path.join(repo, "docs", "plans", "s1.md"), "Will create `lib/not-created-yet.mjs`.\n", "utf8");

    const parsed = parseTodoMd(TODO_WITH_PLAN);
    const issues = findBrokenDocPaths(repo, parsed);
    assert.deepEqual(issues, [
      { doc: "docs/domains/core.md", brokenPath: "lib/state.mjs" },
      { doc: "docs/domains/core.md", brokenPath: "lib/deleted-helper.mjs" }
    ]);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Lifecycle integration: ACTIVE_PLAN in READ, boundary-targeted Stop closeout, and 1-shot [baby-agy:doc-drift] after todo.md sync", () => {
  const repo = makeTempDir("baby-agy-ssot-e2e-");
  const artDir = path.join(repo, ".artifacts");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "lib"), { recursive: true });
    fs.mkdirSync(path.join(repo, "cli"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs", "domains"), { recursive: true });
    fs.mkdirSync(path.join(repo, "docs", "plans"), { recursive: true });

    fs.writeFileSync(path.join(repo, "todo.md"), TODO_WITH_PLAN, "utf8");
    fs.writeFileSync(path.join(repo, "lib", "engine.mjs"), "export const a = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "cli", "watch.mjs"), "export const w = 1;\n", "utf8");
    fs.writeFileSync(path.join(repo, "docs", "domains", "core.md"), "Uses `lib/engine.mjs` and `lib/ghost.mjs`.\n", "utf8");
    fs.writeFileSync(path.join(repo, "docs", "domains", "cli.md"), "Uses `cli/watch.mjs`.\n", "utf8");
    fs.writeFileSync(path.join(repo, "docs", "plans", "s1.md"), "# S1 Plan\n", "utf8");

    const base = {
      conversationId: "conv-ssot",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir
    };

    // 1. SessionStart pre-digests ACTIVE_PLAN ahead of ACTIVE_DOMAINS in READ:
    const start = handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    const startMsg = start.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.ok(startMsg.includes("READ:docs/plans/s1.md,docs/domains/core.md"));

    // 2. Edit cli/watch.mjs without updating todo.md -> Stop closeout specifically names docs/domains/cli.md + ACTIVE_PLAN!
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "w1", name: "write_file", args: { Path: path.join(repo, "cli", "watch.mjs") } }
      },
      env
    );
    const stopRes = handleStop(
      { ...base, hookEventName: "Stop", terminationReason: "NO_TOOL_CALL", continuationActive: false },
      env
    );
    assert.equal(stopRes.decision, "continue");
    assert.match(stopRes.reason, /docs\/plans\/s1\.md,docs\/domains\/cli\.md/);

    // 3. Tick S1.1 [x] in todo.md -> next PreInvocation emits BOTH milestone-transition (with archive cue) AND 1-shot doc-drift!
    const doneTodo = TODO_WITH_PLAN.replace("- [ ] `S1.1`", "- [x] `S1.1`");
    fs.writeFileSync(path.join(repo, "todo.md"), doneTodo, "utf8");
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "t1", name: "write_file", args: { Path: path.join(repo, "todo.md") } }
      },
      env
    );

    const nextPre = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 5 },
      env
    );
    const nextMsg = nextPre.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(nextMsg, /\[baby-agy:milestone-transition\]/);
    assert.match(nextMsg, /Docs: docs\/plans\/s1\.md,docs\/domains\/cli\.md/);
    assert.match(nextMsg, /archive docs\/plans\/s1\.md to docs\/plans\/archive\//);
    assert.match(nextMsg, /\[baby-agy:doc-drift\]/);
    assert.match(nextMsg, /docs\/domains\/core\.md -> lib\/ghost\.mjs/);

    // 4. Immediately following PreInvocation is strictly {} (doc-drift consumed 1-shot, zero idle noise!)
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2, initialNumSteps: 6 }, env),
      {}
    );
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
