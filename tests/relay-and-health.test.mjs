import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  evaluateContextHealth,
  recordModelCeilingSample,
  resolveEffectiveCeiling
} from "../lib/context-health.mjs";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart,
  handleStop
} from "../lib/handlers.mjs";
import { executeRelay, preflightRelay } from "../lib/relay.mjs";
import { updatePreferences, writePrivateNote } from "../lib/ledger.mjs";
import { buildHandoffPrompt, getSidecarState } from "../lib/sidecar-service.mjs";
import { resolveWipCheckpointPath } from "../lib/wip-checkpoint.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TODO_MD = `# Relay & Health Test Anchor

<!-- IMMUTABLE ZONE -->
## Rules
- **VERIFY_CMD:** \`node --test\`

## Ledger
- [ ] **S1**: Core work

<!-- OVERWRITE ZONE -->
## Active Stage: S1
- [ ] \`S1.1\` Edit \`src/app.js\`
`;

test("1. Online self-calibrating model ceiling & heavy-tail crash buffer adapt dynamically", () => {
  const tmp = makeTempDir("baby-agy-health-cal-");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "plugin_data", "active_workspace.json") };

  try {
    // Cold start defaults to 512K
    assert.equal(resolveEffectiveCeiling("gemini-4-neon-high", env).ceilingTokens, 512_000);

    // Record normal steps + passive CHECKPOINT observations -> tightens ceiling online
    recordModelCeilingSample({ model: "gemini-4-neon-high", tokens: 498_000, isPassiveCheckpoint: false }, env);
    recordModelCeilingSample({ model: "gemini-4-neon-high", tokens: 500_400, isPassiveCheckpoint: true, checkpointOutTokens: 5400 }, env);
    const cal = resolveEffectiveCeiling("gemini-4-neon-high", env);
    assert.equal(cal.calibrated, true);
    assert.equal(cal.ceilingTokens, 500_400);

    // Heavy-tail session (deltaMax2=42K, avgDelta=5K) triggers hard limit early (~448K < 95%)
    const heavy = evaluateContextHealth(
      { model: "gemini-4-neon-high", baseCtx: 30_000, steps: 80, lastCtx: 452_000, deltaMax1: 50_000, deltaMax2: 42_000 },
      env
    );
    assert.equal(heavy.atHardLimit, true);
    assert.equal(heavy.status, "hard");
    assert.ok(heavy.hardTriggerTokens < 460_000);

    // Fine-grained small-step session (deltaMax2=4K, avgDelta=1.5K) stays safe in soft band at 452K
    const calm = evaluateContextHealth(
      { model: "gemini-4-neon-high", baseCtx: 30_000, steps: 280, lastCtx: 452_000, deltaMax1: 5_000, deltaMax2: 4_000 },
      env
    );
    assert.equal(calm.atHardLimit, false);
    assert.equal(calm.inDecisionBand, true);
    assert.equal(calm.status, "soft");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("2. 80% decision band, cold-cache arbitrage hint, amnesia-reread canary, and compactGuidance switches", () => {
  const tmp = makeTempDir("baby-agy-80band-");
  const repo = path.join(tmp, "repo");
  const artDir = path.join(tmp, "art");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "plugin_data", "active_workspace.json") };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_MD, "utf8");
    const appPath = path.join(repo, "src", "app.js");
    fs.writeFileSync(appPath, "export const a = 1;\nexport const b = 2;\n", "utf8");
    const transcriptPath = path.join(artDir, "transcript.jsonl");
    fs.writeFileSync(transcriptPath, JSON.stringify({ step_index: 1, type: "USER_INPUT" }) + "\n", "utf8");

    const base = {
      conversationId: "conv-80band",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: artDir,
      transcriptPath,
      terminationReason: "NO_TOOL_CALL"
    };

    handleSessionStart({ ...base, hookEventName: "SessionStart" }, env);

    // Unmodified file re-read 3 times on same slice -> triggers amnesia-reread(2) canary!
    for (let i = 0; i < 3; i++) {
      handlePostToolUse(
        {
          ...base,
          hookEventName: "PostToolUse",
          toolCall: { id: `r${i}`, name: "read_file", args: { Path: appPath, StartLine: 1, EndLine: 2 } }
        },
        env
      );
    }

    // Push context to 81% (415K / 512K) with cold KV cache (cacheRatio = 10% < 50%) & some dead noise
    fs.appendFileSync(
      transcriptPath,
      [
        JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 40000, cache_read_tokens: 0, content: "ok" }),
        JSON.stringify({ step_index: 3, type: "GENERIC", truncated_fields: ["content"], content: "truncated dump" }),
        JSON.stringify({ step_index: 4, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 375000, cache_read_tokens: 40000, content: "analyzed" })
      ].join("\n") + "\n"
    );

    // Mid-work PreInvocation at 81% stays silent {} (never interrupts work)
    assert.deepEqual(handlePreInvocation({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env), {});

    // Sidecar 0-token fuel gauge exposes degraded canary & cold-cache arbitrage
    const sidecar = getSidecarState({ repo }, env);
    assert.equal(sidecar.contextHealth.percent, 81);
    assert.equal(sidecar.contextHealth.coldCacheArbitrage, true);
    assert.ok(sidecar.contextHealth.canaries.some((c) => c.startsWith("amnesia-reread")));

    // Toggle OFF via env BABY_AGY_COMPACT_POLICY=off -> Stop stays silent
    assert.equal(
      handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, { ...env, BABY_AGY_COMPACT_POLICY: "off" }).decision,
      "allow"
    );

    // Toggle OFF via Sidecar preference -> Stop stays silent
    updatePreferences({ compactGuidance: false }, env);
    assert.equal(
      handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env).decision,
      "allow"
    );

    // Re-enable preference -> natural Stop at 81% fires soft-compact with cold-cache hint & Relay recommendation
    updatePreferences({ compactGuidance: true }, env);
    const stopRes = handleStop({ ...base, hookEventName: "Stop", continuationActive: false }, env);
    assert.equal(stopRes.decision, "continue");
    assert.match(stopRes.reason, /\[baby-agy:soft-compact-85\]/);
    assert.match(stopRes.reason, /81%/);
    assert.match(stopRes.reason, /KV cache already cold/);
    assert.match(stopRes.reason, /Sidecar Relay/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("3. Sidecar same-model Relay (Draft + Go), Pinned Guardrails penetration, Repo Owner Lease, and flash downgrade fuse", async () => {
  const tmp = makeTempDir("baby-agy-relay-");
  const repo = path.join(tmp, "repo");
  const oldArt = path.join(tmp, "brain", "conv-old");
  const newArt = path.join(tmp, "brain", "conv-new");
  const goArt = path.join(tmp, "brain", "conv-go");
  const env = {
    BABY_AGY_BRIDGE_PATH: path.join(tmp, "plugin_data", "active_workspace.json"),
    BABY_AGY_BRAIN_DIR: path.join(tmp, "brain"),
    ANTIGRAVITY_LS_ADDRESS: "127.0.0.1:44444",
    ANTIGRAVITY_CSRF_TOKEN: "test-csrf"
  };

  try {
    fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.mkdirSync(path.join(oldArt, ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(newArt, ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(goArt, ".system_generated", "logs"), { recursive: true });
    fs.writeFileSync(path.join(repo, "todo.md"), TODO_MD, "utf8");
    const appPath = path.join(repo, "src", "app.js");
    fs.writeFileSync(appPath, "export const x = 1;\n", "utf8");

    // Seed Pinned Guardrails + enable opt-in injection
    writePrivateNote(repo, "- Minimal patch only; no new abstractions.", env);
    updatePreferences({ injectPrivateNotesToAgent: true }, env);

    const oldTranscript = path.join(oldArt, ".system_generated", "logs", "transcript.jsonl");
    fs.writeFileSync(
      oldTranscript,
      JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "gemini-4-neon-high", input_tokens: 120000, cache_read_tokens: 0, content: "Working" }) + "\n",
      "utf8"
    );

    const oldBase = {
      conversationId: "conv-old",
      workspacePaths: [repo],
      cwd: repo,
      artifactDirectoryPath: oldArt,
      transcriptPath: oldTranscript
    };
    handleSessionStart({ ...oldBase, hookEventName: "SessionStart" }, env);
    handlePostToolUse(
      { ...oldBase, hookEventName: "PostToolUse", toolCall: { id: "r1", name: "read_file", args: { Path: appPath } } },
      env
    );
    // Write ephemeral WIP checkpoint in old session
    const oldWipPath = resolveWipCheckpointPath(oldBase, env);
    fs.mkdirSync(path.dirname(oldWipPath), { recursive: true });
    fs.writeFileSync(oldWipPath, "- Next micro-step: fix line 1 in src/app.js", "utf8");
    handlePostToolUse(
      { ...oldBase, hookEventName: "PostToolUse", toolCall: { id: "w-wip", name: "write_file", args: { Path: oldWipPath } } },
      env
    );
    handlePreInvocation({ ...oldBase, hookEventName: "PreInvocation", invocationNum: 1 }, env);

    // Handoff pack also carries Pinned Guardrails
    const handoff = buildHandoffPrompt({ repoRoot: repo }, env);
    assert.ok(handoff.prompt.includes("Minimal patch only; no new abstractions."));

    // Mock ConversationService HTTP API
    const calls = [];
    let createdCounter = 0;
    const mockFetch = async (url, init) => {
      const method = url.split("/").pop();
      const body = JSON.parse(init.body || "{}");
      calls.push({ method, body });
      if (method === "GetConversation") {
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              id: body.conversationId,
              metadata: { projectId: "proj-1", environmentId: "env-1" },
              annotations: { title: "Lattice Refactor" },
              state: { runState: "RUN_STATE_IDLE" }
            })
        };
      }
      if (method === "CreateConversation") {
        createdCounter++;
        const id = createdCounter === 1 ? "conv-new" : "conv-go";
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ conversation: { id } })
        };
      }
      return { ok: true, status: 200, text: async () => "{}" };
    };

    // 1. Preflight detects exact model & projectId
    const pre = await preflightRelay({ repoRoot: repo, conversationId: "conv-old" }, env, mockFetch);
    assert.equal(pre.ok, true);
    assert.equal(pre.model, "gemini-4-neon-high");
    assert.equal(pre.projectId, "proj-1");

    // 2. Execute Draft Relay -> exact model passed, NO prompt (zero runaway), Repo Owner Lease transferred
    const draftRes = await executeRelay({ repoRoot: repo, sourceConversationId: "conv-old", mode: "draft" }, env, mockFetch);
    assert.equal(draftRes.ok, true);
    assert.equal(draftRes.newConversationId, "conv-new");
    assert.equal(draftRes.mode, "draft");
    const createCall1 = calls.find((c) => c.method === "CreateConversation");
    assert.equal(createCall1.body.model, "gemini-4-neon-high");
    assert.equal(createCall1.body.projectId, "proj-1");
    assert.equal(createCall1.body.prompt, undefined);

    // 3. Old session trying to edit business file -> 1-shot [baby-agy:session-superseded] DENY; retry reclaims lease
    const denySuperseded = handlePreToolUse(
      {
        ...oldBase,
        hookEventName: "PreToolUse",
        toolCall: { id: "e-old", name: "edit_file", args: { Path: appPath, Target: "x = 1", Replacement: "x = 2" } }
      },
      env
    );
    assert.equal(denySuperseded.decision, "deny");
    assert.match(denySuperseded.reason, /\[baby-agy:session-superseded\]/);

    const retryReclaim = handlePreToolUse(
      {
        ...oldBase,
        hookEventName: "PreToolUse",
        toolCall: { id: "e-old-2", name: "edit_file", args: { Path: appPath, Target: "x = 1", Replacement: "x = 2" } }
      },
      env
    );
    assert.equal(retryReclaim.decision, "allow");

    // 4. New Draft session SessionStart consumes receipt ONCE with [baby-agy:relay-anchor] + old WIP + Pinned Guardrails
    const newSessionStart = handleSessionStart(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-new",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: newArt
      },
      env
    );
    const relayMsg = newSessionStart.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(relayMsg, /\[baby-agy:relay-anchor\]/);
    assert.ok(relayMsg.includes("Next micro-step: fix line 1 in src/app.js"));
    assert.ok(relayMsg.includes("Minimal patch only; no new abstractions."));

    // 5. Execute Relay & Go (mode: "start") + simulate silent downgrade to "flash" -> triggers model-downgrade-alert!
    const goRes = await executeRelay({ repoRoot: repo, sourceConversationId: "conv-old", mode: "start" }, env, mockFetch);
    assert.equal(goRes.ok, true);
    assert.equal(goRes.newConversationId, "conv-go");
    const createCall2 = calls.filter((c) => c.method === "CreateConversation")[1];
    assert.match(createCall2.body.prompt?.[0]?.text || "", /\[relay:rly-/);

    const goTranscript = path.join(goArt, ".system_generated", "logs", "transcript.jsonl");
    fs.writeFileSync(
      goTranscript,
      [
        JSON.stringify({ step_index: 0, type: "USER_INPUT", content: createCall2.body.prompt[0].text }),
        JSON.stringify({ step_index: 1, type: "PLANNER_RESPONSE", model: "flash", input_tokens: 12000, cache_read_tokens: 0, content: "Hi" })
      ].join("\n") + "\n",
      "utf8"
    );
    const goPre = handlePreInvocation(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-go",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: goArt,
        transcriptPath: goTranscript,
        invocationNum: 1
      },
      env
    );
    const goMsg = goPre.injectSteps?.[0]?.systemMessage?.systemMessage || "";
    assert.match(goMsg, /\[baby-agy:relay-anchor\]/);
    assert.match(goMsg, /\[baby-agy:model-downgrade-alert\]/);
    assert.match(goMsg, /gemini-4-neon-high.*flash/);

    // 6. Toggle Relay OFF -> preflight reports disabled
    updatePreferences({ relayEnabled: false }, env);
    const disabledPre = await preflightRelay({ repoRoot: repo, conversationId: "conv-old" }, env, mockFetch);
    assert.equal(disabledPre.enabled, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
