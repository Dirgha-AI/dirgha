# Desktop PR merge-order plan

Lane: L5 (desktop evidence only). Worktree: `avatars-w3-integration` on branch `desktop/wave-1`.
Repo: `Dirgha-AI/dirgha`. Data collected 2026-12-20 via `gh` read-only calls + `git fetch origin`
(no mutating git, no pushes). Local `origin/main` tip at collection time: `e5d34626`.

Evidence dumps: `files/PR-<n>.txt` (changed paths), `files/wave-1.txt` (wave-1 vs main).

---

## 1. Headline: four of the six PRs are already merged

All six PRs were requested as "open". **Four are already MERGED into `origin/main` by squash.**
Their head commits are absent from the local object store and their `headRefOid` is *not* an
ancestor of `origin/main` — this is the squash-merge signature, not an unmerged state. Ancestry
tests would report a false negative here; containment was proven by merge-commit + squash subject.

```
$ git log origin/main --oneline | Select-String '\(#(264|263|262|261|248|168)\)'
7c227922 feat(desktop): emit run outcomes into the notification inbox (#262)
6761a105 test(desktop): add end-to-end journeys across merged features (#261)
64ed5f2f feat(app-server): worktree list, editor settings and telemetry consent RPCs (#248)
68af0e3d feat(desktop): hydrate new windows from their persisted target (#264)
```

**This reduces the actual merge-job to two PRs: #263 and #168.** Both are `DIRTY`/`CONFLICTING`.

---

## 2. Per-PR table

| PR | Title (short) | State | Base | Merge state | Files | +/− | Head contained in `origin/main` | Merge commit |
|----|---------------|-------|------|-------------|-------|-----|-------------------------------|--------------|
| **#264** | window target hydration | **MERGED** | main | — | 23 | +1556/−26 | **yes** (squash `68af0e3d`) | `68af0e3d` |
| **#263** | lanes + telemetry RPC wiring | OPEN | main | **DIRTY / CONFLICTING** | 41 | +3812/−724 | no (3 commits ahead, 32 behind) | none |
| **#262** | inbox run events | **MERGED** | main | — | 12 | +849/−0 | **yes** (squash `7c227922`) | `7c227922` |
| **#261** | feature journeys e2e | **MERGED** | main | — | 8 | +1608/−0 | **yes** (squash `6761a105`) | `6761a105` |
| **#248** | app-server RPCs (worktree/editor/telemetry) | **MERGED** | main | — | 17 | +1534/−58 | **yes** (squash `64ed5f2f`) | `64ed5f2f` |
| **#168** | keybinding editor D4 | OPEN | main | **DIRTY / CONFLICTING** | 18 | +1357/−31 | no (1 commit ahead, 151 behind) | none |

Merged-PR file presence confirmed directly on main: `desktop/src/app/window/targetHydration.ts`,
`desktop/src/features/windows/useWindowTargetHydration.ts`,
`desktop/src/features/notifications/inbox/inboxSignals.ts`,
`desktop/src/e2e/lanesJourney.test.tsx`, `app_server/worktree_list.py`,
`app_server/telemetry_consent.py`, `app_server/editor_settings.py` — all **PRESENT in main**.

### CI status (`statusCheckRollup`)

| PR | Rust kernel (3 OS) | TS CLI (u/mac) | Desktop (u) | DOM journeys | Linux Tauri | Offline eval | Receipt conformance | Lokahi |
|----|--------------------|----------------|-------------|--------------|-------------|--------------|---------------------|--------|
| #264 (merged) | PASS | **FAIL** | **FAIL** | **FAIL** | **FAIL** | **FAIL** | PASS | PASS |
| #263 (open) | PASS | **FAIL** | **FAIL** | **FAIL** | **FAIL** | **FAIL** | PASS | PASS |
| #262 (merged) | PASS | **FAIL** | **FAIL** | PASS | **FAIL** | **FAIL** | PASS | PASS |
| #261 (merged) | PASS | **FAIL** | **FAIL** | **FAIL** | **FAIL** | **FAIL** | PASS | PASS |
| #248 (merged) | PASS | **FAIL** | **FAIL** | **FAIL** | **FAIL** | **FAIL** | PASS | PASS |
| #168 (open) | PASS | **PASS** | **FAIL** | — (not run) | PASS | PASS | PASS | PASS |

**Read the CI column carefully.** The identical failure set (TS CLI ×2, Desktop, DOM journeys,
Linux Tauri, Offline eval) appears on PRs that were merged anyway, including one merged *after*
the others (#262, DOM journeys PASS there). These checks are therefore **not a reliable gate and
not PR-specific** — they are red on base. The one signal worth acting on is that **#168 has the
strongest checks of the six** (every suite green except `Desktop (ubuntu-latest)`), while **#263
carries the same red suite as main**.

---

## 3. Supersession findings — what to close instead of merge

### #263 — **partially superseded; must be rebased, not merged as-is**

#263 was branched off #248's branch and *merged the #248 head* before wiring (its own description
says so). #248 has since landed on main by squash. Byte-level comparison proves most of #263's
app_server payload is already on main:

