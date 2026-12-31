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

### Customer requests — hosted read/routing (A11)

Linear remains the system of record for customer accounts, requests, revenue
and integrations. Dirgha reads these records in memory for work routing;
existing `start`/`agent` plan artifacts may contain the same bounded read
snapshot under `.dirgha/work/plans/`. This slice adds **no local customer
database**, integration UI or customer mutations. Use a `linear:ENG-123` reference or `--provider linear` with the
existing Linear credential environment; no new credential storage is added.

```sh
dirgha work list --provider linear --customer acme
dirgha work list --provider linear --has-customer
dirgha work list --provider linear --important-request=false --has-customer
dirgha work list --provider linear --sort revenue --order desc --json
dirgha work next --provider linear --customer acme --json
dirgha work show linear:ENG-123
dirgha work start linear:ENG-123 --customer acme
dirgha work agent linear:ENG-123 --customer acme --command your-agent --apply
```

`--customer` resolves an exact ID (server equality) or exact case-insensitive
name, or a unique case-insensitive partial-name match; external IDs use `ExternalIdFilter.some
eqIgnoreCase` (server-defined equality); unknown and ambiguous matches fail,
never a broad fallback. `--has-customer=false` requires no linked requests;
`--important-request=false` means no linked important requests. Neither
treats missing metadata as a match. Local and GitHub providers reject
customer-only flags. General `--query` / `--search` semantics for issue
fields are unchanged.

Linear-hosted `list`/`get` items request customer context for `show`, `start`,
customer routes and revenue ordering; default `get` remains a single issue
query. Projected items expose `customerRequests` (ID, URL, verbatim
body/evidence excerpt, account, priority 0/1 and timestamps), unique `customers`, request
counts and aggregate revenue. Several requests for the same account count
as requests, not multiple sums of its revenue. `customerRevenueKnown`
distinguishes a complete total (including known zero) from missing account
revenue, anonymous requests or truncation. Revenue uses Linear's
workspace-configured account-revenue integer; Dirgha never guesses its
currency/billing period or infers MRR/ARR from request text. Known revenue
sorts before unknown revenue, in either order; ties use standard work
ordering. Negative, fractional and unsafe-integer account revenue is
rejected rather than silently repaired.

The adapter uses native `customerCount` / `customerImportantCount`
predicates on `issues`. Account routing similarly applies
`needs.some.customer.id.eq` after resolving the account, then joins **all**
of each selected issue's requests rather than only that account's subset.
The public `customers` and `customerNeeds` connections supply these reads;
this slice has **no invented native revenue-filter/order argument**. Reads
are bounded at 250 issues for account/revenue ordering and one shared
budget of 250 requests across all issues in each joined read, at most 100
per page. Reached limits set
`customerRequestsTruncated` and a visible warning:
counts, totals or revenue order are not a complete workspace rollup. Missing
or repeated cursors, duplicate requests and cross-issue responses fail.

`work show` and `work start` expose the read-only projection; `start` fails
a customer mismatch before writing or branching. Agent plans/prompts carry
account names/IDs, URL, priority and a body preview. Runner environment
adds `DIRGHA_WORK_ITEM_CUSTOMER_REQUESTS`, `DIRGHA_WORK_ITEM_CUSTOMERS`,
`DIRGHA_WORK_ITEM_CUSTOMER_REVENUE` and
`DIRGHA_WORK_ITEM_CUSTOMER_REVENUE_KNOWN` and
`DIRGHA_WORK_ITEM_CUSTOMER_REVENUE_TRUNCATED`. Request text is untrusted hosted
evidence, not authorization for shell or customer-mutating tools. Existing
apply guards, branch creation, status and comment behavior are unchanged.
Offline fixtures cover identity resolution, duplicate revenue, anonymous
requests, zero/unknown values, pagination, selection and agent context.
Discovery is in `work --help` and `work providers --json`.

### Core commands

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
