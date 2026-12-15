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
- **DENY_PATHS:** `.archive/, legacy/`
- **VERIFY_CMD:** `<command>`
## Core Rules
1. Read only `todo.md` and `ACTIVE_DOMAINS`; offload details to `docs/domains/`.
## DOMAIN ROUTER
| Domain | Trigger | Path | Boundary |
| :--- | :--- | :--- | :--- |
| `<d>` | `<when>` | `docs/domains/<d>.md` | `<scope>` |
## Ledger
- [ ] **S0**: <stage goal>
<!-- OVERWRITE ZONE -->
## S0 (<stage title>)
- **ACTIVE_DOMAINS:** `<d>`
- [ ] `S0.1` <atomic verifiable deliverable>
```

3. Confirm `todo.md` is <= 6 KB, then start the first `- [ ]` item.

## 2. Plan-First Execution & Stage Cutover
1. **Freeze checklist before coding**: Before writing business code or entering a new wave, archive settled contracts into `docs/domains/<d>.md` and list atomic `[ ]` items in `OVERWRITE ZONE` (1 `[ ]` = 1 verifiable deliverable; never bundle multiple modules into one tick or mark half-done work `[x]`). Keep `todo.md` <= 5 KB to leave headroom.
2. **Verify & archive**: After code edits, run `VERIFY_CMD`, record new contracts/pitfalls in `docs/domains/<d>.md` (for a new domain, create its doc first, then append one row to the tail of `DOMAIN ROUTER`).
3. **Update `todo.md`**: Mark active work `[~]` (highest `NEXT` priority), explicitly rejected approaches `[-]` (prevents resurrecting dead plans after compaction), and verified items `[x]`. Once all `[ ]`/`[~]` items in the stage are cleared, tick `[ ] -> [x]` + artifact pointer in `Ledger` and **replace the entire `OVERWRITE ZONE`** for the next stage.
