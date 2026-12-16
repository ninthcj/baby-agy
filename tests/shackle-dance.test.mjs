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
import { buildHandoffPrompt } from "../lib/sidecar-service.mjs";
import { createCheckpoint, listCheckpoints, rewindCheckpoint } from "../lib/checkpoint.mjs";
import { createStandaloneServer } from "../sidecars/agy/server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const SAMPLE_TODO = `# Test Repo Anchor

<!-- ===================================================================== -->
<!-- IMMUTABLE ZONE -->
<!-- ===================================================================== -->

## IMMUTABLE ZONE 1. Rules

- **DENY_PATHS:** \`legacy/\`
- **VERIFY_CMD:** \`node --test\`

## IMMUTABLE ZONE 2. DOMAIN ROUTER

| Domain | Trigger | Doc Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Editing core | \`docs/domains/core.md\` | Core engine |

## IMMUTABLE ZONE 3. Ledger

- [x] **S0**: Init (\`src/init.js\`)
- [ ] **S1**: Feature work
- [ ] **S2**: Polish

<!-- ===================================================================== -->
<!-- OVERWRITE ZONE -->
<!-- ===================================================================== -->

## OVERWRITE ZONE: S1 (Feature work)

- **ACTIVE_DOMAINS:** \`core\`

- [ ] \`S1.1\` Update \`src/big.js\`, \`src/a.js\`, \`src/bad.mjs\`, \`src/data.json\`, \`tsconfig.json\`
- [ ] \`S1.2\` Verify and archive
`;

