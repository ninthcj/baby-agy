import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart
} from "../lib/handlers.mjs";
import { renderStatusLine } from "../cli/statusline.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TODO_BASIC = `# Timing Demo
<!-- IMMUTABLE ZONE -->
- **VERIFY_CMD:** \`node --test\`
## Ledger
- [ ] **S1**: Timing calibration
<!-- OVERWRITE ZONE -->
## S1 (Timing)
- [ ] T1 first task
- [ ] T2 second task
`;

test("1. Adaptive timing: physical 1-step ceiling lookahead fires at 85% under +85K burst (435K+85K>=512K), stays quiet under +5K steps", () => {
  const repo = makeTempDir("baby-agy-lookahead-");
  const artDir = path.join(repo, ".artifacts");
  const transcriptPath = path.join(artDir, "tr.jsonl");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_BASIC, "utf8");
    fs.writeFileSync(transcriptPath, "", "utf8");

    const base = {
      conversationId: "conv-lookahead",
      workspacePaths: [repo],
      cwd: repo,
      transcriptPath,
      artifactDirectoryPath: artDir
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Quiet +5K step at 85% (430K -> 435K, projected 440K < 512K) -> stays completely silent!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 430000, cache_read_tokens: 0 }) + "\n"
    );
    assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env), {});
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", input_tokens: 435000, cache_read_tokens: 0 }) + "\n"
    );
    assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env), {});

    // Separate session with heavy +85K burst (350K -> 435K, 85%; 435K + 85K = 520K >= 512K ceiling) -> fires pre-compact!
    const trBurst = path.join(artDir, "tr-burst.jsonl");
    fs.writeFileSync(trBurst, "", "utf8");
    const burstBase = { ...base, conversationId: "conv-lookahead-burst", transcriptPath: trBurst };
    handleSessionStart({ ...burstBase, hookEventName: "SessionStart" }, env);

    fs.appendFileSync(
      trBurst,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", input_tokens: 350000, cache_read_tokens: 0 }) + "\n"
    );
    assert.deepEqual(handlePreInvocation({ ...burstBase, hookEventName: "PreInvocation", invocationNum: 1 }, env), {});

    fs.appendFileSync(
      trBurst,
      JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", input_tokens: 435000, cache_read_tokens: 0 }) + "\n"
    );
    const alert = handlePreInvocation({ ...burstBase, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    const msg = alert.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(msg, /\[baby-agy:pre-compact\]/);
    assert.match(msg, /85%/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("2. Empirical ceiling self-calibration adapts from 512K default to a 200K model after observing auto-compaction", () => {
  const repo = makeTempDir("baby-agy-ceiling-");
  const artDir = path.join(repo, ".artifacts");
  const transcriptPath = path.join(artDir, "tr.jsonl");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_BASIC, "utf8");
    fs.writeFileSync(transcriptPath, "", "utf8");

    const base = {
      conversationId: "conv-200k",
      workspacePaths: [repo],
      cwd: repo,
      transcriptPath,
      artifactDirectoryPath: artDir
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Real auto-compaction on a 200K model occurs at 198K (no /compact USER_INPUT)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 10, type: "CHECKPOINT", input_tokens: 8000, cache_read_tokens: 190000, content: "Compacted" }) + "\n"
    );
    const reanchor = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    assert.match(reanchor.injectSteps?.[0]?.systemMessage?.systemMessage || "", /post-compaction/);

    // Next cycle climbs to 180K (~91% of learned 198K ceiling, only 35% of 512K!) -> triggers pre-compact!
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 20, type: "PLANNER_RESPONSE", input_tokens: 180000, cache_read_tokens: 0 }) + "\n"
    );
    const alert200k = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    assert.match(alert200k.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[baby-agy:pre-compact\]/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("3. Manual & off modes stay silent to model at 92% while surfacing >=65% golden /compact cue ONLY on human CLI card & statusline", () => {
  const repo = makeTempDir("baby-agy-manual-mode-");
  const artDir = path.join(repo, "antigravity-cli", "brain", "conv-manual");
  const transcriptPath = path.join(artDir, "tr.jsonl");
  const env = {
    BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json"),
    BABY_AGY_PRE_COMPACT_MODE: "manual",
    NO_COLOR: "1"
  };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    const todoPath = path.join(repo, "todo.md");
    fs.writeFileSync(todoPath, TODO_BASIC, "utf8");
    fs.writeFileSync(transcriptPath, "", "utf8");

    const base = {
      conversationId: "conv-manual",
      workspacePaths: [repo],
      cwd: repo,
      transcriptPath,
      artifactDirectoryPath: artDir
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // At 92% (472K) in manual mode -> strictly {} to model (zero interruption, zero pre-compact-flush lock!)
    fs.appendFileSync(
      transcriptPath,
      JSON.stringify({ step_index: 10, type: "PLANNER_RESPONSE", input_tokens: 472000, cache_read_tokens: 0 }) + "\n"
    );
    assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env), {});

    // Tick T1 [x] -> model gets clean transition WITHOUT /compact spam; human CLI card & statusline show ctx 92% · /compact OK!
    fs.writeFileSync(todoPath, TODO_BASIC.replace("- [ ] T1", "- [x] T1"), "utf8");
    handlePostToolUse(
      { ...base, hookEventName: "PostToolUse", toolCall: { id: "t1", name: "write_file", args: { Path: todoPath } } },
      env
    );
    const trans = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    const modelMsg = trans.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    const humanCard = trans.injectSteps?.[0]?.systemMessage?.metadata?.user_markdown || "";
    assert.match(modelMsg, /milestone-transition/);
    assert.ok(!modelMsg.includes("/compact"), "model prompt stays free of /compact noise");
    assert.match(humanCard, /ctx 92% · \/compact OK/);

    const hud = renderStatusLine({ cwd: repo }, env);
    assert.match(hud, /ctx 92% · \/compact OK/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("4. mid-run-nudge ignores single atomic 4-file batch, fires after >=2 edit ops, and doom-loop persists across user turns", () => {
  const repo = makeTempDir("baby-agy-nudge-epoch-");
  const artDir = path.join(repo, ".artifacts");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(artDir, "bridge.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_BASIC, "utf8");

    const base = {
      conversationId: "conv-nudge-epoch",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir
    };
    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Single atomic apply_edits touching 4 files = 1 edit op -> MUST NOT nag immediately!
    const edits = ["src/a.mjs", "src/b.mjs", "src/c.mjs", "src/d.mjs"].map((p) => {
      fs.writeFileSync(path.join(repo, p), "export const x = 1;\n", "utf8");
      return { path: p, create: "export const x = 1;\n" };
    });
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "b1", name: "mcp_agy-fast_fast_apply_edits", args: { cwd: repo, edits } }
      },
      env
    );
    assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env), {});

    // Second independent edit op -> now >=4 files AND >=2 ops -> fires mid-run-nudge ONCE!
    handlePostToolUse(
      {
        ...base,
        hookEventName: "PostToolUse",
        toolCall: { id: "b2", name: "write_file", args: { Path: path.join(repo, "src/e.mjs") } }
      },
      env
    );
    const nudge = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 2 }, env);
    assert.match(nudge.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[baby-agy:mid-run-nudge\]/);

    // Cross-turn doom-loop: 3 identical failures across 3 separate user turns (invocationNum === 0 each!) still trips!
    for (let turn = 1; turn <= 3; turn++) {
      handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 0 }, env);
      handlePostToolUse(
        {
          ...base,
          hookEventName: "PostToolUse",
          error: "Command exited with code 1: ReferenceError",
          toolCall: { id: `cf${turn}`, name: "run_command", args: { CommandLine: "node --test" } }
        },
        env
      );
    }
    const crossTurnDoom = handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);
    assert.match(crossTurnDoom.injectSteps?.[0]?.systemMessage?.systemMessage || "", /\[baby-agy:doom-loop\]/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
