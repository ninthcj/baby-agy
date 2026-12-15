import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { handleEvent } from "../lib/handlers.mjs";
import {
  appendLedgerEntry,
  buildWeeklyExport,
  deleteLedgerEntry,
  getIsoWeekKey,
  listTranscriptSessions,
  readLedgerEntries,
  readPrivateNote,
  readTranscriptDigest,
  updatePreferences,
  writePrivateNote
} from "../lib/ledger.mjs";
import { createStandaloneServer } from "../sidecars/agy/server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("Weekly ledger auto-records milestones, supports opt-in AGY injection toggle (off by default), and exports weekly summary", () => {
  const repo = makeTempDir("baby-agy-ledger-");
  const dataDir = makeTempDir("baby-agy-data-");
  fs.mkdirSync(path.join(repo, ".git"));
  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(
    todoPath,
    `# Demo\n<!-- IMMUTABLE ZONE -->\n## Ledger\n- [ ] S0\n<!-- OVERWRITE ZONE -->\n- **ACTIVE_DOMAINS:** \`core\`\n- [ ] Task Alpha\n- [ ] Task Beta\n`,
    "utf8"
  );

  const env = { BABY_AGY_BRIDGE_PATH: path.join(dataDir, "active_workspace.json") };
  const base = {
    conversationId: "conv-ledger-1",
    workspacePaths: [repo],
    artifactDirectoryPath: path.join(dataDir, "art"),
    cwd: repo
  };

  try {
    // Write a private note & ledger entry
    writePrivateNote(repo, "本地 CUDA=12.8 仅供测试", env);
    appendLedgerEntry({ repoRoot: repo, kind: "note", text: "确定采用磁盘真相增量同步" }, env);

    // Default prefs: BOTH inject switches are OFF -> SessionStart must NOT contain private note or ledger!
    const ssOff = handleEvent({ ...base, hookEventName: "SessionStart" }, env);
    const msgOff = ssOff.injectSteps[0].systemMessage.systemMessage;
    assert.equal(msgOff.includes("baby-agy:private-note"), false);
    assert.equal(msgOff.includes("baby-agy:recent-ledger"), false);

    // Check off Task Alpha -> automatically appends milestone to weekly ledger!
    const updated = fs.readFileSync(todoPath, "utf8").replace("- [ ] Task Alpha", "- [x] Task Alpha");
    fs.writeFileSync(todoPath, updated, "utf8");
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(todoPath, future, future);
    handleEvent({ ...base, hookEventName: "PreInvocation", invocationNum: 1 }, env);

    const entries = readLedgerEntries({ week: getIsoWeekKey(), repoRoot: repo }, env);
    assert.ok(entries.some((e) => e.kind === "milestone" && e.text.includes("Task Alpha")));

    // Turn ON both opt-in notification switches -> SessionStart now includes private note + recent ledger!
    updatePreferences({ injectLedgerToAgent: true, injectPrivateNotesToAgent: true }, env);
    const ssOn = handleEvent({ ...base, conversationId: "conv-ledger-2", hookEventName: "SessionStart" }, env);
    const msgOn = ssOn.injectSteps[0].systemMessage.systemMessage;
    assert.match(msgOn, /\[baby-agy:private-note\]/);
    assert.match(msgOn, /CUDA=12\.8/);
    assert.match(msgOn, /\[baby-agy:recent-ledger\]/);
    assert.match(msgOn, /Task Alpha/);

    // Weekly export & delete entry
    const exp = buildWeeklyExport({ week: getIsoWeekKey(), repoRoot: repo }, env);
    assert.ok(exp.count >= 2);
    assert.match(exp.markdown, /Task Alpha/);
    assert.match(exp.summaryPrompt, /weekly engineering review/i);

    const noteItem = entries.find((e) => e.kind === "note");
    assert.equal(deleteLedgerEntry({ week: noteItem.week, id: noteItem.id }, env), true);
    assert.equal(readPrivateNote(repo, env).exists, true);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test("On-demand transcript history viewer extracts repo, editedFiles, expandable full text, search filter, and merges weekly sessions", async () => {
  const brainDir = makeTempDir("baby-agy-brain-");
  const dataDir = makeTempDir("baby-agy-hist-data-");
  const fakeRepo = makeTempDir("baby-agy-fake-repo-");
  fs.mkdirSync(path.join(fakeRepo, ".git"));
  fs.mkdirSync(path.join(fakeRepo, "src"), { recursive: true });
  const editedAbs = path.join(fakeRepo, "src", "engine.mjs");
  fs.writeFileSync(editedAbs, "export const x = 1;\n", "utf8");

  const convId = "abc12345-test-session";
  const logsDir = path.join(brainDir, convId, ".system_generated", "logs");
  fs.mkdirSync(logsDir, { recursive: true });
  const longReply = "已完成磁盘增量同步并通过全部测试。" + "详细排查记录。".repeat(80);
  fs.writeFileSync(
    path.join(logsDir, "transcript.jsonl"),
    [
      JSON.stringify({ type: "USER_INPUT", created_at: "2026-12-14T10:00:00Z", content: "<USER_REQUEST>\n帮我重构 todo 增量同步\n</USER_REQUEST>" }),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        content: longReply,
        tool_calls: [
          { name: "edit_file", args: { Path: editedAbs } },
          { name: "run_command", args: { CommandLine: "node --test tests/*.test.mjs" } }
        ]
      }),
      JSON.stringify({ type: "GENERIC", content: "huge tool dump".repeat(500) })
    ].join("\n") + "\n",
    "utf8"
  );

  const env = {
    BABY_AGY_BRIDGE_PATH: path.join(dataDir, "active_workspace.json"),
    BABY_AGY_BRAIN_DIR: brainDir
  };

  const server = createStandaloneServer({ env });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;

  try {
    const sessions = listTranscriptSessions({}, env);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].title, "帮我重构 todo 增量同步");
    assert.equal(sessions[0].turnCount, 1);
    assert.equal(sessions[0].repoRoot, fakeRepo);
    assert.deepEqual(sessions[0].editedFiles, ["src/engine.mjs"]);

    // Keyword search matches edited filename and title, filters non-matches
    assert.equal(listTranscriptSessions({ q: "engine.mjs" }, env).length, 1);
    assert.equal(listTranscriptSessions({ q: "nonexistent-xyz" }, env).length, 0);

    const digest = readTranscriptDigest(convId, env);
    assert.equal(digest.ok, true);
    assert.equal(digest.turnCount, 1);
    assert.equal(digest.repoRoot, fakeRepo);
    assert.deepEqual(digest.turns[0].editedFiles, ["src/engine.mjs"]);
    assert.equal(digest.turns[0].commands[0], "node --test tests/*.test.mjs");
    assert.equal(digest.turns[0].hasMore, true);
    assert.equal(digest.turns[0].assistantFull, longReply);

    // Weekly export merges non-todo research/debugging sessions when includeSessions=true
    const exp = buildWeeklyExport({ week: getIsoWeekKey(), repoRoot: fakeRepo, includeSessions: true }, env);
    assert.equal(exp.sessionCount, 1);
    assert.match(exp.markdown, /Session Digests/);
    assert.match(exp.markdown, /src\/engine\.mjs/);

    // Verify Sidecar HTTP endpoints end-to-end (history search + append private note)
    const histRes = await fetch(`http://127.0.0.1:${port}/api/history?q=engine`);
    const histJson = await histRes.json();
    assert.equal(histJson.ok, true);
    assert.equal(histJson.sessions.length, 1);

    const detRes = await fetch(`http://127.0.0.1:${port}/api/history/detail?id=${convId}`);
    const detJson = await detRes.json();
    assert.equal(detJson.ok, true);
    assert.equal(detJson.turns[0].hasMore, true);

    const noteRes = await fetch(`http://127.0.0.1:${port}/api/private-note`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repoRoot: fakeRepo, append: true, content: "摘录的一条踩坑" })
    });
    const noteJson = await noteRes.json();
    assert.equal(noteJson.ok, true);
    assert.match(noteJson.privateNote.content, /摘录的一条踩坑/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(brainDir, { recursive: true, force: true });
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(fakeRepo, { recursive: true, force: true });
  }
});
