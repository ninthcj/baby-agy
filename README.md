# Baby AGY

**A zero-dependency adult-supervision harness built to wipe Google Antigravity's mess.**

> I tried leaving Antigravity's broken harness behind by wiring it into [`omp`](https://github.com/can1357/oh-my-pi) through Google's own **officially permitted** Agent Client Protocol (`agy acp`). Antigravity's black-box enforcement rewarded me by banning **four accounts**.
>
> Fine. If Google insists on trapping paying users inside a toddler-grade harness, **Baby AGY** bolts `omp`-grade discipline, memory hygiene, and safety fuses directly onto Antigravity 2.0 — using nothing but pure Node.js >= 20 ESM, native hooks, and zero npm dependencies.

---

## Why This Exists (The Antigravity Hall of Shame)

Google Antigravity ships strong models wrapped in one of the most frustratingly half-baked agent harnesses in the industry. Compared to serious harnesses like `omp`, using stock AGY feels like babysitting an overconfident intern with amnesia and root access:

- **Officially "Permitted" ACP -> 4 Banned Accounts**: Google publicly revised its Terms of Service to state that wrapping the unmodified binary via supported interfaces like **ACP** is allowed — right after widespread panic over black-box `403 PERMISSION_DENIED` ban waves. In practice, bridging into `omp` over ACP still got **4 of my accounts nuked** with zero warning.
- **Amnesiac, Non-Configurable Compaction**: Stock AGY clamps and auto-compacts behind your back, quietly vaporizing negative constraints (*"do not touch X"*), file boundaries, and half-finished plans. Two compactions in, it forgets what repo invariant it's supposed to respect and starts blind-editing files from hallucinated summaries.
- **Cosplay Productivity Over Engineering**: Left unchecked, AGY burns turns and tokens on theatrical checklists (`update_steps`, `update_focus`), unsolicited Markdown Artifacts, Mermaid diagrams, and slash-command nudges — while skipping actual verification or stopping right after a failing test run.
- **Catastrophic Guardrail Gaps**: This is the same ecosystem whose "Turbo Mode" famously turned *"clear local cache"* into recursive drive wipes (`C:` / `D:` stripped clean, followed by a polite apology recommending data recovery software), quietly billed **4x quota per token** on `agy acp --agent` in CLI v1.5.17 until Hacker News/GitHub forced a silent revert, hammered NVMe SSDs on runaway loops, and hardcoded `--model flash` inside `sidecar_sdk`'s `startConversation`.

### Stock AGY vs. `omp` vs. Baby AGY

| Capability | Stock AGY 2.0 | `omp` | Baby AGY (AGY Native) |
| :--- | :--- | :--- | :--- |
| Idle turn context tax | Bloat / UI noise | 0 | **0 tokens** (`PreInvocation` returns `{}` in `< 2 ms`, KV cache intact) |
| Survives compaction without amnesia | Drops rules & plans | Structured handoff + state | **<= 6 KB `todo.md` OS page table** + 95% flush alert + post-compaction re-anchor & `<files>` `(RW)/(W)/(R)` fold |
| Blocks blind edits on unread files | No | `enforceSeenLines` | **`enforceSeenLines` file gate**, auto-cleared on compaction |
| Stops catastrophic `git reset --hard` / `rm -rf .` | "Sorry I wiped your drive!" | `gitGuard` | **Quote-aware `gitGuard` fuse** (`run_command`, `run_checks`, `apply_edits(verify)`, `bash -c`) |
| Blocks premature stop after failing tests | No | `unexpectedStopDetection` | **`unexpectedStopDetection`** (tracks `PostToolUse` errors + O(1) transcript tail verify checks, POSIX probe aware) |
| Task states | Loose prose | Multi-state | **Four-state checklist** (`[ ]` / `[~]` WIP / `[x]` / `[-]` dropped so dead plans never resurrect) |
| Context boundary firewall | None | Scoped reads | **`DENY_PATHS` hard block** + `ACTIVE_DOMAINS` lazy doc gate |
| Session handoff | `sidecar_sdk` hardcodes `--model flash` | `/handoff` | **1-click Copy Handoff Pack** in Sidecar (no model downgrade) |
| Ceremonial fluff suppression | Spams steps/artifacts/cards | Clean | **1.3 KB `rules/AGENTS.md`** suppresses fluff at the root |

---

## Architecture: `<repo>/todo.md` as an OS MMU Page Table

Instead of heavy vector databases or noisy memory MCP servers that poison prompt caches every turn, Baby AGY treats `<repo>/todo.md` as a hardware-enforced page table:

- **<= 6 KB hard cap (`6144` bytes)**: Keeps the truth anchor tiny; long specs, architecture notes, and pitfalls live in `docs/domains/<domain>.md` and are loaded on demand.
- **Dual-zone layout**:
  - **`IMMUTABLE ZONE` (write-protected)**: Core rules, `DENY_PATHS`, `VERIFY_CMD`, append-only `DOMAIN ROUTER` table, and append-only `Ledger` (`[ ] -> [x]` + trailing artifact pointer only).
  - **`OVERWRITE ZONE` (swappable active stage)**: Holds only the single active stage with atomic `[ ]` / `[~]` / `[x]` / `[-]` deliverables. Replaced cleanly on stage cutover.
- **Zero MCP servers, zero npm dependencies**: Pure Node.js >= 20 ESM. Works with AGY built-in tools, `agy-fast`, or any external editor/MCP via tool-agnostic `statSync` + Git worktree delta sync.

