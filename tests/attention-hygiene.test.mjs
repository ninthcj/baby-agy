import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  compactTodoForModel,
  formatSessionFilesFold,
  handleSessionStart
} from "../lib/handlers.mjs";
import { buildRetrievableTranscriptIndex } from "../lib/transcript.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("compactTodoForModel folds inactive domains, completed ledger stages, older [x] items, and header duplicates without touching disk", () => {
  const repo = makeTempDir("baby-agy-hygiene-");
  fs.mkdirSync(path.join(repo, ".git"));
  const rawTodo = `# Demo \`todo.md\`
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** \`.archive/, legacy/\`
- **VERIFY_CMD:** \`node --test\`
## Core Rules
1. Keep everything deterministic.
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| \`core\` | Core edits | \`docs/domains/core.md\` | \`src/core/\` |
| \`billing\` | Stripe billing webhook | \`docs/domains/billing.md\` | \`src/billing/\` |
| \`analytics\` | Clickhouse telemetry | \`docs/domains/analytics.md\` | \`src/analytics/\` |
## Ledger
- [x] **S0**: Bootstrap repo (\`docs/domains/core.md\`, 10/10 pass)
- [x] **S1**: Auth middleware (\`src/auth.js\`, 25/25 pass)
- [ ] **S2**: Core pipeline
<!-- OVERWRITE ZONE -->
## S2 (Core Pipeline)
- **ACTIVE_DOMAINS:** \`core\`
- **ACTIVE_PLAN:** \`none\`
### STAGE_RULES
- Pure offline only
- Zero mock data
- [x] \`S2.1\` Build parser contract (long completed details that should fold)
- [x] \`S2.2\` Build validator contract (also folded)
- [x] \`S2.3\` Wire latest completed checkpoint (kept for continuity)
- [-] \`S2.4\` Rejected regex hack (reason: brittle)
- [~] \`S2.5\` Finish streaming sink
- [ ] \`S2.6\` Add end-to-end tests
`;

  const todoPath = path.join(repo, "todo.md");
  fs.writeFileSync(todoPath, rawTodo, "utf8");
  const env = { BABY_AGY_BRIDGE_PATH: path.join(repo, ".artifacts", "bridge.json") };

  try {
    const startRes = handleSessionStart(
      {
        hookEventName: "SessionStart",
        conversationId: "conv-hygiene",
        workspacePaths: [repo],
        cwd: repo,
        artifactDirectoryPath: path.join(repo, ".artifacts")
      },
      env
    );
    const msg = startRes.injectSteps?.[0]?.systemMessage?.systemMessage || "";

    // Active truth preserved in top header (once, zero double-echo)
    assert.match(msg, /NEXT \[~\]: `S2\.5` Finish streaming sink/);
    assert.match(msg, /READ:docs\/domains\/core\.md/);
    assert.match(msg, /VERIFY:node --test/);
    assert.match(msg, /DENY:\.archive,legacy/);
    assert.match(msg, /STAGE_RULES: Pure offline only ; Zero mock data/);
    assert.equal(msg.split("Pure offline only").length - 1, 1, "STAGE_RULES should appear once, not doubled");
    assert.equal(msg.includes("<!-- IMMUTABLE ZONE -->"), false);
    assert.equal(msg.includes("<!-- OVERWRITE ZONE -->"), false);
    assert.equal(msg.includes("| :--- |"), false);
    assert.equal(msg.includes("- **DENY_PATHS:**"), false);
    assert.equal(msg.includes("- **ACTIVE_DOMAINS:**"), false);

    // Inactive domains folded: no pink-elephant triggers/boundaries leaked
    assert.ok(msg.includes("`core`"));
    assert.ok(msg.includes("OTHER_DOMAINS (inactive): billing, analytics"));
    assert.equal(msg.includes("Stripe billing webhook"), false);
    assert.equal(msg.includes("Clickhouse telemetry"), false);

    // Done ledger stages folded into 1 summary line; pending ledger kept intact
    assert.ok(msg.includes("- [x] Done stages (2): S0, S1"));
    assert.equal(msg.includes("10/10 pass"), false);
    assert.ok(msg.includes("- [ ] **S2**: Core pipeline"));

    // Older completed [x] items folded; latest [x], [-], [~], [ ] preserved verbatim
    assert.ok(msg.includes("- [x] Earlier done (2): S2.1, S2.2"));
    assert.equal(msg.includes("long completed details"), false);
    assert.ok(msg.includes("`S2.3` Wire latest completed checkpoint"));
    assert.ok(msg.includes("[-] `S2.4` Rejected regex hack (reason: brittle)"));
    assert.ok(msg.includes("[~] `S2.5` Finish streaming sink"));
    assert.ok(msg.includes("[ ] `S2.6` Add end-to-end tests"));

    // Significant net size reduction vs raw todo.md while disk remains byte-identical
    const projected = compactTodoForModel(rawTodo, null, { stripHeaderDuplicates: true });
    assert.ok(projected.length < rawTodo.length * 0.7, `expected >=30% reduction (${projected.length} vs ${rawTodo.length})`);
    assert.equal(fs.readFileSync(todoPath, "utf8"), rawTodo, "disk todo.md must never be mutated");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("buildRetrievableTranscriptIndex clears resolved verify-fail after passing check and drops prior-epoch failures", () => {
  const dir = makeTempDir("baby-agy-ret-");
  const trPath = path.join(dir, "transcript.jsonl");
  try {
    const lines = [
      // Prior epoch (before first CHECKPOINT) — must be ignored once a second epoch exists
      JSON.stringify({ type: "GENERIC", step_index: 1, content: "Command exited with code 1. Old epoch failure" }),
      JSON.stringify({ type: "CHECKPOINT", step_index: 2, content: "Compaction 1" }),
      // Current epoch: fail -> pass (resolved!) -> new unresolved fail -> last response -> trailing CHECKPOINT
      JSON.stringify({ type: "GENERIC", step_index: 3, content: "Command exited with code 1. Already fixed error" }),
      JSON.stringify({ type: "GENERIC", step_index: 4, content: "Command exited with code 0.\n# pass 12\n# fail 0" }),
      JSON.stringify({ type: "GENERIC", step_index: 5, content: "Command exited with code 1. Still failing test" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 6, content: "Investigating still failing test" }),
      JSON.stringify({ type: "CHECKPOINT", step_index: 7, content: "Compaction 2" })
    ];
    fs.writeFileSync(trPath, lines.join("\n") + "\n", "utf8");

    const idx = buildRetrievableTranscriptIndex(trPath);
    const previews = idx.entries.map((e) => `${e.lineNo}:${e.kind}:${e.preview}`);
    assert.equal(previews.some((p) => p.includes("Old epoch failure")), false, "prior-epoch failures must be dropped");
    assert.equal(previews.some((p) => p.includes("Already fixed error")), false, "resolved failures must be cleared");
    assert.ok(previews.some((p) => p.includes("5:verify-fail:") && p.includes("Still failing test")));
    assert.ok(previews.some((p) => p.includes("6:last-response:")));

    // When a final pass resolves ALL failures, zero verify-fail entries remain
    const allResolved = [
      JSON.stringify({ type: "GENERIC", step_index: 1, content: "Command exited with code 1. Temp error" }),
      JSON.stringify({ type: "GENERIC", step_index: 2, content: "Verify [PASS in 40ms]" }),
      JSON.stringify({ type: "PLANNER_RESPONSE", step_index: 3, content: "All tests pass now" }),
      JSON.stringify({ type: "CHECKPOINT", step_index: 4, content: "Compaction" })
    ];
    fs.writeFileSync(trPath, allResolved.join("\n") + "\n", "utf8");
    const cleanIdx = buildRetrievableTranscriptIndex(trPath);
    assert.equal(cleanIdx.entries.some((e) => e.kind === "verify-fail"), false);
    assert.equal(cleanIdx.entries.length, 1);
    assert.equal(cleanIdx.entries[0].kind, "last-response");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("formatSessionFilesFold omits read-only (R) files and suppresses FILES: when GIT_DIFF_STAT is present", () => {
  const sample = {
    "src/a.js": "RW",
    "src/b.js": "W",
    "src/readme_only.js": "R"
  };
  const folded = formatSessionFilesFold(sample);
  assert.match(folded, /\(RW\) src\/a\.js/);
  assert.match(folded, /\(W\) src\/b\.js/);
  assert.equal(folded.includes("(R)"), false);
  assert.equal(folded.includes("readme_only.js"), false);
  assert.equal(formatSessionFilesFold({ "src/only_read.js": "R" }), "");
  assert.equal(formatSessionFilesFold(sample, { hasGitDiffStat: true }), "");
});
