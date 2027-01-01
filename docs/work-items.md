# Native work items (`dirgha work`)

<!-- evidence: src/work/__tests__/linear-like.test.ts src/cli/subcommands/__tests__/work-linear.test.ts src/work/__tests__/metrics.test.ts src/cli/subcommands/__tests__/work-metrics.test.ts src/work/__tests__/github-sync.test.ts src/cli/subcommands/__tests__/work-sync.test.ts -->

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
dirgha work metrics --since 2026-12-01 --json
dirgha work metrics --receipts ./receipts --receipts ./review.json --json
dirgha work agent --command "dirgha run ..." --apply
dirgha work close local-1 --message "shipped"
```

`start`, `link`, `agent` and `sync` are dry-run by default; pass `--apply` to write.

## Triage queue and responsibility

Read the tracker-reported triage queue with `dirgha work list --status triage`.
Use `--provider linear` to read the external tracker or the default `local`
provider for local work. Optional filters such as `--assignee`, `--team`, and
`--project` narrow the same queue. Human-readable rows include the assignee as
`@name` (or `@unassigned`); JSON retains the complete `assignee` field.

The source work-item provider remains the authority for the issue's status and
responsibility. The displayed assignee describes that provider's record; it is
not a user registry, authorization grant, or locally claimed triage role.
Dirgha does not pull triage rules, automatic assignment, or duplicate detection
into this queue.

A triage decision records the proposed action, decision, reason code, rationale,
and actor in a signed receipt, not an execution or ownership change. It does
not move the item out of `triage` or assign it to the actor. The work-item
owner tracks and completes any resulting responsibility change in the tracker
through its normal integration workflow.

```bash
dirgha work decide local:local-1 --decision ESCALATE \
  --reason-code triage.review --rationale "Needs a human owner" \
  --actor triage-reviewer --json
dirgha work decisions --item local:local-1 --verify --json
```

`work decide` signs with the workspace audit key or the supplied key;
`work decisions --verify` verifies offline, exits `1` on tampering or a wrong
key, and does not trust the receipt as proof that the proposed action ran.

## Sync

`dirgha work sync` closes the GitHub loop in both directions. Every mode is
dry-run by default (it prints the plan and runs no GitHub write), accepts
`--json`, and uses the same injectable `gh` command runner as the GitHub
provider.

```bash
# PR status automation (D2): move a work item from its PR state
dirgha work sync local-1 --pr 123 --repo Dirgha-AI/dirgha
dirgha work sync local-1 --pr 123 --repo Dirgha-AI/dirgha --rule release:done --apply

# GitHub issue sync (D3): pull issues into .dirgha/work/items.json
dirgha work sync --issues --repo Dirgha-AI/dirgha
dirgha work sync --issues --repo Dirgha-AI/dirgha --direction two-way --apply
```

**PR status mapping.** Draft PRs map to `in_progress`; open PRs awaiting
review or approved map to `in_review`; changes requested map to
`in_progress`; merged PRs map to the base-branch rule (default
`{ "main": "done", "staging": "in_review" }`) or `done` with `completedAt`
(the PR's `mergedAt`, stored as-is); closed unmerged PRs keep the current
status and record the closure once unless the reserved `closed` rule maps
them (for example `--rule closed:canceled`); re-applying the same closed PR
does not repeat the comment. Terminal states (`done`, `canceled`) are
preserved, and an item already at the target status is a no-op (`changed:
false`, no write). Rules are overridden with `--rule
<base>:<status>[,<base>:<status>...]` or in `.dirgha/work/sync-rules.json`
(`{ "rules": { "release": "done" } }` or a flat map); `--rule` is accepted
only with `--pr` (it is rejected with `--issues`).

**Review state and preview links.** Each PR sync also records the review
decision, a checks summary (passing / failing / pending from
`statusCheckRollup`) and the preview URL: the first `https://` URL on a PR
body line that mentions `preview` or `deploy` (or whose URL itself does),
else the first `https://` URL in the newest comment mentioning `preview` or
`deploy`. On `--apply` it is written as a comment and stored on the item as
`previewUrl`; the linked PR number is recorded in `linkedPrs`.

**Cancel linked PRs.** When an item is `canceled` (or a rule moves it to
`canceled`), `work sync --pr` plans `gh pr close <n> --comment "Linked issue
<id> was cancelled"` for every open PR linked by `linkedPrs`, a `Fixes <id>`
(or closes/resolves) body line, or a matching branch name. Dry-run prints the
commands; `--apply` runs them.

