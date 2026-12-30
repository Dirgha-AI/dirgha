# Native work items (`dirgha work`)

<!-- evidence: src/work/__tests__/linear-like.test.ts src/work/__tests__/jira-provider.test.ts src/cli/subcommands/__tests__/work-linear.test.ts src/cli/subcommands/__tests__/work-jira.test.ts -->

Dirgha's work layer is a local-first, Linear-like tracker that lives in the
repository under `.dirgha/work/`. It needs no external service and adds no
dependencies: the CLI and the agent loop run on Node built-ins and the
existing TypeScript stack.

## Linear capability gap list

| Linear capability | Before | Now |
|---|---|---|
| Issues (title, description, status, priority, assignee, labels, project, team, comments) | Yes (`WorkItem` + local provider) | Yes, plus `estimate`, `createdAt`, `completedAt` |
| Workflow states | 7 canonical states (`triage` → `canceled`) | Same 7 states, board columns and status shortcuts; custom per-team state names are not implemented |
| Cycles / sprints | Missing | `work cycle create/list/current/show/close/add`, `--cycle` on items, cycle filter |
| Projects | String field only | `work project create/list/show/update` with lead, status, target date and progress |
| Labels | String array | String array with add/remove/replace flags and label filters; no colour registry |
| Priorities | 0–4 field | 0–4 with validation, sorting and filtering |
| Assignees | String field | String field with filtering; no user registry or permissions |
| Relations | Missing | `blocks`, `blocked_by`, `related`, `duplicate` with inverse links and `work relate --remove` |
| Sub-items | Missing | `parent` field, `work new --parent`, `work update --parent`, cycle prevention, sub-item list in `show` |
| Comments | Yes | Yes, with author and timestamp, plus activity entries |
| Activity | Missing | Append-only `.dirgha/work/activity.jsonl`, `work activity [<id>]` |
| Search / filter / sort | Status + limit only | `--query`, `--label`, `--assignee`, `--priority`, `--project`, `--cycle`, `--team`, `--parent`, `--sort`, `--order`, `--limit` |
| Saved views | Missing | `work view save/list/show/run/delete`, `work list --view <name>` |
| Local board view | Missing | `work board` (columns by status, ANSI colour on a TTY, `--json`) |
| Keyboard-first TUI | Missing | `work tui` / `work board --tui`: `j/k`, `h/l`, `g/G`, `Enter`, `s` or `1–7`, `c`, `/`, `r`, `?`, `q` |
| Agent loop (pick → start → link PR → comment → close) | `start`/`link`/`comment` only | `work agent` and `createWorkItemAgentHandler` |
| Multi-user auth, real-time sync, notifications, attachments, mobile/desktop UI | Missing | Out of scope for the local-first layer; git provides sync and review |

## Data files

Everything is plain JSON/JSONL under `.dirgha/work/` and can be reviewed,
diffed and committed:

- `items.json` — `{ "version": 1, "items": [...] }` (backward compatible)
- `cycles.json` — `{ "version": 1, "cycles": [...] }`
- `projects.json` — `{ "version": 1, "projects": [...] }`
- `views.json` — `{ "version": 1, "views": [...] }`
- `activity.jsonl` — one activity entry per line
- `plans/<item>.json` — plan artifacts written by `work start` / `work agent`

## Commands

```bash
dirgha work new --title "Fix parser" --label bug --priority 1 --assignee salik \
  --project Parser --cycle "Sprint 1" --estimate 3
dirgha work list --query parser --label bug --sort priority --order asc
dirgha work update local-1 --status in_progress --add-label urgent --message "picked up"
dirgha work relate local-1 blocks local-2
dirgha work cycle create --name "Sprint 1" --start 2026-12-20 --end 2027-01-02
dirgha work project create --name Parser --lead salik --status started
dirgha work view save "Salik bugs" --label bug --assignee salik --sort priority
dirgha work view run "Salik bugs"
dirgha work board
dirgha work tui
dirgha work next
dirgha work agent --command "dirgha run ..." --apply
dirgha work close local-1 --message "shipped"
```

