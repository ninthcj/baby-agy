---
name: baby-agy
description: Bootstrap and maintain a dual-zone todo.md (<=6KB) page table + docs/domains/ architecture docs.
---

# `/baby-agy`

## 1. Bootstrap (when `todo.md` does not exist yet)
1. Call `invoke_subagent` (isolated context) to scan repo architecture, core contracts, verification commands, and archive/legacy paths to isolate. Have it write orthogonal `docs/domains/<domain>.md` files (stable contracts, entrypoints, boundaries only) and return `{domain, trigger, path, boundary}`, `DENY_PATHS`, and `VERIFY_CMD`.
2. Create `<repo>/todo.md` (<= 6144 bytes):

```markdown
# <Project> `todo.md`
<!-- IMMUTABLE ZONE -->
- **DENY_PATHS:** `.archive/, legacy/, docs/plans/archive/`
- **VERIFY_CMD:** `<command>`
## Core Rules
1. 3-layer SSOT: `todo.md` (<=6KB index/ledger) -> `docs/domains/*.md` (current-truth contracts) -> optional `ACTIVE_PLAN` (`docs/plans/<stage>.md` for complex stages, archived into `docs/plans/archive/` on cutover).
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| `<d>` | `<when>` | `docs/domains/<d>.md` | `<repo path prefixes or brace files>` |
## Ledger
- [ ] **S0**: <stage goal>
<!-- OVERWRITE ZONE -->
## S0 (<stage title>)
- **ACTIVE_DOMAINS:** `<d>`
- **ACTIVE_PLAN:** `none`
- **DENY_PATHS:** `<optional stage-only forbidden paths>`
- **VERIFY_CMD:** `<optional stage-specific acceptance command>`
### STAGE_RULES
- <stage-local anti-shortcutting guardrail; append-only within stage, replaced on cutover>
- [ ] `S0.1` <atomic verifiable deliverable>
```

3. Confirm `todo.md` is <= 6 KB, then start the first `- [ ]` item.

## 2. Plan-First Execution & Stage Cutover
1. **Freeze checklist & stage guardrails before coding**: For complex stages, put multi-wave design, subtask specs, and ruled-out `[-]` paths in `docs/plans/<stage>.md` and point `ACTIVE_PLAN` to it so `todo.md` stays <= 5 KB. Put 2–5 short anti-shortcutting caveats in `STAGE_RULES` (plus stage-specific `VERIFY_CMD` / `DENY_PATHS` when needed) and list atomic `[ ]` items in `OVERWRITE ZONE` (1 `[ ]` = 1 verifiable deliverable; never bundle multiple modules into one tick or mark half-done work `[x]`). Within an unfinished stage, `STAGE_RULES`, stage `DENY_PATHS`, and `[ ]` text are append-only (no silent deletion or weakening; dropping an item requires `[-]` + explicit reason; `Ledger` cannot tick `[x]` until all `[ ]`/`[~]` items clear).
2. **Verify & sync**: After code edits, run `VERIFY_CMD`, sync changed contracts to the owned `docs/domains/<d>.md` (and update `ACTIVE_PLAN` if plan changed; for a new domain, create its doc first, then append one row to the tail of `DOMAIN ROUTER`).
3. **Update `todo.md` & isolate old plans**: Mark active work `[~]` (highest `NEXT` priority), explicitly rejected approaches `[-]` (prevents resurrecting dead plans after compaction), and verified items `[x]`. Once all `[ ]`/`[~]` items in the stage are cleared, tick `[ ] -> [x]` + artifact pointer in `Ledger`, move finished `ACTIVE_PLAN` into `docs/plans/archive/` (physically isolated by `DENY_PATHS`), and **replace the entire `OVERWRITE ZONE`** for the next stage.