**Issue sync.** `--issues` pulls
`gh issue list --repo <repo> --state all --limit N --json number,title,body,state,labels,assignees,updatedAt,url`
and upserts local items keyed by `source: "github"` + `externalId` (the issue
number), recording `externalUpdatedAt` so unchanged issues are skipped.
One-way never pushes. Two-way (`--direction two-way`) additionally pushes
local status, label and comment changes made since the last sync with
`gh issue edit`, `gh issue comment`, `gh issue close` / `gh issue reopen`,
and closes linked PRs when the item is canceled; when the remote issue also
changed, the remote wins and the local edit is reported under `skipped`. The
pushed `status:<state>` labels round-trip: pull maps `status:triage`,
`status:backlog`, `status:planned`, `status:in-progress`, `status:in-review`
and `status:canceled` back to the same statuses, and a closed issue maps to
`done` unless it carries a canceled label (so a stale status label cannot
undo a close). The plan shape is `{ create, update, push, skipped }`; writes
only happen with `--apply`.

## Decision log document (`dirgha work decisions --sync-doc`)

`dirgha work decisions --sync-doc [--doc-title <title>] [--doc-id <id>]
[--project <id> | --team <id> | --issue <id>] [--verify] [--apply] [--json]`
publishes the signed work-decision log as a Linear document (A10).

- The body is deterministic Markdown (`renderDecisionLogDocument` in
  `src/work/decision-doc.ts`): a table of issued time, decision, work item,
  reason code, actor, receipt id and signing key id, plus a rationale list.
  No wall-clock fields.
- Sync is by exact title (default `Dirgha decision log`): `documents(first: 10,
  filter: { title: { eq } })` finds an existing document; identical content is
  `unchanged`, different content is updated with `documentUpdate`, and no
  match creates a document with `documentCreate`.
- **Dry-run by default.** Without `--apply` nothing is sent to Linear and no
  credentials are needed; the output is `docSync: { dry_run, action, title,
  content, document_id?, container?, reason, applied }`. `--apply` needs
  `LINEAR_API_KEY` / `DIRGHA_LINEAR_API_KEY` or `DIRGHA_LINEAR_ACCESS_TOKEN`.
- Creating a document needs exactly one container: `--project` (UUID or
  `P-XXX` identifier), `--team` (UUID) or `--issue` (UUID or `ENG-123`).
  `--doc-id` updates a specific document without the title lookup and always
  writes (there is no lookup to compare against); the existing document title
  is kept unless `--doc-title` is passed explicitly.
- With `--verify`, receipts are checked first and an invalid receipt blocks
  the sync (`docSyncError`, exit 1).

## Work metrics (`dirgha work metrics`)

`dirgha work metrics [--since <ISO date>] [--receipts <file|dir>]... [--json]`
reports the issue → PR loop from data already on disk:

- `.dirgha/work/items.json` and `.dirgha/work/activity.jsonl`;
- signed `pr.review`, `pr.merge.decision` and `pr.dossier` receipts from the
  workspace evidence ledger (`dirgha evidence path`);
- signed receipt files written by the shipped producers:
  `dirgha pr review --receipt-out <file>`,
  `dirgha merge check --out <file>`,
  `dirgha pr receipt create --out <file>` and
  `dirgha pr receipt dossier --out <file>` (a receipt file may hold one
  receipt, a JSON array, a JSONL list or an evidence bundle);
- `.dirgha/receipts/*.json` (and `*.jsonl`) automatically when that directory
  exists, plus every `--receipts <file|dir>` path given on the command line
  (repeatable; a directory contributes all its `*.json` / `*.jsonl` files).

Receipts from all sources are deduplicated by `payload_sha256` (falling back
to kind + issue time), so the same receipt present in the ledger and in a file
is counted once. It is read-only, uses no network, and treats missing, empty
or malformed files as empty input (zeros, never an error).

Metrics:

- **issueToPrTime** — `createdAt` to the first PR link in hours, per item and
  as a median. PR links come from activity entries (`PR #12`, a PR URL, or
  `data.pr` / `data.pr_url`), item comments, or an `item.pr` / `item.prUrl`
  field (timed by `updatedAt`). `--json` exposes `issueToPrTime.medianHours`
  and `issueToPrTime.samples`.
- **prCycleTime** — median hours from the merge decision's `opened_at` /
  `merged_at` payload fields when present; otherwise from the merge decision
  timestamp minus the first matching review receipt. Done items with a PR link
  and review receipts but no merge receipt fall back to `completedAt` minus
  the first review. `--json` exposes `prCycleTime.medianHours` and `samples`.
