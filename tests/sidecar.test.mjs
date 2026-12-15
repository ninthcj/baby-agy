import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { handlePostToolUse, handlePreToolUse, handleSessionStart, handleStop } from "../lib/handlers.mjs";
import { readWorkspaceBridge, recordActiveWorkspace } from "../lib/workspace-bridge.mjs";
import {
  getSidecarState,
  readDomainDocPreview,
  setSidecarRepoIgnored,
  toggleTodoChecklistItem
} from "../lib/sidecar-service.mjs";
import { createStandaloneServer } from "../sidecars/agy/server.mjs";
import { renderStatusLine } from "../cli/statusline.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const DEMO_TODO = `# Demo Anchor

<!-- ===================================================================== -->
<!-- 区域一：不可覆盖区（IMMUTABLE ZONE）—— 严禁删改 -->
<!-- ===================================================================== -->

## 【不可覆盖区】1. 核心铁律

- **DENY_PATHS:** \`.lattice-archive/, legacy/\`
- **VERIFY_CMD:** \`node --test\`

## 【不可覆盖区】2. 领域路由表（DOMAIN ROUTER）

| 领域 | 触发条件 | 文档路径 | 一句话边界 |
| :--- | :--- | :--- | :--- |
| \`auth\` | 修改鉴权时 | \`docs/domains/auth.md\` | 登录与令牌 |
| \`billing\` | 修改计费时 | \`docs/domains/billing.md\` | 账单与扣费 |

## 【不可覆盖区】3. 阶段冻结台账（Ledger）

- [x] **S0**：底座搭建（\`src/core/\`）
- [ ] **S1**：鉴权实现

<!-- ===================================================================== -->
<!-- 区域二：当前阶段进度区（OVERWRITE ZONE） -->
<!-- ===================================================================== -->

## 【当前阶段进度区】当前唯一活跃阶段：S1（鉴权闭环）

- **ACTIVE_DOMAINS:** \`auth\`

- [x] \`S1.1\` 登录校验
- [ ] \`S1.2\` 刷新令牌轮换
- [ ] \`S1.3\` 权限边界单测
`;

test("sidecar.json schema and index.html zero-innerHTML safety check", () => {
  const sidecarJson = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars/agy/sidecar.json"), "utf8")
  );
  assert.equal(sidecarJson.has_web_ui, true);
  assert.equal(sidecarJson.ui_config.views[0].entrypoint, "SIDECAR_UI_ENTRYPOINT_AUX_PANE");
  assert.equal(sidecarJson.ui_config.views[0].title, "Baby AGY");

  const html = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars/agy/index.html"), "utf8");
  assert.equal(/\binnerHTML\b|\bouterHTML\b|\binsertAdjacentHTML\b/.test(html), false, "index.html must never use innerHTML");
  assert.match(html, /\/preload\.js/);
});

