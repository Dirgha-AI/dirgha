# Desktop worktree lanes and stacked-PR view

Status: parity surface, read-only for stack order.

## What it is

`Worktree lanes` is a desktop destination that groups sessions by the worktree
they run in. Each lane states the branch, base and ahead/behind facts a source
reported, lists its sessions, and shows that branch's pull request stack from
bottom (nearest the base) to top with each PR's state and review state.

The lane also acts as the navigation surface: `Switch lane` opens the lane's
most recently updated session in the threads view. A PR link opens the reported
http(s) URL in the default browser.

## Sources and the injectable client

The view depends on one interface, `LanesClient.load(): Promise<LaneLoadResult>`.
The app passes `createRuntimeLanesClient(runtime)`; tests pass a fake.

The runtime client reads:

- sessions from `thread/list` (`includeArchived: false`, limit 500);
- one `git/status` read per worktree, using that worktree's first session as
  the thread scope, for `branch`, `ahead`, `behind` and `detached`.

`git/status` reports an upstream, not a stack base, so the client leaves `base`
null instead of guessing. The view then shows the bottom PR's `baseRef` and
names it "(from the stack)", or says `Unknown`.

This protocol build has no pull request method and no worktree-list method.
The client therefore reports `pullRequests: null`, which means "the source
cannot report pull requests", not "there are none". The lane states that
plainly. Stack order is read-only because there is no reorder method to call;
the view says so and exposes no reorder controls.

## Honest states

| State | What the view says |
|---|---|
| Loading | "Reading worktree lanes…" |
| Empty | "No sessions yet" with what will appear |
| Offline | The app server is offline, with Retry; classified from known transport codes |
| Error | "Could not read lanes" with the source message, separate from offline |
| PR source unavailable | "Pull request data is unavailable from this host…" |
| Empty stack | "No pull requests reported for this branch." |
| Missing worktree | The session's lane exists; branch/base/ahead/behind are unknown |
| Unread git status | That lane only says its branch facts are unknown |
| Unattached session | Runs in the project checkout, not a worktree |
| Duplicate branch | Both lanes stay separate; a conflict is stated |
| Ambiguous PR branch | The PR is not attached to either worktree; a conflict is stated |
| Unorderable stack | Unreachable PRs are listed deterministically and the order is marked incomplete |
| Malformed records | Dropped and counted; never rendered as fact |

PR links render only for `http:`/`https:` URLs.

## Widths

The page carries `data-layout` from the same breakpoints as the CSS grid:
compact at 320, medium at 768, wide at 1440. All lane facts, the switch control
and PR links stay in the DOM at every width.

## Verification

- `cd desktop && npx vitest run src/features/lanes` — 33 tests across the model,
  the runtime client and the page: grouping, downstack ordering, review state,
  duplicate branches/worktree records, missing worktrees, empty/offline/error,
  320/768/1440 widths, switch action, link gating.
- `cd desktop && npx tsc --noEmit -p tsconfig.json`.

## Remains

- A `git/worktree/list` (or lanes) protocol method would let lanes exist without
  a session and remove the "missing worktree" fallback.
- A pull request source (control plane or GitHub adapter) would fill the stack;
  it must report `baseRef`/`headRef`, state and review state to keep ordering
  honest.
- Stack reordering/restacking stays read-only until the app server exposes a
  write method with an audit trail. The view is structured for it (one ordered
  stack per lane) but deliberately has no optimistic local reorder.
- Screenshot/visual proof at the three widths needs a real browser or Electron
  harness; jsdom proves breakpoint decisions and DOM presence only.
