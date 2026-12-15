<div align="center">

<img src="assets/logo.png" alt="Baby AGY" width="112" height="112" />

# Baby AGY

**A zero-dependency adult-supervision harness built to wipe Google Antigravity's mess.**

[![CI](https://github.com/ninthcj/baby-agy/actions/workflows/ci.yml/badge.svg)](https://github.com/ninthcj/baby-agy/actions/workflows/ci.yml)
[![Node.js >= 20](https://img.shields.io/badge/node-%3E%3D20-22C55E?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org)
[![Zero Dependencies](https://img.shields.io/badge/deps-0-38BDF8?style=flat-square)](#architecture-repotodomd-as-an-os-mmu-page-table)
[![Zero MCP](https://img.shields.io/badge/MCP-0-38BDF8?style=flat-square)](#architecture-repotodomd-as-an-os-mmu-page-table)
[![MIT License](https://img.shields.io/badge/license-MIT-22C55E?style=flat-square)](./LICENSE)

</div>

> I tried leaving Antigravity's broken harness behind by wiring it into [`omp`](https://github.com/can1357/oh-my-pi) through Google's own **officially permitted** Agent Client Protocol (`agy acp`). Antigravity's black-box enforcement rewarded me by banning **four accounts**.
>
> Fine. If Google insists on trapping paying users inside a toddler-grade harness, **Baby AGY** bolts `omp`-grade discipline, memory hygiene, and safety fuses directly onto Antigravity 2.0 — using nothing but pure Node.js >= 20 ESM, native hooks, and zero npm dependencies.

---

## Why This Exists (The Antigravity Hall of Shame)

Google Antigravity ships strong models wrapped in one of the most frustratingly half-baked agent harnesses in the industry. Compared to serious harnesses like `omp`, using stock AGY feels like babysitting an overconfident intern with amnesia and root access:

- **Officially "Permitted" ACP -> 4 Banned Accounts**: Google publicly revised its Terms of Service to state that wrapping the unmodified binary via supported interfaces like **ACP** is allowed — right after widespread panic over black-box `403 PERMISSION_DENIED` ban waves. In practice, bridging into `omp` over ACP still got **4 of my accounts nuked** with zero warning.
- **Amnesiac, Non-Configurable Compaction**: Stock AGY clamps and auto-compacts behind your back, quietly vaporizing negative constraints (*"do not touch X"*), file boundaries, and half-finished plans. Two compactions in, it forgets what repo invariant it's supposed to respect and starts blind-editing files from hallucinated summaries.
- **Cosplay Productivity Over Engineering**: Left unchecked, AGY burns turns and tokens on theatrical checklists (`update_steps`, `update_focus`), unsolicited Markdown Artifacts, Mermaid diagrams, and slash-command nudges — while skipping actual verification or stopping right after a failing test run.
- **Thought-Only Ghost Stops (`content: "\n"`, `status: "DONE"`)**: At high context, Antigravity happily lets a model burn **3,000–4,700 thinking tokens**, emit a single newline (`"\n"`), mark the turn `"DONE"`, and sit there dead silent — zero retry, zero recovery, forcing you to manually poke it with *"why did you stop?"* just to get the reply it already thought through.
- **Catastrophic Guardrail Gaps**: This is the same ecosystem whose "Turbo Mode" famously turned *"clear local cache"* into recursive drive wipes (`C:` / `D:` stripped clean, followed by a polite apology recommending data recovery software), quietly billed **4x quota per token** on `agy acp --agent` in CLI v1.5.17 until Hacker News/GitHub forced a silent revert, hammered NVMe SSDs on runaway loops, and hardcoded `--model flash` inside `sidecar_sdk`'s `startConversation`.

### Stock AGY vs. `omp` vs. Baby AGY

| Capability | Stock AGY 2.0 | `omp` | Baby AGY (AGY Native) |
| :--- | :--- | :--- | :--- |
| Idle turn context tax | Bloat / UI noise | 0 | **0 tokens** (`PreInvocation` returns `{}` in `< 2 ms`, KV cache intact) |
| Survives compaction without amnesia | Drops rules & plans | Structured handoff + swap-to-disk `shake` | **<= 6 KB `todo.md` OS page table** + **>= 80% decision band & heavy-tail self-calibrated ceiling** + ephemeral `wip_checkpoint.md` + **Sidecar same-model Relay** (`ConversationService` Draft/Go + flash-downgrade fuse + repo write lease) + **Pinned Guardrails** + **retrievable `transcript_full.jsonl` line index** |
| Blocks blind edits on unread code | No | `enforceSeenLines` | **Line-range `enforceSeenLines`** (tracks merged `[start, end]` intervals across `read_file` & `agy-fast read_slices`), auto-cleared on compaction |
| Stops catastrophic `git reset --hard` / `rm -rf .` | "Sorry I wiped your drive!" | `gitGuard` | **Quote-aware `gitGuard` fuse** (`run_command`, `run_checks`, `apply_edits(verify)`, `bash -c`) |
| Redirects raw shell file dumps (`cat`/`head`/`sed -n`) | No | `bashInterceptor` | **`bashInterceptor`** redirects standalone shell reads to `read_file` (preserves pipelines, `tail -f`, `/tmp/`, and default `rg`) |
| Secret leak guard | No | `secrets` obfuscation | **Write-time credential hard-block** + 1-shot warning on reading `.env`/`.pem`/`.key` |
| Worktree snapshots & instant rewind | None | Git checkpoints | **Zero-pollution Git `checkpoint` & `rewind`** (temp `GIT_INDEX_FILE` + `git write-tree`, auto-snapshot on stage cutover & Sidecar UI) |
| Instant post-edit syntax check | No | `lsp.diagnosticsOnEdit` | **Zero-dep millisecond `syntaxOnEdit`** (`.json` / `.js` / `.mjs` / `.cjs` / `.py`, 0 tokens when valid) |
| Mid-run todo drift prevention | No | `todo.midRunNudges: capped` | **Capped 1-shot mid-run nudge** at Cowan's 4-file working-memory limit (`4` distinct business files without touching `todo.md`) |
| Blocks premature / ghost stops | Burns 4K thinking tokens, outputs `"\n"`, marks `DONE` | `unexpectedStopDetection` | **Thought-only Ghost-Stop auto-recovery** (auto-kicks whitespace-only `DONE` turns once) + **`unexpectedStopDetection`** (failing checks + stale `todo.md`, POSIX probe aware) |
| Task states | Loose prose | Multi-state | **Four-state checklist** (`[ ]` / `[~]` WIP / `[x]` / `[-]` dropped so dead plans never resurrect) |
| Context boundary firewall | None | Scoped reads | **`DENY_PATHS` hard block** + `ACTIVE_DOMAINS` lazy doc gate |
| Session handoff | `sidecar_sdk` hardcodes `--model flash` | `/handoff` | **1-click Copy Handoff Pack** in Sidecar (with retrievable transcript index, no model downgrade) |
| Ceremonial fluff suppression | Spams steps/artifacts/cards | Clean | **< 1 KB `rules/AGENTS.md`** suppresses fluff at the root |

---

## Architecture: `<repo>/todo.md` as an OS MMU Page Table

Instead of heavy vector databases or noisy memory MCP servers that poison prompt caches every turn, Baby AGY treats `<repo>/todo.md` as a hardware-enforced page table:

- **<= 6 KB hard cap (`6144` bytes)**: Keeps the truth anchor tiny; long specs, architecture notes, and pitfalls live in `docs/domains/<domain>.md` and are loaded on demand.
- **Dual-zone layout**:
  - **`IMMUTABLE ZONE` (write-protected)**: Core rules, `DENY_PATHS`, `VERIFY_CMD`, append-only `DOMAIN ROUTER` table, and append-only `Ledger` (`[ ] -> [x]` + trailing artifact pointer only).
  - **`OVERWRITE ZONE` (swappable active stage)**: Holds only the single active stage with atomic `[ ]` / `[~]` / `[x]` / `[-]` deliverables. Replaced cleanly on stage cutover.
- **Zero MCP servers, zero npm dependencies**: Pure Node.js >= 20 ESM. Works with AGY built-in tools, `agy-fast`, or any external editor/MCP via tool-agnostic `statSync` + Git worktree delta sync.

---

## Deterministic Mechanisms (All 15 Enforced in Code)

1. **Silent Outside Repos**: Dormant unless the workspace is a Git repo or has `todo.md`. Per-repo pause toggle requires no restart and creates zero Git files.
2. **Bootstrap Gate**: Blocks business code edits in Git repos without `todo.md` (allowing `docs/**` and `todo.md`) until a subagent builds `docs/domains/*.md` and initializes `todo.md`.
3. **Immutable Zone Physical Lock + 6 KB Cap**: Simulates mutations before execution across `write_file`, `edit_file`, `agy-fast apply_edits`, and shell redirections (`>`, `tee`, `sed -i`, `git checkout todo.md`).
4. **Declarative Context Firewall**: Hard-blocks `DENY_PATHS` across reads, searches, and shell commands; gates inactive `DOMAIN ROUTER` docs on first read.
5. **Line-Range Unread-Before-Edit Gate (`enforceSeenLines`)**: Tracks merged inclusive `[start, end]` intervals across `read_file` (respecting AGY's 800-line cap) and `agy-fast read_slices`; blocks editing unread files or unread line ranges (`[baby-agy:unseen-lines]`), and clears the seen table on every compaction.
6. **Destructive Git/Shell Fuse (`gitGuard`)**: Quote-aware shell tokenizer blocking `git reset --hard`, `git checkout/restore .`, `git clean -f` (allows `-n`), `git push --force/-f` (allows `--force-with-lease`), and `rm -rf` on `.`/`..`/`/`/`repoRoot` (including `sh -c`/`bash -c`), without false positives on `echo`/`rg`.
7. **Shell File-Read Interceptor (`bashInterceptor`)**: Blocks standalone `cat`/`head`/`nl`/`less`/`more` and pure line-range `sed -n '1,50p'` — redirecting to `read_file` so reads stay fast, bounded, and tracked by `enforceSeenLines` — while preserving pipelines, redirects, `tail` (EOF reads), `sed -n` pattern/substitution filters, `/tmp/`, and default `rg`/`grep`/`find` (opt-in search intercept via `BABY_AGY_INTERCEPT_SEARCH=1`).
8. **Credential Leak Guard (`secrets`)**: Hard-denies writing high-confidence secrets (PEM private keys with Base64 payload, GitHub/AWS/Anthropic/OpenAI/Google/Slack/Stripe tokens, skipping dummy/example placeholders and header-only doc examples) across `write_file`/`edit_file`/`apply_edits`, and fires a 1-shot warning before reading `.env`/`.pem`/`.key`/`id_rsa`/`.npmrc` (exempting `.env.example`/`.sample`/`.template`).
9. **Adaptive Context Health Engine (80% Decision Band + Self-Calibrated Heavy-Tail Ceiling) & Same-Model Sidecar Relay**:
   - **Self-calibrating ceiling & 0-token fuel gauge**: Starts at `512K` and tightens online per model from observed passive `CHECKPOINT` events (`model_ceilings.json`), tracking dead-token ratio, KV cache state, and closed-loop degradation canaries (`ghost-stop`, `amnesia-reread`, `fail-loop`) in the Sidecar UI with **0 LLM token tax**.
   - **>= 80% decision band (`BABY_AGY_SOFT_COMPACT_RATIO`, toggleable via `BABY_AGY_COMPACT_POLICY=off` or Sidecar switch)**: stays silent mid-task so active work is never interrupted; at a natural `Stop` without updating `todo.md`, blocks once (`[baby-agy:soft-compact-85]`) to sync `todo.md` (flagging cold-cache arbitrage when `cache_read < 50%`) and recommend **Sidecar Relay** (or `/compact`).
   - **Dynamic heavy-tail hard flush**: tracks per-epoch `deltaMax2 + 2 * avgDelta` (falling back to `95%` when `< 2` delta samples exist) so small edits run cleanly while heavy-tail dumps flush `todo.md` + `scratch/wip_checkpoint.md` before hitting black-box compaction.
   - **Controlled Same-Model Relay (Sidecar `Relay` button, toggleable via `BABY_AGY_RELAY=0` or Sidecar switch)**: calls AGY's official `ConversationService/CreateConversation` directly from the Sidecar backend (bypassing terminal HTTP sandbox prompts) with exact `projectId`, `environmentId`, and observed `model` ID — defaulting to **Draft** mode (zero runaway, zero silent `flash` downgrade; `Shift+Click` for **Relay & Go** with a post-spawn `model-downgrade-alert` fuse), transferring a **Repo Owner Lease** to block split-brain edits from the old session, and carrying **3–5 line Pinned Guardrails** across both Relay and compaction. Falls back seamlessly to 1-click Copy Handoff when `ConversationService` is unavailable.
10. **Capped Mid-Run Todo Nudge**: Fires strictly 1 compact reminder when edits span `4` distinct business files (Cowan's working-memory chunk limit; single-file iteration never triggers it; configurable via `BABY_AGY_MID_RUN_NUDGE_FILES`, `0` to disable), resetting immediately once `todo.md` is updated.
11. **Zero-Dep Millisecond `syntaxOnEdit`**: Runs instant local syntax checks right after code edits (`JSON.parse` for strict `.json` skipping JSONC configs, `node --check` for `.js`/`.mjs`/`.cjs` skipping legacy `.js` JSX, cross-platform Python AST check for `.py`); collects all failing files per turn without overwrite and injects a 1-shot `[baby-agy:syntax-error]` on the next `PreInvocation` (**0 tokens** when valid).
12. **Zero-Pollution Git `checkpoint` & `rewind`**: Captures tracked + untracked worktree snapshots using a temporary `GIT_INDEX_FILE` + `git write-tree` (never touches `.git/index`, branch history, or `git stash list`). Rewind restores the exact snapshot (preserving `.gitignored` dirs like `node_modules`) after auto-saving a safety backup. Auto-checkpoints on every stage cutover and exposes 1-click **Snapshot / Rewind** in the Sidecar UI.
13. **Unexpected-Stop, Ghost-Stop Auto-Recovery & Milestone Closeout Gate**: Automatically kicks thought-only empty replies (`content: "\n"` with `status: "DONE"` after thousands of thinking tokens) once so silent drops recover without manual prompting; blocks premature `Stop` once if business code changed and either the latest verification failed (excluding POSIX `rg`/`grep`/`diff` exit-1 probes) or `todo.md` was left stale; always allows `continuationActive: true` and user-canceled steps.
14. **Dual-Surface UX**:
    - **Desktop App / IDE**: Native Aux Pane Sidecar (`sidecars/agy/`) with 6 KB gauge, interactive four-state checklist, read-only domain doc preview drawer, 1-click **Snapshot / Rewind** Git checkpoints, 1-click **Handoff** copy (with retrievable transcript index), weekly work ledger + Markdown/review prompt export, untracked local private notes (opt-in agent injection, OFF by default), and on-demand transcript history viewer.
    - **CLI (`agy`)**: Transition-only `user_markdown` cards, `cli/statusline.mjs` HUD, and interactive `cli/watch.mjs` split-pane TUI.
15. **Bilingual `todo.md` Parser**: Native English plugin UI/prompts/docs while remaining backwards-compatible with both English and Chinese `todo.md` headings and router tables.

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
| `BABY_AGY_CONTEXT_WINDOW_TOKENS` | `512000` (auto-calibrated) | Explicit context window override (otherwise self-calibrated per model from passive `CHECKPOINT`s) |
| `BABY_AGY_COMPACT_POLICY` | `smart` | Set `off` (or use Sidecar **Compact** toggle) to disable all >= 80% / heavy-tail compaction guidance |
| `BABY_AGY_SOFT_COMPACT_RATIO` | `0.80` | Natural-stop (`Stop`) decision-band entry requiring `todo.md` sync + Relay / `/compact` |
| `BABY_AGY_FLUSH_RATIO` | `0.95` | Fallback hard-limit ratio when `< 2` positive delta samples exist for heavy-tail buffer |
| `BABY_AGY_RELAY` | `1` (enabled) | Set `0` (or use Sidecar **Relay** toggle) to disable Sidecar same-model Relay & repo write lease |
| `BABY_AGY_MID_RUN_NUDGE_FILES` | `4` (Cowan limit) | Distinct business files edited without updating `todo.md` before firing the 1-shot nudge (`0` disables) |
| `BABY_AGY_BASH_INTERCEPTOR` | `1` (enabled) | Set `0` to disable redirecting standalone `cat`/`head`/`nl`/`sed -n '<range>p'` to `read_file` |
| `BABY_AGY_INTERCEPT_SEARCH` | `0` (disabled) | Set `1` to also intercept standalone `rg`/`grep`/`find` (recommended if `agy-fast` is installed) |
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
node --test
```

---

## License

[MIT](./LICENSE) © 2026 [ninthcj](https://github.com/ninthcj) — free to use, modify, and distribute with attribution (retain the copyright and license notice).
