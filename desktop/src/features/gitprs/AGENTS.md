# Git panel

The desktop `gitprs` feature renders one workspace's Git state — branches,
working-tree status, and pull requests — over the app-server RPC contract.

## Files

- `client.ts` — `GitWorkspaceClient` interface plus `AppServerGitClient`, the
  production adapter over `ClientRuntime` (`git/status`, `git/branch/list`,
  `git/branch/checkout`, `git/pull-request/list`, `git/pull-request/files`).
  Also `isGitUnavailable` / `gitErrorMessage`, the fail-closed vocabulary.
- `useGitWorkspace.ts` — the state machine: `loading`, `ready`, `unavailable`
  (and a derived `empty`). Never fabricates a list.
- `GitPanel.tsx` — the view: refresh, checkout, open-in-browser, changed files.
- `GitPanel.module.css` — styles; responsive across narrow and wide panes.

## Rules

- The panel depends only on `GitWorkspaceClient`; tests inject a fake. The
  real client is built by `useGitPanelClient(runtime, threadId)`.
- "Git unavailable" (offline / no repo / no remote / disconnected server) is a
  distinct state with a Retry button — never an empty list pretending to be a
  real answer.
- Pull requests are read from the repository's GitHub `origin` remote. When
  that remote (or its read) is absent, the panel says
  "Pull requests unavailable: …" while still showing branches and status.
- Keep each module under 400 lines. No secrets: the GitHub token, when set, is
  resolved server-side (`GITHUB_TOKEN` / `GH_TOKEN` / `gh`); the panel never
  sees or sends a credential.