`start`, `link` and `agent` are dry-run by default; pass `--apply` to write.

## Jira issue provider

The `jira` provider synchronizes work items through Jira Cloud REST v3 using
Basic authentication (account email + API token). It implements the neutral
`WorkItemProvider` contract: list, get, create, update, status transition and
comment. Jira issue keys remain stable externally and are represented as
`jira:<KEY>` inside Dirgha, for example `jira:ENG-42`.

```bash
export DIRGHA_JIRA_BASE_URL="https://example.atlassian.net"
export DIRGHA_JIRA_EMAIL="agent@example.com"
export DIRGHA_JIRA_API_TOKEN="<api-token>"
export DIRGHA_JIRA_PROJECT="ENG"  # optional default project key

dirgha work list --provider jira --project ENG --label integration
dirgha work list --provider jira --dry-run --json  # no credentials or request needed
dirgha work show jira:ENG-42
dirgha work new --provider jira --project ENG --title "Fix issue sync" \
  --description "Acceptance criteria:\n- [ ] REST tests pass" --priority 2
dirgha work update jira:ENG-42 --status in_review --message "PR opened"
dirgha work comment jira:ENG-42 --message "Verification complete"
```

`JIRA_BASE_URL`, `JIRA_EMAIL` and `JIRA_API_TOKEN` are accepted as aliases.
`--base-url` and `--email` override the URL and account for one invocation;
the API token is read only from the environment and is never printed by
`work providers`. Jira connections use Dirgha's SSRF-protected `safeFetch`
path when not using an injected test transport.

Jira descriptions are converted between Atlassian Document Format and plain
text; text is retained but rich-text styling is not round-tripped. Jira status
categories map to the neutral workflow, with recognizable triage, backlog,
review and canceled names preserved. Status changes use the issue's available
workflow transitions and fail with the available names if no transition fits.
Projects are Jira project keys (numeric project ids are also accepted).
Assignees are Jira account ids. New issues use the `Task` issue type; parent/subtask
creation is not silently approximated. Raw JQL and client-side sorting are available
on the provider's `list` method. The CLI caps Jira list requests at 500 issues;
sorting considers that bounded candidate set before applying `--limit`. Use a
smaller `--limit` or a more selective filter when needed. Jira base URLs must
use HTTPS.

Cycle, estimate, repository, project/team move and parent assignment
mutations are currently rejected explicitly rather than silently ignored.
Local projects, cycles and saved views do not become Jira objects. Other
provider-neutral issue → PR commands, including `start`, `link`, `submit` and
`close`, use the same Jira update/comment adapter.

## Agent loop and the Linear Agent bridge

`work agent` picks the next ready item (or uses the id given), writes the
plan, creates the branch, moves the item to `in_progress`, runs the command
with `DIRGHA_WORK_ITEM_*` environment variables, links a GitHub PR URL found
in stdout (moving the item to `in_review`), comments the summary and closes
the item as `done`. A non-zero exit comments the failure and leaves the item
in progress.

`createWorkItemAgentHandler` returns an `onSession`-shaped function
(`context -> { summary, prUrl? }`) that resolves the local item named by
`context.issue.identifier` and runs the same loop. It is dry-run by default
(`apply: true` to execute), refuses an unknown identifier unless
`pickFallback: true`, and only picks the next ready item when the session has
no identifier. The Linear Agent webhook receiver can pass it directly as
`onSession`, so agent sessions operate on Dirgha's own work items rather than
depending on Linear.

## Autonomous loop

`dirgha loop` builds on these work items to dispatch, review and auto-merge PRs; see [autonomous-loop.md](autonomous-loop.md).

## Licence note

No external tracker is a dependency and no third-party code was copied. The
work layer is Apache-2.0 like the rest of Dirgha; Linear compatibility is
protocol-level only (field names and status conventions), and any future
reuse of MIT/Apache-2.0 code would be attributed in `THIRD_PARTY_NOTICES.md`,
while AGPL/GPL/EPL/MPL projects would stay API-only.
