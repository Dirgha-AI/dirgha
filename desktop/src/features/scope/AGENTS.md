# Scope selector (`features/scope`)

The desktop shell's organization → project → workspace switcher, shown in the
sidebar under the brand row (DESK-03).

## What is real, and what is not

Only two of the three levels exist server-side today. Do not fake the missing
one:

| Level | Source | Honest when absent |
|---|---|---|
| Organization | The control-plane account from `/api/v1/auth/me`. There is no organization entity in the control plane yet, so the account *is* the organization. | "Local" — no account, no organization. |
| Project | The local project list from the app-server, passed in by `DesktopSidebar`. | "No project is open." |
| Workspace | `/api/v1/workspaces` memberships (read through `/api/v1/auth/me`). | Offline/unconfigured copy naming the phase; never a placeholder workspace. |

If the control plane grows organizations or projects, extend `scopeClient.ts`
and the `ScopeSnapshot` shape; keep the phase union exhaustive so the UI cannot
silently render a half-filled hierarchy.

## Modules

- `scopeContract.ts` — types, sanitising stored selections, the trigger summary.
- `scopeSettings.ts` — the machine-local settings store, keyed per workspace.
- `scopeWorkspaceStore.ts` — writes a workspace choice through the existing
  control-plane connection so every surface sees the same workspace.
- `scopeClient.ts` — the injectable `ScopeClient`; the default implementation
  calls the existing control-plane endpoints.
- `useScopeCatalog.ts` — one read per mount/refresh, with a named phase.
- `useScopeSelection.ts` — selection state, per-workspace restore, writes on
  choice only.
- `ScopeSelector.tsx` / `ScopeLevelList.tsx` / `ScopeSelector.module.css` — UI,
  roving-focus lists, responsive layout (wide columns, compact stack).
- `scopeLabels.ts` — every user-facing string and the phase notices.

## Rules

- **Fail closed and say so.** A failed read leaves organization and workspace
  empty and states the phase; it never invents a workspace or organisation.
- **Persist per workspace.** `saveScopeFor(workspaceId, selection)` is the only
  write path. Keying by the workspace id means returning to a workspace returns
  to its project.
- **No network in tests.** Tests inject a `ScopeClient` and a memory storage;
  the production client is exercised with a fake identity source.
- **Keyboard is the first input.** Trigger opens with Enter/Space; inside,
  Up/Down move, Left/Right change level, Home/End jump, Enter chooses, Escape
  closes onto the trigger.
- **Keep modules under 400 lines.** UI, rules, copy and storage are separate on
  purpose; add a module rather than growing `ScopeSelector.tsx`.
- **Licence.** Apache-2.0, matching the repository. Icons come from
  `lucide-react` (ISC), already a desktop dependency.