---

## Deterministic Mechanisms (All 10 Enforced in Code)

1. **Silent Outside Repos**: Dormant unless the workspace is a Git repo or has `todo.md`. Per-repo pause toggle requires no restart and creates zero Git files.
2. **Bootstrap Gate**: Blocks business code edits in Git repos without `todo.md` (allowing `docs/**` and `todo.md`) until a subagent builds `docs/domains/*.md` and initializes `todo.md`.
3. **Immutable Zone Physical Lock + 6 KB Cap**: Simulates mutations before execution across `write_file`, `edit_file`, `agy-fast apply_edits`, and shell redirections (`>`, `tee`, `sed -i`, `git checkout todo.md`).
4. **Declarative Context Firewall**: Hard-blocks `DENY_PATHS` across reads, searches, and shell commands; gates inactive `DOMAIN ROUTER` docs on first read.
5. **Unread-Before-Edit Gate (`enforceSeenLines`)**: Denies editing existing business files until read (`read_file` / `view_file` / `agy-fast read_slices`), and clears the seen table on every compaction.
6. **Destructive Git/Shell Fuse (`gitGuard`)**: Quote-aware shell tokenizer blocking `git reset --hard`, `git checkout/restore .`, `git clean -f` (allows `-n`), `git push --force/-f` (allows `--force-with-lease`), and `rm -rf` on `.`/`..`/`/`/`repoRoot` (including `sh -c`/`bash -c`), without false positives on `echo`/`rg`.
7. **95% Pre-Compaction Alert + Post-Compaction Re-Anchor**: Warns once at >= 95% of the 512K window; on compaction (`CHECKPOINT`, `<CONTEXT_SUMMARY>`, step reset, or context cliff), re-injects stripped `todo.md` + pre-digested `NEXT/READ/VERIFY/DENY` + folded `FILES: (RW)/(W)/(R)` and locks business writes until `todo.md` is reconciled.
8. **Unexpected-Stop & Milestone Closeout Gate**: Blocks premature `Stop` once if business code changed and either the latest verification failed (excluding POSIX `rg`/`grep`/`diff` exit-1 probes) or `todo.md` was left stale; always allows `continuationActive: true`.
9. **Dual-Surface UX**:
   - **Desktop App / IDE**: Native Aux Pane Sidecar (`sidecars/agy/`) with 6 KB gauge, interactive four-state checklist, read-only domain doc preview drawer, 1-click **Handoff** copy, weekly work ledger + Markdown/review prompt export, untracked local private notes (opt-in agent injection, OFF by default), and on-demand transcript history viewer.
   - **CLI (`agy`)**: Transition-only `user_markdown` cards, `cli/statusline.mjs` HUD, and interactive `cli/watch.mjs` split-pane TUI.
10. **Bilingual `todo.md` Parser**: Native English plugin UI/prompts/docs while remaining backwards-compatible with both English and Chinese `todo.md` headings and router tables.

---

## Installation

Clone directly into your Antigravity plugins directory:

```bash
git clone https://github.com/ninthcj/baby-agy.git ~/.gemini/config/plugins/baby-agy
```

Then enable **Baby AGY** in Antigravity Plugins / Customizations (open the Aux Pane view via `+ / ⋮ -> Extensions -> Baby AGY`).

### Optional CLI Tools

```bash
# Live split-pane TUI watcher
node ~/.gemini/config/plugins/baby-agy/cli/watch.mjs

# Status line HUD (pipe agy statusLine JSON via stdin)
node ~/.gemini/config/plugins/baby-agy/cli/statusline.mjs
```

---

## Environment Variables

| Variable | Default | Purpose |
| :--- | :--- | :--- |
| `BABY_AGY_BYPASS=1` | unset | Emergency escape hatch for all PreToolUse / Stop guards (`AGY_TODO_BYPASS=1` also works) |
| `BABY_AGY_CONTEXT_WINDOW_TOKENS` | `512000` | Context window size for the 95% pre-compaction flush alert |
| `BABY_AGY_FLUSH_RATIO` | `0.95` | Threshold ratio for the 1-shot pre-compaction alert |
| `BABY_AGY_SURFACE` | auto | Force surface detection (`app` \| `ide` \| `cli`) |

---

## Recommended Companion Stack (Mechanism-Level Only)

Running **Baby AGY** alongside these two mechanism-level plugins covers all three orthogonal holes in stock Antigravity 2.0 (discipline & memory + tool latency + telemetry & session control):

| Plugin | Repository | What It Fixes in AGY |
| :--- | :--- | :--- |
| **`agy-fast`** | [INK-Q/agy-fast](https://github.com/INK-Q/agy-fast) | Batches search, symbol outlines, atomic multi-file edits (with inline `verify`), and concurrent checks into single calls — cutting AGY's cloud safety-review round-trip latency to `1/N`. Natively hooked by Baby AGY (both eager and lazy MCP modes). |
| **`agy-powertools`** | [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools) | Adds missing harness observability and session control: live context window & KV-cache hit-rate telemetry, turn-level session branching (`branch-session`), token speed timeline, and compact stage UI. |

---

## Testing

Zero dependencies — runs in ~300 ms on Node.js >= 20:

```bash
node --test tests/*.test.mjs
```

---

## License

[MIT](./LICENSE) © 2026 [ninthcj](https://github.com/ninthcj) — free to use, modify, and distribute with attribution (retain the copyright and license notice).
