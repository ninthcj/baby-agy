import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { detectSurface } from "../lib/surface.mjs";
import {
  handlePostToolUse,
  handlePreInvocation,
  handlePreToolUse,
  handleSessionStart
} from "../lib/handlers.mjs";
import { readWorkspaceBridge } from "../lib/workspace-bridge.mjs";
import { renderStatusLine } from "../cli/statusline.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const TODO_SAMPLE = `# Dual Surface Repo

<!-- IMMUTABLE ZONE -->
## 铁律
- **DENY_PATHS:** \`legacy/\`
- **VERIFY_CMD:** \`node --test\`

## Ledger
- [x] **S0**：底座
- [ ] **S1**：双端适配

<!-- OVERWRITE ZONE -->
## 当前唯一活跃阶段：S1（双端展现）
- **ACTIVE_DOMAINS:** \`ui\`

- [x] \`S1.1\` App Sidecar 面板
- [ ] \`S1.2\` CLI statusLine 与 TUI
`;

test("detectSurface distinguishes antigravity-cli, antigravity-ide, and antigravity app", () => {
  assert.equal(
    detectSurface({ artifactDirectoryPath: "/home/u/.gemini/antigravity-cli/brain/123" }, {}),
    "cli"
  );
  assert.equal(
    detectSurface({ transcriptPath: "/home/u/.gemini/antigravity-ide/brain/123/transcript.jsonl" }, {}),
    "ide"
  );
  assert.equal(
    detectSurface({ artifactDirectoryPath: "/home/u/.gemini/antigravity/brain/123" }, {}),
    "app"
  );
});

test("App vs CLI adaptive hook presentation: CLI gets user_markdown on transitions; App stays clean; idle stays {}", () => {
  const tmp = makeTempDir("baby-agy-surface-");
  const repo = path.join(tmp, "my-repo");
  const bridgePath = path.join(tmp, "bridge.json");
  const env = { BABY_AGY_BRIDGE_PATH: bridgePath };

  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(todoPath, TODO_SAMPLE, "utf8");

  try {
    // 1. App SessionStart -> NO user_markdown clutter (App has Sidecar Aux Pane)
    const appStart = handleSessionStart(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-app",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: path.join(tmp, "antigravity/brain/conv-app")
      },
      env
    );
    assert.equal(appStart.injectSteps[0].systemMessage.metadata, undefined);
    assert.equal(readWorkspaceBridge(env).active.surface, "app");

    // 2. CLI SessionStart -> attaches compact omp-style user_markdown card (zero sidecar:// links)
    const cliArt = path.join(tmp, "antigravity-cli/brain/conv-cli");
    const cliStart = handleSessionStart(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-cli",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: cliArt
      },
      env
    );
    const cliStartCard = cliStart.injectSteps[0].systemMessage.metadata?.user_markdown || "";
    assert.match(cliStartCard, /Baby AGY/);
    assert.match(cliStartCard, /1\/2/);
    assert.match(cliStartCard, /NEXT.*S1\.2/);
    assert.equal(cliStartCard.includes("sidecar://"), false);
    assert.equal(readWorkspaceBridge(env).active.surface, "cli");

    // 3. CLI idle PreInvocation -> strictly {} (zero cache bust, zero spam)
    const cliIdle = handlePreInvocation(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-cli",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: cliArt,
        invocationNum: 1
      },
      env
    );
    assert.deepEqual(cliIdle, {});

    // 4. CLI milestone completion ([ ] -> [x]) -> immediate PreInvocation attaches CLI user_markdown card
    const editArgs = {
      Path: todoPath,
      Target: "- [ ] `S1.2` CLI statusLine 与 TUI",
      Replacement: "- [x] `S1.2` CLI statusLine 与 TUI"
    };
    handlePreToolUse(
      {
        hookEventName: "PreToolUse",
        conversationId: "conv-cli",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: cliArt,
        toolCall: { id: "e1", name: "edit_file", args: editArgs }
      },
      env
    );
    fs.writeFileSync(todoPath, TODO_SAMPLE.replace(editArgs.Target, editArgs.Replacement), "utf8");
    handlePostToolUse(
      {
        hookEventName: "PostToolUse",
        conversationId: "conv-cli",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: cliArt,
        toolCall: { id: "e1", name: "edit_file", args: editArgs }
      },
      env
    );

    const cliMilestone = handlePreInvocation(
      {
        hookEventName: "PreInvocation",
        conversationId: "conv-cli",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: cliArt,
        invocationNum: 2
      },
      env
    );
    const milestoneCard = cliMilestone.injectSteps[0].systemMessage.metadata?.user_markdown || "";
    assert.match(milestoneCard, /2\/2/);
    assert.match(milestoneCard, /STAGE DONE/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli/statusline.mjs renders compact omp-style HUD from agy stdin JSON", () => {
  const tmp = makeTempDir("baby-agy-sl-");
  const repo = path.join(tmp, "demo-cli");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "todo.md"), TODO_SAMPLE, "utf8");

  try {
    // Direct function check (NO_COLOR)
    const line = renderStatusLine(
      {
        workspace: { current_dir: repo },
        model: "Gemini 4 Neon",
        context_window: { used_percentage: 42 }
      },
      { NO_COLOR: "1", COLUMNS: "120", BABY_AGY_BRIDGE_PATH: path.join(tmp, "b.json") }
    );
    assert.match(line, /demo-cli/);
    assert.match(line, /1\/2/);
    assert.match(line, /S1\.2/);
    assert.match(line, /ctx 42%/);
    assert.equal(line.includes("\x1b["), false, "NO_COLOR must strip ANSI escapes");

    // Real subprocess pipe E2E
    const proc = spawnSync("node", ["./cli/statusline.mjs"], {
      cwd: PLUGIN_ROOT,
      input: JSON.stringify({
        workspace: { current_dir: repo },
        model: { display_name: "Gemini 4 Neon" },
        context_window: { used_percentage: 68 }
      }),
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", BABY_AGY_BRIDGE_PATH: path.join(tmp, "b.json") },
      timeout: 5000
    });
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout.trim(), /demo-cli.*1\/2.*ctx 68%/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("cli/watch.mjs --once renders clean omp-style snapshot for a dual-zone repository", () => {
  const tmp = makeTempDir("baby-agy-watch-");
  const repo = path.join(tmp, "demo-watch");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "todo.md"), TODO_SAMPLE, "utf8");
  try {
    const proc = spawnSync(
      "node",
      ["./cli/watch.mjs", "--once", "--no-color", "--repo", repo],
      {
        cwd: PLUGIN_ROOT,
        encoding: "utf8",
        env: { ...process.env, BABY_AGY_BRIDGE_PATH: path.join(tmp, "b.json") },
        timeout: 5000
      }
    );
    assert.equal(proc.status, 0, proc.stderr);
    assert.match(proc.stdout, /Baby AGY · demo-watch/);
    assert.match(proc.stdout, /Frozen Ledger/);
    assert.match(proc.stdout, /\[Space\] Toggle/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