```
IDENTICAL  app_server/editor_settings.py
IDENTICAL  app_server/telemetry_consent.py
IDENTICAL  app_server/worktree_list.py
IDENTICAL  app_server/test_worktree_list.py
IDENTICAL  app_server/test_editor_settings.py
IDENTICAL  app_server/test_telemetry_consent.py
DIFFERS    app_server/server.py
DIFFERS    protocol/app-server.schema.json
DIFFERS    desktop/src/generated/app-server.ts
```

**17 of 41 files overlap #248.** The merged content is duplicated in #263's diff, which is exactly
why GitHub reports `CONFLICTING` — the schema/generated/server hunks rebase onto text that already
contains their sibling. **Do not merge #263 as-is** (it would carry a redundant merge commit and
re-apply landed files). **Rebase onto `origin/main` and drop the already-landed files**; the
genuine net-new payload is:

- `desktop/src/features/lanes/*` (worktree RPC seam, fail-closed parser, `worktreeSource`)
- `desktop/src/features/telemetry/telemetryConsentRpc.ts`, `telemetryClient.ts` (consent off localStorage)
- `desktop/src/desktopMain.tsx`, `App.tsx`, `settings/*`, `TelemetryConsentPrompt.tsx`
- the `server.py` / `app-server.schema.json` / `generated/app-server.ts` deltas on top of main

#263's own "Remains" section confirms this: *"#248 must merge before (or with) this PR; the merge
commit here becomes redundant once #248 lands on main."* That condition is now met.

### #168 — **not contained, but competes with #246 already on main**

D4's files are genuinely absent from main (`features/keybindings/keybindings.ts`,
`features/settings/sections/KeyboardSection.tsx`, `app_server/test_settings_keybindings.py` — all
ABSENT), so it is **not** superseded by content. But main already carries a *parallel* keybinding
implementation from **#246 "feat(desktop): keybinding remap UI and unified settings schema"**:

- `desktop/src/app/settings/keybindings.ts` — PRESENT in main
- `desktop/src/app/settings/chords.ts` — PRESENT in main
- `desktop/src/features/settings/sections/KeybindingsSection.tsx` (+ `.module.css`, `.test.tsx`) — PRESENT in main
- `desktop/src/features/settings/sections/InlineChatKeybindingCard.tsx` — PRESENT in main