test("active_workspace.json bridge records hooks, caps recentRepos at 10, and supports multi-repo switching", () => {
  const tmp = makeTempDir("baby-agy-bridge-");
  const bridgePath = path.join(tmp, "active_workspace.json");
  const env = { BABY_AGY_BRIDGE_PATH: bridgePath };

  try {
    const repoA = path.join(tmp, "repo-a");
    const repoB = path.join(tmp, "repo-b");
    fs.mkdirSync(path.join(repoA, ".git"), { recursive: true });
    fs.mkdirSync(path.join(repoB, ".git"), { recursive: true });
    fs.writeFileSync(path.join(repoA, "todo.md"), DEMO_TODO, "utf8");
    fs.writeFileSync(path.join(repoB, "todo.md"), DEMO_TODO.replace("Demo Anchor", "Repo B"), "utf8");

    // Seed 12 repos to verify max-10 cap
    for (let i = 0; i < 12; i++) {
      const r = path.join(tmp, `extra-${i}`);
      fs.mkdirSync(path.join(r, ".git"), { recursive: true });
      recordActiveWorkspace({ repoRoot: r, hasTodo: false, lastEvent: "SessionStart" }, env);
    }

    // Trigger SessionStart on repoA, then PostToolUse on repoB
    handleSessionStart(
      {
        hookEventName: "SessionStart",
        conversationId: "c-a",
        workspacePaths: [repoA],
        cwd: repoA,
        artifactDirectoryPath: path.join(tmp, "art-a")
      },
      env
    );
    handlePostToolUse(
      {
        hookEventName: "PostToolUse",
        conversationId: "c-b",
        workspacePaths: [repoB],
        cwd: repoB,
        artifactDirectoryPath: path.join(tmp, "art-b"),
        toolCall: {
          id: "t1",
          name: "edit_file",
          args: { Path: path.join(repoB, "todo.md") }
        }
      },
      env
    );

    const bridge = readWorkspaceBridge(env);
    assert.equal(bridge.active.repoRoot, repoB);
    assert.equal(bridge.recentRepos.length, 10, "recentRepos must be capped at 10");
    assert.equal(bridge.recentRepos[0].repoRoot, repoB);
    assert.equal(bridge.recentRepos[1].repoRoot, repoA);

    // Auto-follow without hostUris (CLI/standalone) selects bridge active repoB
    const autoState = getSidecarState({}, env);
    assert.equal(autoState.ok, true);
    assert.equal(autoState.repoRoot, repoB);
    assert.equal(autoState.selectionMode, "auto");

    // App window with hostUris=[repoA] stays pinned to repoA (prevents multi-window cross-talk!)
    const windowState = getSidecarState({ hostUris: [pathToFileURL(repoA).href] }, env);
    assert.equal(windowState.ok, true);
    assert.equal(windowState.repoRoot, repoA);
    assert.equal(windowState.selectionMode, "window");

    // Manual switch selects repoA
    const manualState = getSidecarState({ repo: repoA }, env);
    assert.equal(manualState.ok, true);
    assert.equal(manualState.repoRoot, repoA);
    assert.equal(manualState.selectionMode, "manual");
    assert.equal(manualState.todo.checklist.find((i) => i.isNext)?.text, "`S1.2` 刷新令牌轮换");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Sidecar state API parses dual-zone todo.md read-only without mutating disk", () => {
  const tmp = makeTempDir("baby-agy-ro-");
  const repo = path.join(tmp, "sample-repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const todoFile = path.join(repo, "todo.md");
  fs.writeFileSync(todoFile, DEMO_TODO, "utf8");
  const beforeStat = fs.statSync(todoFile);
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "bridge.json") };

  try {
    const state = getSidecarState({ repo }, env);
    assert.equal(state.ok, true);
    assert.equal(state.hasTodo, true);
    assert.equal(state.repoName, "sample-repo");
    assert.equal(state.todo.hasImmutableZone, true);
    assert.equal(state.todo.hasOverwriteZone, true);
    assert.ok(state.todo.ledger.length >= 1);
    assert.ok(state.todo.checklist.length >= 1);
    assert.ok(state.todo.bytes > 0);
    assert.equal(state.todo.maxBytes, 6144);

    const afterStat = fs.statSync(todoFile);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "todo.md must remain untouched on read");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Panel toggle modifies ONLY OVERWRITE ZONE and enforces IMMUTABLE ZONE lock + conflict guard", () => {
  const tmp = makeTempDir("baby-agy-toggle-");
  const repo = path.join(tmp, "repo");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "bridge.json") };
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(todoPath, DEMO_TODO, "utf8");

  try {
    const initial = getSidecarState({ repo }, env);
    const ledgerLineIdx = initial.todo.ledger[1].lineIndex; // S1 in IMMUTABLE ZONE
    const nextItem = initial.todo.checklist.find((i) => i.isNext);
    assert.ok(nextItem);

    // 1. Attempting to toggle Frozen Ledger in IMMUTABLE ZONE -> 403 DENY
    const denyLedger = toggleTodoChecklistItem(
      { repoRoot: repo, lineIndex: ledgerLineIdx, checked: true },
      env
    );
    assert.equal(denyLedger.ok, false);
    assert.equal(denyLedger.status, 403);
    assert.equal(fs.readFileSync(todoPath, "utf8"), DEMO_TODO);

    // 2. Stale expectedText mismatch -> 409 Conflict
    const conflict = toggleTodoChecklistItem(
      { repoRoot: repo, lineIndex: nextItem.lineIndex, checked: true, expectedText: "outdated text" },
      env
    );
    assert.equal(conflict.ok, false);
    assert.equal(conflict.status, 409);

    // 3. Valid toggle in OVERWRITE ZONE ([ ] -> [x]) -> 200 OK
    const toggledOn = toggleTodoChecklistItem(
      { repoRoot: repo, lineIndex: nextItem.lineIndex, checked: true, expectedText: nextItem.text },
      env
    );
    assert.equal(toggledOn.ok, true);
    assert.equal(toggledOn.todo.completedCount, 2);
    assert.equal(toggledOn.todo.checklist.find((i) => i.isNext)?.text, "`S1.3` 权限边界单测");

    // 4. Toggle back ([x] -> [ ]) -> 200 OK
    const toggledOff = toggleTodoChecklistItem(
      { repoRoot: repo, lineIndex: nextItem.lineIndex, checked: false, expectedText: nextItem.text },
      env
    );
    assert.equal(toggledOff.ok, true);
    assert.equal(toggledOff.todo.completedCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Domain doc read-only preview blocks path traversal, DENY_PATHS, and symlink escape", () => {
  const tmp = makeTempDir("baby-agy-doc-");
  const repo = path.join(tmp, "repo");
  const outsideFile = path.join(tmp, "outside-secret.txt");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs/domains"), { recursive: true });
  fs.mkdirSync(path.join(repo, ".lattice-archive"), { recursive: true });
  fs.writeFileSync(path.join(repo, "todo.md"), DEMO_TODO, "utf8");
  fs.writeFileSync(path.join(repo, "docs/domains/auth.md"), "# Auth Domain\nToken rules.", "utf8");
  fs.writeFileSync(path.join(repo, ".lattice-archive/secret.md"), "DO NOT READ", "utf8");
  fs.writeFileSync(outsideFile, "TOP SECRET", "utf8");
  let symlinksSupported = true;
  try {
    fs.symlinkSync(outsideFile, path.join(repo, "docs/domains/escape.md"));
    fs.symlinkSync(
      path.join(repo, ".lattice-archive/secret.md"),
      path.join(repo, "docs/domains/sneaky-deny.md")
    );
  } catch (err) {
    if (process.platform === "win32" && err?.code === "EPERM") {
      symlinksSupported = false;
    } else {
      throw err;
    }
  }

  try {
    // Allowed domain doc -> 200 OK
    const okDoc = readDomainDocPreview({ repoRoot: repo, docPath: "docs/domains/auth.md" });
    assert.equal(okDoc.ok, true);
    assert.match(okDoc.content, /Auth Domain/);

    // Relative traversal -> 403
    const traversal = readDomainDocPreview({ repoRoot: repo, docPath: "../outside-secret.txt" });
    assert.equal(traversal.ok, false);
    assert.equal(traversal.status, 403);

    // Absolute path outside repo -> 403
    const absOutside = readDomainDocPreview({ repoRoot: repo, docPath: outsideFile });
    assert.equal(absOutside.ok, false);
    assert.equal(absOutside.status, 403);

    // Direct DENY_PATHS hit -> 403
    const denyHit = readDomainDocPreview({ repoRoot: repo, docPath: ".lattice-archive/secret.md" });
    assert.equal(denyHit.ok, false);
    assert.equal(denyHit.status, 403);

    if (symlinksSupported) {
      // Symlink escaping repoRoot -> 403
      const symEscape = readDomainDocPreview({ repoRoot: repo, docPath: "docs/domains/escape.md" });
      assert.equal(symEscape.ok, false);
      assert.equal(symEscape.status, 403);

      // Symlink pointing into DENY_PATHS -> 403
      const symDeny = readDomainDocPreview({ repoRoot: repo, docPath: "docs/domains/sneaky-deny.md" });
      assert.equal(symDeny.ok, false);
      assert.equal(symDeny.status, 403);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Standalone HTTP server serves /, /api/state, /api/toggle, /api/doc over 127.0.0.1", async () => {
  const tmp = makeTempDir("baby-agy-http-");
  const repo = path.join(tmp, "repo");
  const bridgePath = path.join(tmp, "bridge.json");
  const env = { BABY_AGY_BRIDGE_PATH: bridgePath };

  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.mkdirSync(path.join(repo, "docs/domains"), { recursive: true });
  fs.writeFileSync(path.join(repo, "todo.md"), DEMO_TODO, "utf8");
  fs.writeFileSync(path.join(repo, "docs/domains/auth.md"), "# Auth OK", "utf8");
  recordActiveWorkspace({ repoRoot: repo, hasTodo: true, lastEvent: "SessionStart" }, env);

  const server = createStandaloneServer({ env });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const htmlRes = await fetch(`${baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /<title>Baby AGY<\/title>/);

    const stateRes = await fetch(`${baseUrl}/api/state`);
    assert.equal(stateRes.status, 200);
    const stateJson = await stateRes.json();
    assert.equal(stateJson.ok, true);
    assert.equal(stateJson.repoRoot, repo);
    assert.equal(stateJson.todo.completedCount, 1);

    // Fast unchanged poll with matching sig
    const cachedRes = await fetch(`${baseUrl}/api/state?since=${encodeURIComponent(stateJson.sig)}`);
    const cachedJson = await cachedRes.json();
    assert.equal(cachedJson.unchanged, true);

    // Toggle S1.2 via POST /api/toggle
    const nextItem = stateJson.todo.checklist.find((i) => i.isNext);
    const toggleRes = await fetch(`${baseUrl}/api/toggle`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repoRoot: repo,
        lineIndex: nextItem.lineIndex,
        checked: true,
        expectedText: nextItem.text
      })
    });
    assert.equal(toggleRes.status, 200);
    const toggleJson = await toggleRes.json();
    assert.equal(toggleJson.todo.completedCount, 2);

    // Preview allowed doc via GET /api/doc
    const docRes = await fetch(
      `${baseUrl}/api/doc?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent("docs/domains/auth.md")}`
    );
    assert.equal(docRes.status, 200);
    const docJson = await docRes.json();
    assert.match(docJson.content, /Auth OK/);

    // Traversal blocked with 403
    const badDocRes = await fetch(
      `${baseUrl}/api/doc?repo=${encodeURIComponent(repo)}&path=${encodeURIComponent("../etc/passwd")}`
    );
    assert.equal(badDocRes.status, 403);

    // Pause / resume repo via POST /api/ignore (zero git pollution, zero restart)
    const pauseRes = await fetch(`${baseUrl}/api/ignore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoRoot: repo, ignored: true })
    });
    assert.equal(pauseRes.status, 200);
    const pauseJson = await pauseRes.json();
    assert.equal(pauseJson.ignored, true);
    assert.equal(fs.existsSync(path.join(repo, ".baby-agy-ignore")), false, "Must not pollute repo directory");

    const resumeRes = await fetch(`${baseUrl}/api/ignore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoRoot: repo, ignored: false })
    });
    assert.equal(resumeRes.status, 200);
    const resumeJson = await resumeRes.json();
    assert.equal(resumeJson.ignored, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("node ./sidecars/agy/server.mjs boots cleanly as standalone process and answers HTTP requests", async () => {
  const tmp = makeTempDir("baby-agy-proc-");
  const child = spawn("node", ["./sidecars/agy/server.mjs"], {
    cwd: PLUGIN_ROOT,
    env: {
      ...process.env,
      PORT: "0",
      ANTIGRAVITY_SIDECAR_WEB_PORT: "",
      BABY_AGY_BRIDGE_PATH: path.join(tmp, "bridge.json")
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const port = await new Promise((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => reject(new Error(`Server startup timeout. stderr=${stderr}`)), 4000);
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        stdout += chunk;
        const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(stdout);
        if (m) {
          clearTimeout(timer);
          resolve(Number(m[1]));
        }
      });
      child.stderr.on("data", (chunk) => {
        stderr += chunk;
      });
      child.on("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited early with code ${code}: ${stderr}`));
      });
    });

    const health = await fetch(`http://127.0.0.1:${port}/api/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.service, "baby-agy-sidecar");

    const rootRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(rootRes.status, 200);
  } finally {
    child.kill("SIGTERM");
    await new Promise((resolve) => child.once("exit", resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Per-repo ignore toggle immediately bypasses bootstrap gate, Stop, SessionStart, and reflects in CLI statusLine", () => {
  const tmp = makeTempDir("baby-agy-ignore-");
  const repo = path.join(tmp, "scratch-repo");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(tmp, "plugin_data", "active_workspace.json"), NO_COLOR: "1" };
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });

  const basePayload = {
    conversationId: "conv-ign",
    workspacePaths: [repo],
    cwd: repo,
    artifactDirectoryPath: path.join(tmp, "art")
  };

  try {
    // Initially blocked by bootstrap gate (no todo.md)
    const blocked = handlePreToolUse(
      {
        ...basePayload,
        hookEventName: "PreToolUse",
        toolCall: { id: "1", name: "write_file", args: { Path: path.join(repo, "src/x.js"), Content: "1" } }
      },
      env
    );
    assert.equal(blocked.decision, "deny");

    // Ignore repo via sidecar service (no restart, no repo file created)
    const pausedState = setSidecarRepoIgnored({ repoRoot: repo, ignored: true }, env);
    assert.equal(pausedState.ok, true);
    assert.equal(pausedState.ignored, true);

    // Hooks immediately pause
    assert.deepEqual(handleSessionStart({ ...basePayload, hookEventName: "SessionStart" }, env), {});
    assert.deepEqual(
      handlePreToolUse(
        {
          ...basePayload,
          hookEventName: "PreToolUse",
          toolCall: { id: "2", name: "write_file", args: { Path: path.join(repo, "src/x.js"), Content: "1" } }
        },
        env
      ),
      { decision: "allow" }
    );
    assert.deepEqual(
      handleStop({ ...basePayload, hookEventName: "Stop", continuationActive: false, terminationReason: "NO_TOOL_CALL" }, env),
      { decision: "allow" }
    );

    // CLI statusLine reflects paused state
    const sl = renderStatusLine({ workspace: { current_dir: repo } }, env);
    assert.match(sl, /Paused/);

    // Re-enable -> bootstrap gate immediately active again
    const resumedState = setSidecarRepoIgnored({ repoRoot: repo, ignored: false }, env);
    assert.equal(resumedState.ignored, false);
    const blockedAgain = handlePreToolUse(
      {
        ...basePayload,
        hookEventName: "PreToolUse",
        toolCall: { id: "3", name: "write_file", args: { Path: path.join(repo, "src/x.js"), Content: "1" } }
      },
      env
    );
    assert.equal(blockedAgain.decision, "deny");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("strictWindow isolates unbound project windows and index.html enforces WCAG color-mix contrast", () => {
  const tmp = makeTempDir("baby-agy-strict-");
  const repo = path.join(tmp, "repo");
  const bridgePath = path.join(tmp, "bridge.json");
  const env = { BABY_AGY_BRIDGE_PATH: bridgePath };

  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(path.join(repo, "todo.md"), DEMO_TODO, "utf8");
  recordActiveWorkspace({ repoRoot: repo, hasTodo: true, lastEvent: "SessionStart" }, env);

  try {
    const strictEmpty = getSidecarState({ strictWindow: true, hostUris: [] }, env);
    assert.equal(strictEmpty.selectionMode, "window_empty");
    assert.equal(strictEmpty.repoRoot, null);
    assert.equal(strictEmpty.repos.length, 1);

    const globalFallback = getSidecarState({ strictWindow: false, hostUris: [] }, env);
    assert.equal(globalFallback.repoRoot, repo);

    const html = fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars/agy/index.html"), "utf8");
    assert.equal(html.includes("--muted-foreground"), false);
    assert.ok(html.includes("--ba-muted: color-mix(in srgb, var(--fg) 68%, var(--bg));"));
    assert.ok(html.includes('id="mode-btn"'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
