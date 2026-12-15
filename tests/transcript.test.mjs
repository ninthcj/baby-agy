import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { handlePreInvocation, handleSessionStart } from "../lib/handlers.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const MINIMAL_TODO = `# Anchor
<!-- IMMUTABLE ZONE -->
## 铁律
1. 只读所需
<!-- OVERWRITE ZONE -->
## 当前活跃阶段
- [ ] T1
`;

test("POST_COMPACTION detects compaction once, ignores idle turns, and avoids self-triggering", () => {
  const repo = makeTempDir("baby-agy-compact-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
  const transcriptPath = path.join(repo, "transcript.jsonl");
  fs.writeFileSync(
    transcriptPath,
    JSON.stringify({ step_index: 0, type: "USER_INPUT", content: "hello" }) + "\n",
    "utf8"
  );

  const base = {
    conversationId: "conv-compact",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    // SessionStart seeds offset at current EOF
    const startRes = handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    assert.ok(startRes.injectSteps?.[0]?.systemMessage?.systemMessage.includes("# Anchor"));

    // Idle PreInvocation -> strictly {} (zero cache bust)
    const idle1 = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 5
    }, env);
    assert.deepEqual(idle1, {});

    // Normal model step appended -> still {}
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 5, type: "PLANNER_RESPONSE", content: "thinking" }) + "\n"
    );
    const idle2 = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 1,
      initialNumSteps: 6
    }, env);
    assert.deepEqual(idle2, {});

    // Compaction event appended -> triggers ONCE with full todo.md
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 7,
        type: "CONTEXT_SUMMARY",
        created_at: "2026-12-14T00:00:00Z",
        content: "Summary of prior conversation"
      }) + "\n"
    );
    const compacted = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 8
    }, env);
    const msg = compacted.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /post-compaction/);
    assert.match(msg, /Never trust summary details/);
    assert.match(msg, /# Anchor/);

    // Simulate AGY writing our own injected message into transcript -> MUST NOT self-trigger!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 8,
        type: "SYSTEM_MESSAGE",
        content: msg
      }) + "\n"
    );
    const afterSelf = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 1,
      initialNumSteps: 9
    }, env);
    assert.deepEqual(afterSelf, {});

    // Subsequent idle invocation -> strictly {} (deduped)
    const afterDedup = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 2,
      initialNumSteps: 9
    }, env);
    assert.deepEqual(afterDedup, {});

    // initialNumSteps rollback -> triggers re-anchor once again
    const resetRes = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 2
    }, env);
    assert.match(resetRes.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    // Real AGY compaction in USER_INPUT (<CONTEXT_SUMMARY> outside <USER_REQUEST>, normal source) -> DETECTED!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 10,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-14T00:05:00Z",
        content: "<CONTEXT_SUMMARY>\nCondensed prior context\n</CONTEXT_SUMMARY>\n<USER_REQUEST>\n继续\n</USER_REQUEST>"
      }) + "\n"
    );
    const userInputCompacted = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 11
    }, env);
    assert.match(
      userInputCompacted.injectSteps?.[0]?.systemMessage?.systemMessage || "",
      /post-compaction/
    );

    // Human merely discussing "<CONTEXT_SUMMARY>" inside <USER_REQUEST> -> MUST NOT false-trigger!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 12,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        created_at: "2026-12-14T00:06:00Z",
        content: "<USER_REQUEST>\n请把 <CONTEXT_SUMMARY> 加入探测逻辑\n</USER_REQUEST>"
      }) + "\n"
    );
    const humanMention = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 0,
      initialNumSteps: 13
    }, env);
    assert.deepEqual(humanMention, {});
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("O(1) incremental tail read performance benchmark on ~5 MB transcript (< 15ms)", () => {
  const repo = makeTempDir("baby-agy-bench-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
  const transcriptPath = path.join(repo, "big_transcript.jsonl");

  // Build ~5 MB JSONL transcript
  const oneLine =
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      content: "a".repeat(1000)
    }) + "\n";
  const fd = fs.openSync(transcriptPath, "w");
  try {
    const chunk = oneLine.repeat(100);
    for (let i = 0; i < 50; i++) {
      fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }

  const size = fs.statSync(transcriptPath).size;
  assert.ok(size > 5 * 1024 * 1024, `Expected >5MB transcript, got ${size}`);

  const base = {
    conversationId: "conv-bench",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };

  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    // Initialize offset via SessionStart
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Append 1 new normal line and measure incremental PreInvocation
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 5001, type: "GENERIC", content: "ok" }) + "\n"
    );

    const t0 = performance.now();
    const res = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 1,
      initialNumSteps: 5002
    }, env);
    const elapsedMs = performance.now() - t0;

    assert.deepEqual(res, {});
    assert.ok(elapsedMs < 15, `Incremental tail read took ${elapsedMs.toFixed(2)}ms (limit 15ms)`);

    // Measure idle call (no new bytes)
    const t1 = performance.now();
    const idle = handlePreInvocation({
      ...base,
      hookEventName: "PreInvocation",
      invocationNum: 2,
      initialNumSteps: 5002
    }, env);
    const idleMs = performance.now() - t1;

    assert.deepEqual(idle, {});
    assert.ok(idleMs < 5, `Idle PreInvocation took ${idleMs.toFixed(2)}ms (limit 5ms)`);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("POST_COMPACTION deduplicates paired steps-reset + CONTEXT_SUMMARY from a single /compact", () => {
  const repo = makeTempDir("baby-agy-dedup-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
  const transcriptPath = path.join(repo, "tr.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf8");

  const base = {
    conversationId: "conv-dedup",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    // Normal step at 100
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 100 }, env),
      {}
    );
    // /compact triggers steps-reset (100 -> 10)
    const first = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 10 },
      env
    );
    assert.match(first.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    // 2 steps later (12), AGY flushes <CONTEXT_SUMMARY> for the SAME /compact -> suppressed (no double inject!)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 11,
        source: "USER_EXPLICIT",
        type: "USER_INPUT",
        content: "<CONTEXT_SUMMARY>\nsummary\n</CONTEXT_SUMMARY>\n<USER_REQUEST>\ncontinue\n</USER_REQUEST>"
      }) + "\n"
    );
    const second = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 12 },
      env
    );
    assert.deepEqual(second, {});
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Pre-compaction 95% alert fires once at >=95% of 512K (input_tokens + cache_read_tokens) and resets after compaction", () => {
  const repo = makeTempDir("baby-agy-95pct-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
  const transcriptPath = path.join(repo, "tr.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf8");

  const base = {
    conversationId: "conv-95",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 80% (~410K total = input + cache_read) -> silent {}
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 405000 }) + "\n"
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 11 }, env),
      {}
    );

    // 95%+ (487K total = 2,500 uncached + 484,500 cache_read) -> triggers pre-compact-95 ONCE!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 12, type: "PLANNER_RESPONSE", input_tokens: 2500, cache_read_tokens: 484500 }) + "\n"
    );
    const alert = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 2, initialNumSteps: 13 },
      env
    );
    const alertMsg = alert.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(alertMsg, /pre-compact-95/);
    assert.match(alertMsg, /95%/);
    assert.match(alertMsg, /wip_checkpoint\.md/);
    assert.match(alertMsg, /CURRENT step's live mental checkpoint/);
    assert.match(alertMsg, /run \/compact/);

    // Next step still at 97% (496K) -> deduped, strictly {} (no spam!)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 14, type: "PLANNER_RESPONSE", input_tokens: 4000, cache_read_tokens: 492000 }) + "\n"
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 3, initialNumSteps: 15 }, env),
      {}
    );

    // Context drops from 496K to 60K after compaction -> fires post-compaction AND resets 95% latch
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 16, type: "PLANNER_RESPONSE", input_tokens: 60000, cache_read_tokens: 0 }) + "\n"
    );
    const afterDrop = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 0, initialNumSteps: 17 },
      env
    );
    assert.match(afterDrop.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 18, type: "PLANNER_RESPONSE", input_tokens: 490000, cache_read_tokens: 0 }) + "\n"
    );
    const secondCycle = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 19 },
      env
    );
    assert.match(secondCycle.injectSteps?.[0]?.systemMessage?.systemMessage || "", /pre-compact-95/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Ephemeral 95% WIP checkpoint: 1-shot flush guard, Sidecar/Handoff/POST_COMPACTION injection, and auto-delete on [x]", async () => {
  const { handlePostToolUse, handlePreToolUse } = await import("../lib/handlers.mjs");
  const { buildHandoffPrompt, getSidecarState } = await import("../lib/sidecar-service.mjs");
  const { resolveWipCheckpointPath } = await import("../lib/wip-checkpoint.mjs");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "baby-agy-wip-slot-"));
  const repo = path.join(tmp, "repo");
  const artDir = path.join(tmp, "art");
  const bridgePath = path.join(tmp, "bridge.json");
  const env = { BABY_AGY_BRIDGE_PATH: bridgePath };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
    const codePath = path.join(repo, "src", "app.js");
    fs.writeFileSync(codePath, "export const x = 1;\n", "utf8");
    const transcriptPath = path.join(artDir, "transcript.jsonl");
    fs.writeFileSync(transcriptPath, JSON.stringify({ step_index: 1, type: "USER_INPUT" }) + "\n", "utf8");

    const base = {
      conversationId: "conv-wip-slot",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir,
      transcriptPath
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);
    // Mark src/app.js as read so enforceSeenLines does not interfere
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: codePath } } },
      env
    );

    // Trigger 95% pre-compact alert
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", input_tokens: 490000, cache_read_tokens: 0 }) + "\n"
    );
    const alert = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    const wipPath = resolveWipCheckpointPath(base, env);
    assert.ok((alert.injectSteps?.[0]?.systemMessage?.systemMessage || "").includes(wipPath));

    // 1. Model ignores 95% alert and tries to edit business code -> 1-shot pre-compact-flush DENY
    const blockedOnce = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "e1", name: "edit_file", args: { Path: codePath, Target: "x = 1", Replacement: "x = 2" } }
      },
      env
    );
    assert.equal(blockedOnce.decision, "deny");
    assert.match(blockedOnce.reason, /\[baby-agy:pre-compact-flush\]/);

    // 2. Model writes ONLY current-step mental checkpoint to wip_checkpoint.md -> ALLOW & Sidecar/Handoff see it
    const wipNote = "- Verified: parser handles LF.\n- Blocker: CRLF offset off by 1.\n- Next: adjust slice in src/app.js.";
    const allowWip = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "w-wip", name: "write_file", args: { Path: wipPath, Content: wipNote } }
      },
      env
    );
    assert.equal(allowWip.decision, "allow");
    fs.mkdirSync(path.dirname(wipPath), { recursive: true });
    fs.writeFileSync(wipPath, wipNote, "utf8");
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "w-wip", name: "write_file", args: { Path: wipPath, Content: wipNote } }
      },
      env
    );

    // Business edit now allowed cleanly
    const allowCode = handlePreToolUse(
      {
        ...base,
        hookEventName: "PreToolUse",
        toolCall: { id: "e2", name: "edit_file", args: { Path: codePath, Target: "x = 1", Replacement: "x = 2" } }
      },
      env
    );
    assert.equal(allowCode.decision, "allow");

    // Sidecar & Handoff both surface WIP checkpoint without touching todo.md
    const sidecarState = getSidecarState({ repo }, env);
    assert.equal(sidecarState.wipCheckpoint?.text, wipNote);
    const handoff = buildHandoffPrompt({ repoRoot: repo }, env);
    assert.match(handoff.prompt, /WIP_CHECKPOINT/);
    assert.ok(handoff.prompt.includes("CRLF offset off by 1"));

    // 3. Compaction occurs -> POST_COMPACTION auto-injects WIP_CHECKPOINT
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 3, type: "CHECKPOINT", content: "Compacted" }) + "\n"
    );
    const reanchor = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    const reanchorMsg = reanchor.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(reanchorMsg, /\[baby-agy:post-compaction\]/);
    assert.match(reanchorMsg, /WIP_CHECKPOINT/);
    assert.ok(reanchorMsg.includes("CRLF offset off by 1"));

    // 4. Tick current step [ ] -> [x] in todo.md -> ephemeral wip_checkpoint.md auto-deleted!
    const doneTodo = MINIMAL_TODO.replace("- [ ] T1", "- [x] T1");
    fs.writeFileSync(path.join(repo, "todo.md"), doneTodo, "utf8");
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "t-done", name: "write_file", args: { Path: path.join(repo, "todo.md") } }
      },
      env
    );
    assert.equal(fs.existsSync(wipPath), false, "wip_checkpoint.md must auto-delete when [x] is ticked");
    assert.equal(getSidecarState({ repo }, env).wipCheckpoint, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Ghost stop auto-recovery: kicks thought-only whitespace reply once, never kicks canceled or normal replies", async () => {
  const { handleStop } = await import("../lib/handlers.mjs");
  const tmp = makeTempDir("baby-agy-ghost-stop-");
  const repo = path.join(tmp, "repo");
  const artDir = path.join(tmp, "art");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
    const transcriptPath = path.join(artDir, "transcript.jsonl");
    const base = {
      conversationId: "conv-ghost-stop",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir,
      transcriptPath,
      terminationReason: "NO_TOOL_CALL"
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 1. Thought-only ghost stop (status DONE, output_tokens > 0, content "\n") -> auto-continue ONCE
    fs.writeFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 1, type: "USER_INPUT", content: "Explain step 2 plan" }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          output_tokens: 3764,
          content: "\n"
        })
      ].join("\n") + "\n",
      "utf8"
    );
    const kicked = handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env);
    assert.equal(kicked.decision, "continue");
    assert.match(kicked.reason, /\[baby-agy:empty-reply\]/);

    // 2. continuationActive: true -> MUST allow (hard anti-loop)
    assert.equal(
      handleStop({ ...base, hookEventName: "Stop", continuationActive: true }, env).decision,
      "allow"
    );

    // Reset turn via new invocationNum === 0
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);

    // 3. User-canceled empty step (status: "CANCELED") -> MUST allow (never override user cancel)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "CANCELED", output_tokens: 1200, content: "" }) + "\n"
    );
    assert.equal(
      handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env).decision,
      "allow"
    );

    // 4. Normal non-empty reply -> MUST allow (0 interference)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", output_tokens: 800, content: "Here is the plan." }) + "\n"
    );
    assert.equal(
      handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env).decision,
      "allow"
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Two-tier compaction policy: 85%-95% stays silent mid-work but triggers Stop todo+compact once; >=95% hard-flushes immediately", async () => {
  const { handleStop } = await import("../lib/handlers.mjs");
  const tmp = makeTempDir("baby-agy-soft-85-");
  const repo = path.join(tmp, "repo");
  const artDir = path.join(tmp, "art");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
    const transcriptPath = path.join(artDir, "transcript.jsonl");
    fs.writeFileSync(transcriptPath, JSON.stringify({ step_index: 1, type: "USER_INPUT" }) + "\n", "utf8");

    const base = {
      conversationId: "conv-soft-85",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir,
      transcriptPath,
      terminationReason: "NO_TOOL_CALL"
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // 1. At 88% (450K / 512K): mid-work PreInvocation stays 100% silent {} (never interrupts active work!)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 5000, cache_read_tokens: 445000, content: "Design settled." }) + "\n"
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env),
      {}
    );

    // 2. When conversation naturally stops at 88% without updating todo.md -> Stop blocks ONCE requiring todo update + /compact
    const softStop = handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env);
    assert.equal(softStop.decision, "continue");
    assert.match(softStop.reason, /\[baby-agy:soft-compact-85\]/);
    assert.match(softStop.reason, /88%/);
    assert.match(softStop.reason, /run \/compact/);

    // 3. Second turn still at 90% (460K) -> deduped (softCompactWarned latched once per compaction cycle)
    handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 3, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 5000, cache_read_tokens: 455000, content: "Follow-up." }) + "\n"
    );
    assert.equal(
      handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env).decision,
      "allow"
    );

    // 4. Hits 95% (490K) -> PreInvocation immediately fires hard [baby-agy:pre-compact-95] requiring todo + WIP + /compact
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 490000, cache_read_tokens: 0, content: "Still going." }) + "\n"
    );
    const hardAlert = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    const hardMsg = hardAlert.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(hardMsg, /\[baby-agy:pre-compact-95\]/);
    assert.match(hardMsg, /HARD LIMIT/);
    assert.match(hardMsg, /run \/compact/);

    // 5. After compaction drops context -> latches reset cleanly for next cycle
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 5, type: "CHECKPOINT", content: "Compacted" }) + "\n"
    );
    const reanchor = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
    assert.match(reanchor.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 6, type: "PLANNER_RESPONSE", status: "DONE", input_tokens: 450000, cache_read_tokens: 0, content: "Next cycle." }) + "\n"
    );
    const nextCycleStop = handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env);
    assert.equal(nextCycleStop.decision, "continue");
    assert.match(nextCycleStop.reason, /\[baby-agy:soft-compact-85\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("POST_COMPACTION catches real CHECKPOINT even when its summary quotes [baby-agy: sentinel, and detects context cliff fallback", () => {
  const repo = makeTempDir("baby-agy-ckpt-sentinel-");
  fs.mkdirSync(path.join(repo, ".git"));
  fs.writeFileSync(path.join(repo, "todo.md"), MINIMAL_TODO, "utf8");
  const transcriptPath = path.join(repo, "tr.jsonl");
  fs.writeFileSync(transcriptPath, "", "utf8");

  const base = {
    conversationId: "conv-ckpt",
    workspacePaths: [repo],
    cwd: repo,
    transcriptPath,
    artifactDirectoryPath: path.join(repo, ".artifacts")
  };
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Real AGY CHECKPOINT whose summary quotes [baby-agy:session-anchor] -> MUST NOT be skipped!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({
        step_index: 2328,
        source: "SYSTEM",
        type: "CHECKPOINT",
        created_at: "2026-12-14T12:34:49Z",
        input_tokens: 2370,
        cache_read_tokens: 511130,
        content: "# Resuming from a compaction\nEarlier hook [baby-agy:session-anchor] injected todo.md"
      }) + "\n"
    );
    const ckptRes = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 2329 },
      env
    );
    const ckptMsg = ckptRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(ckptMsg, /post-compaction/);
    assert.match(ckptMsg, /reconcile and update todo\.md/);

    // Next normal step drops from 513K -> 34K right after CHECKPOINT (within 4 steps) -> deduped, no double fire!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2329, type: "PLANNER_RESPONSE", input_tokens: 14737, cache_read_tokens: 19833 }) + "\n"
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2, initialNumSteps: 2331 }, env),
      {}
    );

    // Later: context climbs to 450K and drops to 40K WITHOUT an explicit CHECKPOINT type -> ctx-drop fallback catches it!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2500, type: "PLANNER_RESPONSE", input_tokens: 5000, cache_read_tokens: 445000 }) + "\n"
    );
    assert.deepEqual(
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 2501 }, env),
      {}
    );
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2510, type: "PLANNER_RESPONSE", input_tokens: 40000, cache_read_tokens: 0 }) + "\n"
    );
    const cliffRes = handlePreInvocation(
      { ...base, hookEventName: "PreInvocation", invocationNum: 1, initialNumSteps: 2511 },
      env
    );
    assert.match(cliffRes.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