So the repo would end up with **two keybinding registries and two settings sections** (`KeybindingsSection`
vs D4's `KeyboardSection`). **Flag for a decision before merge: either make D4 an extension of #246's
registry, or close #168 as superseded by #246.** Its own "Remains" even names the unification as
outstanding ("optional D3 palette-registry unification via shared action.*/view.* ids").

---

## 4. Conflict matrix

### Open PRs vs `origin/main` (files changed on main since the merge-base ∩ PR files)

| PR | Merge-base | Behind main | PR files | Main files changed since MB | Shared (conflict candidates) |
|----|-----------|-------------|----------|------------------------------|------------------------------|
| **#263** | `33383912` | 32 commits | 41 | 510 | **20** |
| **#168** | `f677b1cf` | **151 commits** | 18 | 1941 | **11** |

**#263 shared with main (20):** `CHANGELOG.md`, `app_server/_upstream/PROVENANCE.json`,
`app_server/_upstream/core/application/settings_service.py`, `app_server/_upstream/core/config.py`,
`app_server/editor_settings.py`, `app_server/server.py`, `app_server/telemetry_consent.py`,
`app_server/test_editor_settings.py`, `app_server/test_inventory.py`,
`app_server/test_telemetry_consent.py`, `app_server/test_worktree_list.py`, `app_server/upstream.py`,
`app_server/worktree_list.py`, `desktop/src/App.tsx`,
`desktop/src/features/settings/SettingsDialog.tsx`,
`desktop/src/features/settings/settingsSections.tsx`, `desktop/src/generated/app-server.ts`,
`desktop/src/rpc/contract-inventory.test.ts`, `docs/PROTOCOL.md`, `protocol/app-server.schema.json`

**#168 shared with main (11):** `CHANGELOG.md`,
`app_server/_upstream/core/application/settings_service.py`, `desktop/README.md`,
`desktop/src/App.test.tsx`, `desktop/src/App.tsx`, `desktop/src/app/i18n.ts`,
`desktop/src/features/navigation/DesktopSidebar.tsx`,
`desktop/src/features/settings/SettingsDialog.test.tsx`,
`desktop/src/features/settings/settingsSections.tsx`, `desktop/src/generated/app-server.ts`,
`protocol/app-server.schema.json`

### Pairwise PR-vs-PR overlap

| Pair | Shared | Files |
|------|--------|-------|
| **#263 ↔ #248** (merged) | **17** | whole app_server RPC set + schema + generated + PROTOCOL.md — *the blocker* |
| **#168 ↔ #263** | 6 | `CHANGELOG.md`, `settings_service.py`, `App.tsx`, `settingsSections.tsx`, `generated/app-server.ts`, `app-server.schema.json` |
| #168 ↔ #248 (merged) | 4 | `CHANGELOG.md`, `settings_service.py`, `generated/app-server.ts`, `app-server.schema.json` |
| #168 ↔ #264 (merged) | 2 | `CHANGELOG.md`, `App.tsx` |
| #263 ↔ #264 (merged) | 2 | `CHANGELOG.md`, `App.tsx` |
| #262 ↔ #264 / #263 | 2 / 2 | `CHANGELOG.md`, `App.tsx` |
| #168 ↔ #262 (merged) | 2 | `CHANGELOG.md`, `App.tsx` |
| #261 / #248 vs everything | 1 | `CHANGELOG.md` only |

The **contract files are the real serialisation point**: `protocol/app-server.schema.json`,
`desktop/src/generated/app-server.ts` and `settingsSections.tsx` are touched by #248 (landed), #263
and #168. Whatever merges second must regenerate, not hand-merge, those three.

### vs `desktop/wave-1` (pushed branch, 5 commits ahead of `origin/main`, **not merged**)

| PR | Shared with wave-1 | Files |
|----|--------------------|-------|
| #263 | 1 | `CHANGELOG.md` |
| #168 | 2 | `CHANGELOG.md`, `desktop/src/features/navigation/DesktopSidebar.tsx` |

Code overlap with wave-1 is **minimal** (CHANGELOG only for #263; one real file for #168). But
wave-1's commit `5882f951` ("green typecheck wave — … keybindings search …") and `985c9215` (wave 2)
mean **wave-1 likely resolves the exact `tsc` errors #263 lists as pre-existing**
(`SidePane.tsx confirmAction`, `ChangesPanel.test.tsx activeTab`,
`openInNewWindow.test.tsx openHandoff`). #263's typecheck claim is therefore stale relative to
wave-1, and #168's `DesktopSidebar.tsx` edit will collide with wave-1's sidebar work.

---

## 5. Recommended merge order

Now that four PRs are landed, the order collapses to:

1. **Land `desktop/wave-1` first (5 commits) — it is the current base of truth.**
   140 files, green-typecheck wave included. Nothing else should be rebased before this, because
   #263's three known `tsc` errors and #168's `DesktopSidebar.tsx` edit are both addressed there.
   *Blocker-adjacent: confirm with Salik — this is a push/merge gate, not an engineering call.*

2. **#263 — rebase onto post-wave-1 main, drop the 17 already-landed #248 files, then merge.**
   Oldest-first among the two genuinely open PRs (created 10:31 vs #168's 19 Dec 20:25 — see note
   below), but more importantly it is the **contract producer**: it owns the `worktree/list` and
   `telemetry/consent` RPC wiring. #168 only *consumes* the protocol surface, so #263 must land first.

3. **#168 — only after a supersession decision against #246.**
   Rebase onto post-#263 main; expect to regenerate `protocol/app-server.schema.json` and
   `desktop/src/generated/app-server.ts`; resolve `settingsSections.tsx` against #263's version.
   If the decision is "extend #246's registry instead", **close #168** and file the delta as a
   follow-up — that is cheaper than reconciling two keybinding systems.

**Oldest-first caveat:** by `createdAt`, #168 (19 Dec 20:25) predates #263 (20 Dec 10:31) by a day,
so a strict oldest-first rule would put #168 first. **Do not do that.** #168 has drifted 151 commits
behind main and depends on a protocol surface #263 is still landing. Order by *dependency*, not age;
the only ordering constraint that matters is #263 → #168.

### #263 → #168 dependency chain (why this order is forced)

```
#248 (landed, schema + app_server RPCs)
  └─ #263  (wires lanes + telemetry consent to those RPCs; regenerates schema/generated types)
       └─ #168 (keybinding editor; also regenerates schema/generated types + settingsSections)
```
Each layer rewrites the same three contract files. Merging #168 first guarantees #263 must redo
its schema union a second time.

---

## 6. Per-PR verify commands (as named in each description)

### #263 — lanes + telemetry RPC wiring
```bash
# primary: lanes + telemetry suites (claimed 17 files, 133 tests)
cd desktop && npx vitest run --maxWorkers=1 src/features/lanes src/features/telemetry

# protocol + inventory gates
node desktop/scripts/generate-protocol.mjs --check
python3 app_server/inventory_methods.py --check      # declared=126 called=85 implemented=26

# python RPC suites (claimed 40 passed, 1 skipped — the optional mcp skip)
python3 -m pytest app_server/test_worktree_list.py app_server/test_telemetry_consent.py \
  app_server/test_editor_settings.py app_server/test_inventory.py -q

# typecheck (claimed 3 pre-existing errors only; re-baseline after wave-1 lands)
cd desktop && npx tsc --noEmit -p tsconfig.json
```

### #168 — keybinding editor D4
```bash
# per description: keybindings + KeyboardSection 13, SettingsDialog 11, App remapped shortcut 1, CommandPalette 7
cd desktop && npx vitest run --maxWorkers=1 \
  src/features/keybindings src/features/settings/sections/KeyboardSection.test.tsx \
  src/features/settings/SettingsDialog.test.tsx src/App.test.tsx \
  src/features/navigation/CommandPalette

cd desktop && npx tsc --noEmit -p tsconfig.json
python3 -m pytest app_server/test_settings_keybindings.py -q
```

### Already-merged PRs (for the record — no action, kept green as regression baselines)
```bash
# #264 window target hydration
cd desktop && npx vitest run src/app/window src/features/windows src/features/inspector
# #262 inbox run events
cd desktop && npx vitest run src/features/notifications/inbox
# #261 feature journeys e2e
cd desktop && npx vitest run src/e2e
# #248 app-server RPCs
python3 -m pytest app_server/test_worktree_list.py app_server/test_telemetry_consent.py \
  app_server/test_editor_settings.py -q
```

---

## 7. Blockers

| # | Blocker | Affects | Why it stops a merge | Resolution |
|---|---------|---------|----------------------|------------|
| **B1** | **#263 duplicates 17 already-landed #248 files** | #263 | `CONFLICTING`; would re-apply files identical to main and carry a redundant merge commit | Rebase on post-wave-1 main, drop the 6 IDENTICAL files + their tests; keep only net-new wiring + the 3 differing contract files |
| **B2** | **#168 competes with #246's keybinding system (already on main)** | #168 | Would ship two registries (`app/settings/keybindings.ts` and `features/keybindings/keybindings.ts`) and two settings sections (`KeybindingsSection` vs `KeyboardSection`) | **Decision needed from Salik**: extend #246's registry, or close #168 as superseded |
| **B3** | **#168 has drifted 151 commits** | #168 | 11 shared files, incl. contract files and `DesktopSidebar.tsx`; near-certain textual conflict | Rebase after #263 lands, then regenerate schema + generated types |
| **B4** | **Contract files are a 3-way serialisation point** | #263, #168 | `protocol/app-server.schema.json`, `desktop/src/generated/app-server.ts`, `settingsSections.tsx` are touched by #248 (landed), #263 and #168 | Never hand-merge: rebase, then run `generate-protocol.mjs` and `inventory_methods.py --check` as the gate |
| **B5** | **`Desktop (ubuntu-latest)` is red on all six PRs** | both open PRs | A permanently-failing required check can never gate; if branch protection requires it, **no PR can merge** | Establish whether it is required; the check is red on merged base too, so treat as infra debt, not a PR defect |
| **B6** | **`desktop/wave-1` is 5 commits ahead of main and unmerged** | #263, #168 | Both PRs must rebase onto whatever wave-1 becomes; #168 touches `DesktopSidebar.tsx` which wave-1 also changed | Land wave-1 first (needs Salik's push/merge approval), then rebase both |
| **B7** | **#263's typecheck claim is stale** | #263 | Description cites 3 pre-existing `tsc` errors (`SidePane confirmAction`, `ChangesPanel activeTab`, `openInNewWindow openHandoff`) that wave-1's green-typecheck commit (`5882f951`) likely fixes | Re-run `tsc --noEmit` after rebase; do not cite the old baseline |
| **B8** | **No branch protection signal collected** | all | `mergeable`/`mergeStateStatus` returned `UNKNOWN` on merged PRs (normal post-merge) but branch-protection rules were not queried | Needs `gh api repos/Dirgha-AI/dirgha/branches/main/protection` — not collected this pass (read-only, safe to run) |
| **B9** | **Push/publish gate** | all | Standing rule: no push, PR creation, or merge without Salik's explicit per-instance permission | Orchestrator must obtain approval before any rebase-and-force-push on the PR branches |

### Summary of actions the orchestrator can take now vs. must escalate

**Can proceed (no approval):** rebase #263 locally onto post-wave-1 main, drop landed files, run its
four verify commands, confirm the net-new diff. Same for #168's rebase in a scratch worktree.

**Must escalate to Salik:** merging `desktop/wave-1`; force-pushing rebased #263/#168 branches;
the #168-vs-#246 supersession decision; whether `Desktop (ubuntu-latest)` is a required check.
