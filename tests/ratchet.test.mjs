import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart
} from "../lib/handlers.mjs";
import { checkFileSyntaxFast } from "../lib/syntax-check.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TODO_WITH_VERIFY = `# Ratchet Demo
<!-- IMMUTABLE ZONE -->
- **VERIFY_CMD:** \`node --test\`
## Ledger
- [ ] **S1**: Implement feature
<!-- OVERWRITE ZONE -->
## S1 (Active)
- [ ] T1 implement app
- [ ] T2 follow-up
`;

test("1. unverified-tick blocks ticking [x] after business edit until a real check passes, allows [~] and atomic verify", () => {
  const repo = makeTempDir("baby-agy-unverified-tick-");
  const artDir = path.join(repo, ".artifacts");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    const todoPath = path.join(repo, "todo.md");
    const appPath = path.join(repo, "src", "app.mjs");
    fs.writeFileSync(todoPath, TODO_WITH_VERIFY, "utf8");
    fs.writeFileSync(appPath, "export const x = 1;\n", "utf8");

    const base = {
      conversationId: "conv-unverified",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    // Read & edit business file
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: appPath } } },
      env
    );
    fs.writeFileSync(appPath, "export const x = 2;\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w1", name: "write_file", args: { Path: appPath } } },
      env
    );

    // Updating [ ] -> [~] (not ticking [x]) MUST be allowed without running tests
    const wipAllow = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t-wip", name: "edit_file", args: { Path: todoPath, Target: "- [ ] T1", Replacement: "- [~] T1" } }
      },
      env
    );
    assert.equal(wipAllow.decision, "allow");

    // Trying to tick [ ] -> [x] before running VERIFY_CMD -> DENIED!
    const tickDeny = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t-x1", name: "edit_file", args: { Path: todoPath, Target: "- [ ] T1", Replacement: "- [x] T1" } }
      },
      env
    );
    assert.equal(tickDeny.decision, "deny");
    assert.match(tickDeny.reason, /\[baby-agy:unverified-tick\]/);
    assert.match(tickDeny.reason, /node --test/);

    // Running non-verification `git status` MUST NOT satisfy verification!
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "c0", name: "run_command", args: { CommandLine: "git status" } } },
      env
    );
    const stillDeny = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t-x2", name: "edit_file", args: { Path: todoPath, Target: "- [ ] T1", Replacement: "- [x] T1" } }
      },
      env
    );
    assert.equal(stillDeny.decision, "deny");

    // Running passing `node --test` unlocks [x] immediately!
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "c1", name: "run_command", args: { CommandLine: "node --test" } } },
      env
    );
    const tickAllow = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t-x3", name: "edit_file", args: { Path: todoPath, Target: "- [ ] T1", Replacement: "- [x] T1" } }
      },
      env
    );
    assert.equal(tickAllow.decision, "allow");

    // Editing business code AGAIN invalidates prior verification until re-run!
    fs.writeFileSync(appPath, "export const x = 3;\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "w2", name: "write_file", args: { Path: appPath } } },
      env
    );
    const denyAfterReEdit = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t-x4", name: "edit_file", args: { Path: todoPath, Target: "- [ ] T2", Replacement: "- [x] T2" } }
      },
      env
    );
    assert.equal(denyAfterReEdit.decision, "deny");

    // Atomic agy-fast apply_edits WITH verify param is allowed cleanly
    const atomicAllow = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t-x5",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: repo,
            edits: [{ path: "todo.md", hunks: [{ target: "- [ ] T2", replacement: "- [x] T2" }] }],
            verify: "node --test"
          }
        }
      },
      env
    );
    assert.equal(atomicAllow.decision, "allow");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("2. test-ratchet blocks adding skip markers or deleting assertions 1-shot, allows adding new tests", () => {
  const repo = makeTempDir("baby-agy-test-ratchet-");
  const artDir = path.join(repo, ".artifacts");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_WITH_VERIFY, "utf8");
    const testPath = path.join(repo, "tests", "app.test.mjs");
    fs.writeFileSync(
      testPath,
      'test("works", () => {\n  assert.equal(1, 1);\n  assert.equal(2, 2);\n});\n',
      "utf8"
    );

    const base = {
      conversationId: "conv-ratchet",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: testPath } } },
      env
    );

    // Adding MORE assertions is silently allowed
    const addAssertAllow = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "e0",
          name: "edit_file",
          args: {
            Path: testPath,
            Target: "assert.equal(2, 2);",
            Replacement: "assert.equal(2, 2);\n  assert.equal(3, 3);"
          }
        }
      },
      env
    );
    assert.equal(addAssertAllow.decision, "allow");

    // Cheating by adding test.skip + removing assertion -> DENIED 1-shot!
    const cheatDeny = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "e1",
          name: "edit_file",
          args: {
            Path: testPath,
            Target: 'test("works", () => {\n  assert.equal(1, 1);',
            Replacement: 'test.skip("works", () => {'
          }
        }
      },
      env
    );
    assert.equal(cheatDeny.decision, "deny");
    assert.match(cheatDeny.reason, /\[baby-agy:test-ratchet\]/);
    assert.match(cheatDeny.reason, /skip/);
    assert.match(cheatDeny.reason, /assertion/);

    // Explicit second retry passes (1-shot per file per turn so intentional cleanup isn't deadlocked)
    const retryAllow = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "e2",
          name: "edit_file",
          args: {
            Path: testPath,
            Target: 'test("works", () => {\n  assert.equal(1, 1);',
            Replacement: 'test.skip("works", () => {'
          }
        }
      },
      env
    );
    assert.equal(retryAllow.decision, "allow");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("3. doom-loop circuit breaker trips on 3 consecutive identical command failures and on A->B->A file oscillation", () => {
  const repo = makeTempDir("baby-agy-doom-loop-");
  const artDir = path.join(repo, ".artifacts");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_WITH_VERIFY, "utf8");
    const appPath = path.join(repo, "src", "loop.mjs");
    fs.writeFileSync(appPath, "export const v = 1;\n", "utf8");

    const base = {
      conversationId: "conv-doom",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 3A. Two failures -> silent; third consecutive identical failure -> trips [baby-agy:doom-loop] 1-shot!
    for (let i = 1; i <= 2; i++) {
      handlePostToolUse(
        {
          ...base,
          hookEventName: "PostToolUse",
          error: "Command exited with code 1: TypeError at line 42",
          toolCall: { id: `f${i}`, name: "run_command", args: { CommandLine: "node --test" } }
        },
        env
      );
      assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: i }, env), {});
    }
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        error: "Command exited with code 1: TypeError at line 99",
        toolCall: { id: "f3", name: "run_command", args: { CommandLine: "node --test" } }
      },
      env
    );
    const cmdTrip = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 3 }, env);
    assert.match(cmdTrip.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[baby-agy:doom-loop\]/);
    // Consumed 1-shot
    assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 4 }, env), {});

    // 3B. Code oscillation A -> B -> A on src/loop.mjs -> trips [baby-agy:doom-loop] 1-shot!
    const states = ["export const v = 1;\n", "export const v = 2;\n", "export const v = 1;\n"];
    for (let i = 0; i < states.length; i++) {
      fs.writeFileSync(appPath, states[i], "utf8");
      handlePostToolUse(
        { ...base, hookEventName: "PostToolUse", toolCall: { id: `o${i}`, name: "write_file", args: { Path: appPath } } },
        env
      );
    }
    const oscTrip = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 5 }, env);
    const oscMsg = oscTrip.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(oscMsg, /\[baby-agy:doom-loop\]/);
    assert.match(oscMsg, /A->B->A/);
    assert.match(oscMsg, /src\/loop\.mjs/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("4. syntax-check catches Python syntax errors and (when ruff is installed) F821 undefined names without nagging on F401", () => {
  const dir = makeTempDir("baby-agy-py-probe-");
  try {
    const hasRuff = spawnSync("ruff", ["--version"], { encoding: "utf8" }).status === 0;
    const hasPy = spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
    if (!hasRuff && !hasPy) return;

    const brokenSyntax = path.join(dir, "bad_syntax.py");
    fs.writeFileSync(brokenSyntax, "def broken(:\n    pass\n", "utf8");
    const synRes = checkFileSyntaxFast(brokenSyntax, "src/bad_syntax.py");
    assert.ok(synRes, "broken Python syntax must be caught");

    if (hasRuff) {
      const undefFile = path.join(dir, "undef.py");
      fs.writeFileSync(undefFile, "def f():\n    return nonexistent_symbol + 1\n", "utf8");
      const undefRes = checkFileSyntaxFast(undefFile, "src/undef.py");
      assert.ok(undefRes, "ruff must catch F821 undefined name");
      assert.match(undefRes.error, /F821|nonexistent_symbol/);

      const unusedImport = path.join(dir, "unused_imp.py");
      fs.writeFileSync(unusedImport, "import os\n\ndef ok():\n    return 1\n", "utf8");
      assert.equal(checkFileSyntaxFast(unusedImport, "src/unused_imp.py"), null, "mid-edit unused import F401 must stay silent");
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