function initFakeRepo(tmp, { realGit = false } = {}) {
  const repo = path.join(tmp, "repo");
  const art = path.join(tmp, "artifacts");
  fs.mkdirSync(path.join(repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs", "domains"), { recursive: true });
  fs.mkdirSync(art, { recursive: true });
  if (realGit) {
    spawnSync("git", ["init"], { cwd: repo, encoding: "utf8" });
    spawnSync("git", ["config", "user.email", "test@example.com"], { cwd: repo, encoding: "utf8" });
    spawnSync("git", ["config", "user.name", "Test User"], { cwd: repo, encoding: "utf8" });
  } else {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  }
  fs.writeFileSync(path.join(repo, "todo.md"), SAMPLE_TODO, "utf8");
  fs.writeFileSync(path.join(repo, "docs", "domains", "core.md"), "# Core\nRules.\n", "utf8");
  const env = {
    BABY_AGY_BRIDGE_PATH: path.join(tmp, "plugin_data", "active_workspace.json"),
    BABY_AGY_BRAIN_DIR: path.join(tmp, "brain")
  };
  return { repo, art, env };
}

test("1. Retrievable shake + handoff index points to transcript_full.jsonl with exact line numbers", async () => {
  const tmp = makeTempDir("baby-agy-shake-");
  try {
    const { repo, art, env } = initFakeRepo(tmp);
    const convId = "conv-shake-1";
    const logsDir = path.join(env.BABY_AGY_BRAIN_DIR, convId, ".system_generated", "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const compactPath = path.join(logsDir, "transcript.jsonl");
    const fullPath = path.join(logsDir, "transcript_full.jsonl");

    const lines = [
      JSON.stringify({ type: "USER_INPUT", content: "Investigate parser bug", step_index: 1 }),
      JSON.stringify({
        type: "GENERIC",
        step_index: 2,
        content: "Command exited with code 1\nAssertionError: expected 42 to equal 41 in parser.test.mjs"
      }),
      JSON.stringify({
        type: "GENERIC",
        step_index: 3,
        truncated_fields: ["content"],
        content: "Short truncated preview pointer"
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 4,
        content: "Earlier thought"
      }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        step_index: 5,
        content: "Root cause confirmed: CRLF off-by-one."
      })
    ];
    fs.writeFileSync(compactPath, lines.join("\n") + "\n", "utf8");
    fs.writeFileSync(fullPath, lines.join("\n") + "\n", "utf8");

    const base = {
      conversationId: convId,
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: art,
      transcriptPath: compactPath
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Append compaction marker to transcript.jsonl
    const compactStep = JSON.stringify({
      type: "CHECKPOINT",
      step_index: 6,
      content: "Compaction summary"
    });
    fs.appendFileSync(compactPath, compactStep + "\n", "utf8");

    const pre = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    const msg = pre.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /\[baby-agy:post-compaction\]/);
    assert.match(msg, /RETRIEVABLE_HISTORY/);
    assert.ok(msg.includes("transcript_full.jsonl"), "should prefer untruncated transcript_full.jsonl");
    assert.match(msg, /L2 \[verify-fail\]/);
    assert.match(msg, /L3 \[truncated\]/);
    assert.match(msg, /L5 \[last-response\]/);
    assert.equal(msg.includes("L4 ["), false, "only the latest PLANNER_RESPONSE should be anchored");

    // Verify /api/handoff (buildHandoffPrompt) also embeds retrievable history index
    const handoff = buildHandoffPrompt({ repoRoot: repo }, env);
    assert.equal(handoff.ok, true);
    assert.match(handoff.prompt, /RETRIEVABLE_HISTORY/);
    assert.ok(handoff.prompt.includes("transcript_full.jsonl"));
    assert.match(handoff.prompt, /L2 \[verify-fail\]/);

    // Verify exact 1-based line numbers even when transcript exceeds the 256 KB tail window
    const largePath = path.join(logsDir, "large.jsonl");
    const padLine = JSON.stringify({ type: "GENERIC", content: "P".repeat(2000) });
    const prefixCount = 160; // ~320 KB > 256 KB tail window
    const tailLine = JSON.stringify({
      type: "GENERIC",
      truncated_fields: ["content"],
      content: "Big tail output"
    });
    fs.writeFileSync(
      largePath,
      Array.from({ length: prefixCount }, () => padLine).join("\n") + "\n" + tailLine + "\n",
      "utf8"
    );
    const { buildRetrievableTranscriptIndex } = await import("../lib/transcript.mjs");
    const largeIdx = buildRetrievableTranscriptIndex(largePath);
    assert.equal(largeIdx.entries[0]?.lineNo, prefixCount + 1, "must compute exact lineNo beyond 256 KB tail");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. Line-range enforceSeenLines blocks unread ranges and unlocks via read_file or agy-fast read_slices", () => {
  const tmp = makeTempDir("baby-agy-seen-lines-");
  try {
    const { repo, art, env } = initFakeRepo(tmp);
    const bigPath = path.join(repo, "src", "big.js");
    const bigLines = Array.from({ length: 150 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
    fs.writeFileSync(bigPath, bigLines.join("\n") + "\n", "utf8");

    const base = {
      conversationId: "conv-seen-lines",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: art
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Editing before any read -> unread-file
    const denyUnread = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t0",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_10 = 10;", Replacement: "export const line_10 = 100;" }
        }
      },
      env
    );
    assert.equal(denyUnread.decision, "deny");
    assert.match(denyUnread.reason, /\[baby-agy:unread-file\]/);

    // Read only lines 1-50
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "t1",
          name: "read_file",
          args: { Path: bigPath, StartLine: 1, EndLine: 50 }
        }
      },
      env
    );

    // Edit inside L1-50 inserting 20 extra lines -> shifts seen range L1-50 to L1-70 automatically
    const inserted20 = Array.from({ length: 21 }, (_, k) => `export const line_10_v${k} = ${k};`).join("\n");
    const allowInRange = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t2",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_10 = 10;", Replacement: inserted20 }
        }
      },
      env
    );
    assert.equal(allowInRange.decision, "allow");
    fs.writeFileSync(bigPath, fs.readFileSync(bigPath, "utf8").replace("export const line_10 = 10;", inserted20), "utf8");
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "t2",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_10 = 10;", Replacement: inserted20 }
        }
      },
      env
    );

    // Original L45 is now at L65 -> still allowed without re-reading thanks to exact delta shift!
    const allowShifted = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t2b",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_45 = 45;", Replacement: "export const line_45 = 450;" }
        }
      },
      env
    );
    assert.equal(allowShifted.decision, "allow");

    // Original L120 (now L140) is still unread -> DENY with unseen-lines
    const denyUnseenLine = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t3",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_120 = 120;", Replacement: "export const line_120 = 999;" }
        }
      },
      env
    );
    assert.equal(denyUnseenLine.decision, "deny");
    assert.match(denyUnseenLine.reason, /\[baby-agy:unseen-lines\]/);
    assert.match(denyUnseenLine.reason, /L140-140/);
    assert.match(denyUnseenLine.reason, /L1-70/);

    // Read L120-170 via agy-fast read_slices -> unlocks L140
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "t4",
          name: "mcp_agy-fast_fast_read_slices",
          args: { cwd: repo, lineRanges: ["src/big.js:120-170"] }
        }
      },
      env
    );

    const allowAfterSlice = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t5",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_120 = 120;", Replacement: "export const line_120 = 999;" }
        }
      },
      env
    );
    assert.equal(allowAfterSlice.decision, "allow");

    // Reading a <= 800-line file without EndLine marks [1, null] (whole file through EOF)
    const smallPath = path.join(repo, "src", "a.js");
    fs.writeFileSync(smallPath, "export const a = 1;\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "t5b", name: "read_file", args: { Path: smallPath } } },
      env
    );
    fs.writeFileSync(smallPath, Array.from({ length: 900 }, (_, i) => `const x${i} = ${i};`).join("\n") + "\n", "utf8");
    const allowWholeFileEof = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t5c", name: "edit_file", args: { Path: smallPath, Target: "const x890 = 890;", Replacement: "const x890 = 0;" } }
      },
      env
    );
    assert.equal(allowWholeFileEof.decision, "allow");

    // Post-compaction resets seen line ranges
    const transcriptPath = path.join(art, "transcript.jsonl");
    fs.writeFileSync(transcriptPath, JSON.stringify({ type: "CHECKPOINT", step_index: 9 }) + "\n", "utf8");
    const postCompact = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 2, transcriptPath },
      env
    );
    assert.match(postCompact.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    // Reconcile todo.md to clear post-compaction lock, then confirm seenFiles was wiped
    handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "t6", name: "edit_file", args: { Path: path.join(repo, "todo.md") } }
      },
      env
    );
    const denyAfterCompact = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t7",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_10 = 10;", Replacement: "export const line_10 = 11;" }
        }
      },
      env
    );
    assert.equal(denyAfterCompact.decision, "deny");
    assert.match(denyAfterCompact.reason, /\[baby-agy:unread-file\]/);

    // Regression: fresh read executed AFTER CHECKPOINT (before next PreInvocation) must NOT be wiped by POST_COMPACTION!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "CHECKPOINT", step_index: 20, created_at: "2026-12-15T12:25:00Z" }) + "\n",
      "utf8"
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ type: "GENERIC", step_index: 21, content: "Showing lines 1-50 of 150" }) + "\n",
      "utf8"
    );
    // Model reads L1-50 right after CHECKPOINT, BEFORE PreInvocation runs
    handlePostToolUse(
      {
        ...base,
        transcriptPath,
        hookEventName: "PostToolUse",
        toolCall: { id: "t8", name: "read_file", args: { Path: bigPath, StartLine: 1, EndLine: 50 } }
      },
      env
    );
    // Now PreInvocation detects CHECKPOINT #20 -> must keep the fresh post-checkpoint L1-50 read!
    const postCompact2 = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 3, transcriptPath },
      env
    );
    assert.match(postCompact2.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);
    // Reconcile todo.md to clear post-compaction lock
    handlePreToolUse(
      { ...base, hookEventName: "PreToolUse", toolCall: { id: "t9", name: "edit_file", args: { Path: path.join(repo, "todo.md") } } },
      env
    );
    // Editing inside L1-50 succeeds WITHOUT forcing a redundant re-read!
    const allowFreshPostCompactRead = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "t10",
          name: "edit_file",
          args: { Path: bigPath, Target: "export const line_10_v0 = 0;", Replacement: "export const line_10_v0 = 42;" }
        }
      },
      env
    );
    assert.equal(allowFreshPostCompactRead.decision, "allow");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. midRunNudges uses Cowan 4-distinct-file threshold, ignores single-file repeats, caps at 1, and resets on todo.md", () => {
  const tmp = makeTempDir("baby-agy-nudge-");
  try {
    const { repo, art, env } = initFakeRepo(tmp);
    const files = ["f1.js", "f2.js", "f3.js", "f4.js", "f5.js"].map((n) => {
      const p = path.join(repo, "src", n);
      fs.writeFileSync(p, `export const v = "${n}";\n`, "utf8");
      return p;
    });

    const base = {
      conversationId: "conv-nudge",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: art
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 10 repeated edits to the SAME file -> never triggers mid-run nudge (focused single-file work)
    for (let i = 0; i < 10; i++) {
      handlePostToolUse(
        { ...base, hookEventName: "PostToolUse", toolCall: { id: `same-${i}`, name: "edit_file", args: { Path: files[0] } } },
        env
      );
    }
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env),
      {}
    );

    // Editing 2 more distinct files (total 3 < Cowan 4) -> still silent
    for (const f of [files[1], files[2]]) {
      handlePostToolUse(
        { ...base, hookEventName: "PostToolUse", toolCall: { id: `d-${path.basename(f)}`, name: "edit_file", args: { Path: f } } },
        env
      );
    }
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env),
      {}
    );

    // 4th distinct business file -> fires strictly once
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "d-f4", name: "edit_file", args: { Path: files[3] } } },
      env
    );
    const firstNudge = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 3 }, env);
    assert.match(
      firstNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /\[baby-agy:mid-run-nudge\] 4 distinct business files/
    );

    // 5th distinct file without todo update -> capped, returns {}
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "d-f5", name: "edit_file", args: { Path: files[4] } } },
      env
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 4 }, env),
      {}
    );

    // Updating todo.md resets streak & latch; BABY_AGY_MID_RUN_NUDGE_FILES=0 disables completely
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "t-todo", name: "edit_file", args: { Path: path.join(repo, "todo.md") } } },
      env
    );
    for (const f of files.slice(0, 4)) {
      handlePostToolUse(
        { ...base, hookEventName: "PostToolUse", toolCall: { id: `r-${path.basename(f)}`, name: "edit_file", args: { Path: f } } },
        env
      );
    }
    assert.deepEqual(
      handlePreInvocation(
        { ...base, hookEventName: "PreInvocation", invocationNum: 5 },
        { ...env, BABY_AGY_MID_RUN_NUDGE_FILES: "0" }
      ),
      {}
    );
    const secondNudge = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 6 }, env);
    assert.match(
      secondNudge.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /\[baby-agy:mid-run-nudge\] 4 distinct business files/
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("4. bashInterceptor redirects standalone shell file reads without breaking pipelines or search", () => {
  const tmp = makeTempDir("baby-agy-bash-int-");
  try {
    const { repo, art, env } = initFakeRepo(tmp);
    const runCmd = (CommandLine, customEnv = env) =>
      handlePreToolUse(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-bash",
          workspacePaths: [repo],
          cwd: repo,
          artifactDirectoryPath: art,
          toolCall: { id: "cmd", name: "run_command", args: { CommandLine } }
        },
        customEnv
      );

    // Standalone file dumps covered 100% by read_file -> DENY
    for (const bad of [
      "cat src/a.js",
      "head -n 20 src/a.js",
      "nl -ba src/a.js",
      "sed -n '1,20p' src/a.js",
      "sed -n -e '10p' src/a.js"
    ]) {
      const res = runCmd(bad);
      assert.equal(res.decision, "deny", `expected deny for: ${bad}`);
      assert.match(res.reason, /\[baby-agy:bash-interceptor\]/);
    }

    // Legitimate pipelines, redirects, tail (EOF reads), sed filtering/substitution, /tmp, and default rg search -> ALLOW
    for (const ok of [
      "cat src/a.js | wc -l",
      "cat src/a.js > /tmp/out.txt",
      "tail -n 30 logs/app.log",
      "tail -f app.log",
      "sed -n '/ERROR/p' logs/app.log",
      "sed -n 's/foo/bar/p' src/a.js",
      "cat /tmp/debug.log",
      "rg pattern src/"
    ]) {
      const res = runCmd(ok);
      assert.equal(res.decision, "allow", `expected allow for: ${ok}`);
    }

    // Opt-out disables bashInterceptor
    assert.equal(runCmd("cat src/a.js", { ...env, BABY_AGY_BASH_INTERCEPTOR: "0" }).decision, "allow");

    // Opt-in search interception blocks standalone rg/grep/find (but keeps find -delete)
    const searchEnv = { ...env, BABY_AGY_INTERCEPT_SEARCH: "1" };
    assert.equal(runCmd("rg pattern src/", searchEnv).decision, "deny");
    assert.equal(runCmd("find src -name '*.js'", searchEnv).decision, "deny");
    assert.equal(runCmd("find src -name '*.tmp' -delete", searchEnv).decision, "allow");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("5. secrets leak guard blocks real credentials on write and 1-shot warns on sensitive file reads", () => {
  const tmp = makeTempDir("baby-agy-secrets-");
  try {
    const { repo, art, env } = initFakeRepo(tmp);
    const base = {
      conversationId: "conv-secrets",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: art
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Dynamically construct synthetic tokens so source file itself never trips push protection
    const fakeGh = ["ghp_", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("");
    const fakeAws = ["AKIA", "Z9Y8X7W6V5U4T3S2"].join("");
    const fakeAnthropic = ["sk-ant-", "api03_AbCdEfGhIjKlMnOpQrStUvWxYz123456"].join("");
    const fakePem = ["-----BEGIN ", "RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA7VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1"].join("");

    for (const secret of [fakeGh, fakeAws, fakeAnthropic, fakePem]) {
      const res = handlePreToolUse(
        {
          ...base,
          hookEventName: "PreToolUse",
          toolCall: {
            id: "w-sec",
            name: "write_file",
            args: { Path: path.join(repo, "src", "a.js"), Content: `const TOKEN = \`${secret}\`;\n` }
          }
        },
        env
      );
      assert.equal(res.decision, "deny");
      assert.match(res.reason, /\[baby-agy:secret-guard\]/);
      assert.equal(res.reason.includes(secret), false, "must never echo raw secret back");
    }

    // Header-only PEM doc example without Base64 body -> ALLOW (zero doc false positives)
    const pemHeaderOnly = ["-----BEGIN ", "OPENSSH PRIVATE KEY-----"].join("");
    const allowPemDoc = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "w-doc-pem",
          name: "write_file",
          args: { Path: path.join(repo, "docs", "ssh.md"), Content: `Example header:\n${pemHeaderOnly}\n...key body...\n` }
        }
      },
      env
    );
    assert.equal(allowPemDoc.decision, "allow");

    // Also blocks via agy-fast apply_edits
    const fastDeny = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "af-sec",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: repo,
            edits: [{ path: "src/a.js", create: `export const k = "${fakeGh}";\n` }]
          }
        }
      },
      env
    );
    assert.equal(fastDeny.decision, "deny");
    assert.match(fastDeny.reason, /\[baby-agy:secret-guard\]/);

    // Allows dummy / example placeholder tokens
    const dummyToken = ["ghp_", "example_dummy_placeholder_000000000000"].join("");
    const allowDummy = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: {
          id: "w-dummy",
          name: "write_file",
          args: { Path: path.join(repo, "src", "a.js"), Content: `const TOKEN = "${dummyToken}";\n` }
        }
      },
      env
    );
    assert.equal(allowDummy.decision, "allow");

    // 1-shot warning on reading .env; retry allowed; .env.example allowed immediately
    const envPath = path.join(repo, ".env");
    const envExamplePath = path.join(repo, ".env.example");
    fs.writeFileSync(envPath, "API_KEY=secret\n", "utf8");
    fs.writeFileSync(envExamplePath, "API_KEY=your_key_here\n", "utf8");

    const allowExample = handlePreToolUse(
      { ...base, hookEventName: "PreToolUse", toolCall: { id: "r0", name: "read_file", args: { Path: envExamplePath } } },
      env
    );
    assert.equal(allowExample.decision, "allow");

    const warnEnv = handlePreToolUse(
      { ...base, hookEventName: "PreToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: envPath } } },
      env
    );
    assert.equal(warnEnv.decision, "deny");
    assert.match(warnEnv.reason, /\[baby-agy:secret-file\]/);

    const retryEnv = handlePreToolUse(
      { ...base, hookEventName: "PreToolUse", toolCall: { id: "r2", name: "read_file", args: { Path: envPath } } },
      env
    );
    assert.equal(retryEnv.decision, "allow");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("6. Zero-pollution Git checkpoint, rewind, stage-cutover auto-checkpoint, and Sidecar HTTP API", async () => {
  const tmp = makeTempDir("baby-agy-ckpt-");
  let server = null;
  try {
    const { repo, art, env } = initFakeRepo(tmp, { realGit: true });
    fs.writeFileSync(path.join(repo, ".gitignore"), "ignored_dir/\n", "utf8");
    fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 1;\n", "utf8");
    spawnSync("git", ["add", "."], { cwd: repo, encoding: "utf8" });
    spawnSync("git", ["commit", "-m", "initial"], { cwd: repo, encoding: "utf8" });

    // Create untracked file + ignored file
    const draftPath = path.join(repo, "src", "draft.js");
    const ignoredDir = path.join(repo, "ignored_dir");
    fs.mkdirSync(ignoredDir, { recursive: true });
    const ignoredFile = path.join(ignoredDir, "keep.txt");
    fs.writeFileSync(draftPath, "export const draft = 'v1';\n", "utf8");
    fs.writeFileSync(ignoredFile, "must survive rewind\n", "utf8");

    const statusBefore = spawnSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).stdout;
    const stashBefore = spawnSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" }).stdout;

    // 1. Create checkpoint -> zero git status / stash pollution
    const cp = createCheckpoint({ repoRoot: repo, label: "Before refactor" }, env);
    assert.equal(cp.ok, true);
    assert.match(cp.checkpoint.treeSha, /^[0-9a-f]{40}$/i);

    assert.equal(
      spawnSync("git", ["status", "--short"], { cwd: repo, encoding: "utf8" }).stdout,
      statusBefore,
      "createCheckpoint must not mutate real git index or status"
    );
    assert.equal(
      spawnSync("git", ["stash", "list"], { cwd: repo, encoding: "utf8" }).stdout,
      stashBefore,
      "createCheckpoint must not pollute git stash list"
    );

    // 2. Wreck working tree: mutate tracked, delete untracked, add garbage file
    fs.writeFileSync(path.join(repo, "src", "app.js"), "export const v = 999;\n", "utf8");
    fs.rmSync(draftPath);
    const garbagePath = path.join(repo, "src", "garbage.js");
    fs.writeFileSync(garbagePath, "should be removed by rewind\n", "utf8");

    // 3. Rewind -> restores exact state, removes garbage, keeps ignored_dir, auto-creates backup
    const rew = rewindCheckpoint({ repoRoot: repo, id: cp.checkpoint.id }, env);
    assert.equal(rew.ok, true);
    assert.equal(fs.readFileSync(path.join(repo, "src", "app.js"), "utf8").replace(/\r\n/g, "\n"), "export const v = 1;\n");
    assert.equal(fs.readFileSync(draftPath, "utf8").replace(/\r\n/g, "\n"), "export const draft = 'v1';\n");
    assert.equal(fs.existsSync(garbagePath), false, "post-checkpoint untracked garbage should be removed");
    assert.equal(fs.readFileSync(ignoredFile, "utf8").replace(/\r\n/g, "\n"), "must survive rewind\n", ".gitignored files must survive");
    assert.ok(
      rew.checkpoints.some((c) => c.label.startsWith("Auto-backup before rewind")),
      "rewind must auto-capture a safety backup checkpoint"
    );

    // 4. Auto-checkpoint on stage cutover in todo.md
    const base = {
      conversationId: "conv-stage-cp",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: art
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    const nextTodo = SAMPLE_TODO.replace("- [ ] **S1**: Feature work", "- [x] **S1**: Feature work").replace(
      "## OVERWRITE ZONE: S1 (Feature work)",
      "## OVERWRITE ZONE: S2 (Polish)"
    );
    fs.writeFileSync(path.join(repo, "todo.md"), nextTodo, "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "t-stage", name: "write_file", args: { Path: path.join(repo, "todo.md") } } },
      env
    );
    const afterStage = listCheckpoints({ repoRoot: repo }, env);
    assert.ok(
      afterStage.checkpoints.some((c) => c.label.includes("Auto: stage ->")),
      "stage cutover should auto-create a checkpoint"
    );

    // 5. Sidecar HTTP API E2E: /api/checkpoints, /api/checkpoint, /api/rewind
    server = createStandaloneServer({ env });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address();
    const baseUrl = `http://127.0.0.1:${port}`;

    const listRes = await fetch(`${baseUrl}/api/checkpoints?repo=${encodeURIComponent(repo)}`);
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.ok(listJson.checkpoints.length >= 3);

    const createRes = await fetch(`${baseUrl}/api/checkpoint`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoRoot: repo, label: "API Snapshot" })
    });
    assert.equal(createRes.status, 200);
    const createJson = await createRes.json();
    assert.equal(createJson.ok, true);
    assert.equal(createJson.checkpoint.label, "API Snapshot");

    const rewindRes = await fetch(`${baseUrl}/api/rewind`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoRoot: repo, id: createJson.checkpoint.id })
    });
    assert.equal(rewindRes.status, 200);
    const rewindJson = await rewindRes.json();
    assert.equal(rewindJson.ok, true);
  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("7. syntaxOnEdit catches broken JS/JSON on next PreInvocation (1-shot) and skips JSONC", () => {
  const tmp = makeTempDir("baby-agy-syntax-");
  try {
    const { repo, art, env: baseEnv } = initFakeRepo(tmp);
    const env = { ...baseEnv, BABY_AGY_MID_RUN_NUDGE_FILES: "0" };
    const base = {
      conversationId: "conv-syntax",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: art
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 1. Broken .mjs -> 1-shot syntax-error alert
    const badMjs = path.join(repo, "src", "bad.mjs");
    fs.writeFileSync(badMjs, "export function broken( { return 1; }\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "s1", name: "write_file", args: { Path: badMjs } } },
      env
    );

    const alert1 = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    assert.match(alert1.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[baby-agy:syntax-error\] src\/bad\.mjs:/);

    // Strictly 1-shot -> next PreInvocation is silent
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env),
      {}
    );

    // 2. Fixed .mjs -> silent
    fs.writeFileSync(badMjs, "export function fixed() { return 1; }\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "s2", name: "write_file", args: { Path: badMjs } } },
      env
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 3 }, env),
      {}
    );

    // 3. Broken strict .json -> caught
    const badJson = path.join(repo, "src", "data.json");
    fs.writeFileSync(badJson, "{ invalid json }\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "s3", name: "write_file", args: { Path: badJson } } },
      env
    );
    const alertJson = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 4 }, env);
    assert.match(
      alertJson.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /\[baby-agy:syntax-error\] src\/data\.json:/
    );

    // 4. JSONC tsconfig.json with comments -> skipped cleanly
    const tsconfig = path.join(repo, "tsconfig.json");
    fs.writeFileSync(tsconfig, "{\n  // JSONC comment\n  \"compilerOptions\": { \"strict\": true }\n}\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "s4", name: "write_file", args: { Path: tsconfig } } },
      env
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 5 }, env),
      {}
    );

    // 5. Multi-file apply_edits with 2 syntax errors -> reports BOTH without overwriting
    const badA = path.join(repo, "src", "a.mjs");
    const badB = path.join(repo, "src", "b.mjs");
    fs.writeFileSync(badA, "export const a = (;\n", "utf8");
    fs.writeFileSync(badB, "export const b = [;\n", "utf8");
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: {
          id: "s5",
          name: "mcp_agy-fast_fast_apply_edits",
          args: {
            cwd: repo,
            edits: [
              { path: "src/a.mjs", create: "export const a = (;\n" },
              { path: "src/b.mjs", create: "export const b = [;\n" }
            ]
          }
        }
      },
      env
    );
    const multiAlert = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 6 }, env);
    const multiMsg = multiAlert.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(multiMsg, /src\/a\.mjs:/);
    assert.match(multiMsg, /src\/b\.mjs:/);

    // 6. Legacy React JSX in .js -> skipped cleanly (zero false positives)
    const jsxJs = path.join(repo, "src", "App.js");
    fs.writeFileSync(jsxJs, "export function App() {\n  return <div className=\"ok\">Hi</div>;\n}\n", "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "s6", name: "write_file", args: { Path: jsxJs } } },
      env
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 7 }, env),
      {}
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