- **receiptCoverage** — percentage of merged PRs with both a signed merge
  decision receipt and a matching review receipt. Merged PRs are allow
  `pr.merge.decision` receipts plus items in `done` with a PR link.
  `--json` exposes `receiptCoverage`, `coveredMergedPrs` and `mergedPrs`.
- **findingsFixed** — findings resolved. Explicit counts win when a review
  receipt carries them (`findings_fixed` / `findingsFixed`, `findings.fixed`,
  or an `autofix` block with `outcomes` status `fixed` / `appliedCount`).
  Otherwise consecutive review receipts for the same work item or PR are
  compared: `first.findings.total - last.findings.total` (clamped at 0) is
  attributed to the latest review.
- **costPerMergedPr** — sum of `cost_usd` across review receipts in the window
  divided by merged PRs in the window (USD); `reviewCostUsd` and
  `reviewReceipts` are reported alongside.
- **throughput** — items completed per week across the window (weeks clamped
  to at least 1; `completed` is the raw count).
- **wip** — items in `in_progress` or `in_review` right now (all items,
  independent of `--since`).

`--since` narrows the reporting window: items with creation, completion,
activity, PR link or linked receipts inside the window; merged PRs whose
merge or completion falls inside it; review receipts issued inside it; and
completions inside it. Without `--since` the window is all-time (from the
earliest timestamp on disk to now).

`--json` prints `{ window, totals, items }`; text mode prints a summary plus a
compact per-item table. Output ordering and rounding are deterministic (items
sorted by id; hours, percentages and weeks to 2 decimals; USD to 4 decimals).
Only signed receipts count: canonical `dirgha.receipt/v1` records with a
non-empty `signature`. Cryptographic verification stays with
`dirgha receipt verify` / `dirgha pr receipt verify`.

```bash
$ dirgha work metrics --since 2026-12-01 --json
{
  "window": { "since": "2026-12-01T00:00:00.000Z", "until": "2026-12-30T12:00:00.000Z", "days": 29.5, "weeks": 4.21 },
  "totals": {
    "items": 2,
    "wip": 1,
    "completed": 1,
    "throughput": 0.24,
    "issueToPrTime": { "medianHours": 24, "samples": 1 },
    "prCycleTime": { "medianHours": 42, "samples": 1 },
    "mergedPrs": 1,
    "coveredMergedPrs": 1,
    "receiptCoverage": 100,
    "reviewReceipts": 1,
    "findingsFixed": 0,
    "reviewCostUsd": 0.5,
    "costPerMergedPr": 0.5
  },
  "items": [ ... ]
}
```

## Providers

`--provider local|linear|github|gitlab` selects the tracker (a prefixed id
such as `gitlab:group/project#12` infers it); `work providers` lists which
providers are configured.

- **local** — `.dirgha/work/items.json`, the default.
- **linear** — GraphQL (`LINEAR_API_KEY` or `DIRGHA_LINEAR_API_KEY`).
- **github** — the `gh` CLI (`--repo owner/name` or `DIRGHA_WORK_REPO`).
- **gitlab** — GitLab REST API v4 (`src/work/gitlab-provider.ts`) against a
  self-managed GitLab CE instance or gitlab.com. `--repo group/project` (or
  `GITLAB_PROJECT`) accepts a numeric project id or a `group/project` path;
  `GITLAB_TOKEN`, `DIRGHA_GITLAB_TOKEN` or `GITLAB_PRIVATE_TOKEN` is sent as
  `PRIVATE-TOKEN`; `GITLAB_URL` / `DIRGHA_GITLAB_URL` overrides
  `https://gitlab.com`. A `gitlab:group/project#12` ref carries its own
  project, so `work show gitlab:group/project#12` needs no `--repo`. Issues
  map to work items with id `gitlab:<project>#<iid>`, assignee name, labels
  and acceptance criteria; status maps to GitLab scoped labels
  `status::<status>` plus the opened/closed state (`closed` → `done` unless a
  canceled status label is present), so statuses round-trip. Only the
  provider's own status values are swapped on update — a project's
  `status::blocked` or `status::icebox` labels are left in place. GitLab's API
  splits the `labels` parameter on every comma and cannot carry a comma or
  double quote inside a label, so such labels are rejected before any write.
  `create`, `update`, `comment` and `close`
  need a token and fail closed without one; reads work without a token for
  public projects. The provider is built on the MIT-licensed GitLab API
  shape; no GitLab code was copied.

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
