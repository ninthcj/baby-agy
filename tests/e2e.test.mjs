import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runHookCli(payload, envOverrides = {}) {
  const proc = spawnSync("node", ["./hooks/entry.mjs"], {
    cwd: PLUGIN_ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env: {
      ...process.env,
      BABY_AGY_BRIDGE_PATH: path.join(payload.artifactDirectoryPath || os.tmpdir(), "test_bridge.json"),
      ...envOverrides
    },
    timeout: 5000
  });
  assert.equal(proc.status, 0, `Hook exited non-zero (${proc.status}): ${proc.stderr}`);
  const out = proc.stdout.trim();
  assert.ok(out.length > 0, "Hook stdout must not be empty");
  return JSON.parse(out);
}

function assertOnlyAllowedKeys(obj, allowedKeys) {
  const keys = Object.keys(obj);
  for (const k of keys) {
    assert.ok(allowedKeys.includes(k), `Unexpected top-level protojson key: ${k}`);
  }
}

test("plugin.json, hooks.json, and rules/AGENTS.md adhere to AGY 2.0 protocol", () => {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf8"));
  assert.equal(pluginJson.name, "baby-agy");
  assertOnlyAllowedKeys(pluginJson, [
    "name",
    "displayName",
    "description",
    "version",
    "logo",
    "suggestedPrompts"
  ]);

  const hooksJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf8"));
  assert.ok(hooksJson["baby-agy"], "Top-level hook key must be baby-agy");
  const spec = hooksJson["baby-agy"];
  // Flat lifecycle events
  assert.equal(Array.isArray(spec.SessionStart), true);
  assert.equal(spec.SessionStart[0].type, "command");
  assert.equal(Array.isArray(spec.PreInvocation), true);
  assert.equal(Array.isArray(spec.Stop), true);
  // Grouped tool events
  assert.equal(typeof spec.PreToolUse[0].matcher, "string");
  assert.equal(Array.isArray(spec.PreToolUse[0].hooks), true);
  assert.equal(typeof spec.PostToolUse[0].matcher, "string");
  assert.equal(Array.isArray(spec.PostToolUse[0].hooks), true);

  // rules/AGENTS.md: <= 1.5 KB (1536 bytes), no frontmatter
  const rulesText = fs.readFileSync(path.join(PLUGIN_ROOT, "rules/AGENTS.md"), "utf8");
  const rulesBytes = Buffer.byteLength(rulesText, "utf8");
  assert.ok(rulesBytes <= 1536, `rules/AGENTS.md is ${rulesBytes} bytes (max 1536)`);
  assert.equal(rulesText.trimStart().startsWith("---"), false, "rules/AGENTS.md must have no frontmatter");
});

test("E2E stdin/stdout pipe across all 5 hook events strictly matches AGY camelCase protojson", () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "baby-agy-e2e-"));
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  const transcriptPath = path.join(repo, "transcript.jsonl");
  const artifactDirectoryPath = path.join(repo, ".artifacts");
  fs.writeFileSync(
    todoPath,
    `# E2E Repo\n<!-- IMMUTABLE ZONE -->\n- **DENY_PATHS:** \`secret/\`\n## Ledger\n- [ ] S0\n<!-- OVERWRITE ZONE -->\n- **ACTIVE_DOMAINS:** \`core\`\n- [ ] Task A (\`src/a.js\`)\n`,
    "utf8"
  );
  fs.writeFileSync(transcriptPath, "", "utf8");

  const common = {
    conversationId: "conv-e2e-1",
    workspacePaths: [repo],
    transcriptPath,
    artifactDirectoryPath,
    modelName: "auto",
    lastUserInput: "start work",
    cwd: repo
  };

  try {
    // 1. SessionStart
    const ss = runHookCli({ ...common, hookEventName: "SessionStart" });
    assertOnlyAllowedKeys(ss, ["injectSteps"]);
    assert.equal(typeof ss.injectSteps[0].systemMessage.systemMessage, "string");

    // 2. PreToolUse (allow + deny)
    const ptuDeny = runHookCli({
      ...common,
      hookEventName: "PreToolUse",
      toolCall: { id: "c1", name: "read_file", args: { Path: path.join(repo, "secret/key.txt") } }
    });
    assertOnlyAllowedKeys(ptuDeny, ["decision", "reason", "permissionOverrides", "overwrite"]);
    assert.equal(ptuDeny.decision, "deny");

    const ptuAllow = runHookCli({
      ...common,
      hookEventName: "PreToolUse",
      toolCall: { id: "c2", name: "write_file", args: { Path: path.join(repo, "src/a.js"), Content: "1" } }
    });
    assertOnlyAllowedKeys(ptuAllow, ["decision"]);
    assert.equal(ptuAllow.decision, "allow");

    // 3. PostToolUse
    const post = runHookCli({
      ...common,
      hookEventName: "PostToolUse",
      toolCall: { id: "c2", name: "write_file", args: { Path: path.join(repo, "src/a.js"), Content: "1" } }
    });
    assert.deepEqual(post, {});

    // 4. PreInvocation (idle -> {})
    const piIdle = runHookCli({
      ...common,
      hookEventName: "PreInvocation",
      invocationNum: 1,
      initialNumSteps: 3
    });
    assert.deepEqual(piIdle, {});

    // 5. Stop (business file edited without todo update -> continue; then continuationActive -> allow)
    const stopCont = runHookCli({
      ...common,
      hookEventName: "Stop",
      continuationActive: false,
      terminationReason: "NO_TOOL_CALL"
    });
    assertOnlyAllowedKeys(stopCont, ["decision", "reason"]);
    assert.equal(stopCont.decision, "continue");

    const stopAllow = runHookCli({
      ...common,
      hookEventName: "Stop",
      continuationActive: true,
      terminationReason: "NO_TOOL_CALL"
    });
    assertOnlyAllowedKeys(stopAllow, ["decision"]);
    assert.equal(stopAllow.decision, "allow");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
