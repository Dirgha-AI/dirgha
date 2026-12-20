# AGENTS.md — worktree lanes

The desktop parity surface that groups sessions by worktree ("lanes") and
shows each lane's branch facts and pull request stack.

## Modules

| Path | What lives there |
|---|---|
| `lanesTypes.ts` | Widths/breakpoints, layout helper, record + lane types, failure classification |
| `lanesNormalise.ts` | Defensive record normalisation: path dedupe, branch/base disagreement, PR state/review mapping, http(s) link gate |
| `lanesModel.ts` | `buildLanes` grouping and `orderPullRequestStack` base/head chain ordering |
| `lanePresentation.ts` | Display labels for branch, base source, ahead/behind, PR state and review |
| `lanesClient.ts` | `LanesClient` seam, runtime-backed client, offline/error classification, fail-closed default |
| `lanesWorktreeRpc.ts` | `git/worktree/list` request seam, typed fail-closed parser, unavailable-method classification |
| `LanesPage.tsx` | Page states (loading/ready/offline/error/empty), width attribute, refresh |
| `LaneCard.tsx` | One lane: facts, conflicts, sessions, ordered PR stack |
| `LanesPage.module.css` | Token-only styles; grid keyed off `data-layout` |

## Invariants

1. **The client is injectable.** The view takes a `LanesClient`; the app passes
   `createRuntimeLanesClient(runtime)`, tests pass a fake. No component imports
   a transport directly.
2. **Never invent lane data.** A missing worktree, an unread `git/status`, an
   unknown base, a missing PR link and an unavailable PR source each have their
   own explicit message. `pullRequests: null` means "source unavailable" and
   must never render as an empty stack.
3. **Defensive grouping.** Duplicated branch names and duplicate worktree
   records are flagged, never merged. A PR whose head branch is checked out in
   two worktrees is not attached to either.
4. **Fail closed.** PR links render only for http(s) URLs. Malformed records
   are dropped and counted. A whole-load failure is offline (known transport
   codes) or error; a single status failure only marks that lane unknown.
   `git/worktree/list` is the primary worktree source (worktrees without
   sessions still get a lane); only an unavailable method falls back to
   session-derived grouping and the view states `worktreeSource: "sessions"`
   honestly.
5. **Read-only unless the protocol grows a write.** Switching lanes opens a
   session; opening a PR is a link. Stack reordering is not implemented because
   the app server has no such method — say so, do not fake it.
6. **Widths.** `laneLayoutAt` and the CSS `data-layout` grid share the
   breakpoints in `lanesTypes.ts`; tests cover 320/768/1440.
7. **Keep modules under 400 lines.** Append tests next to the module they
   cover (`*.test.ts(x)`), run `npx vitest run src/features/lanes`, then
   `npx tsc --noEmit -p tsconfig.json`.
