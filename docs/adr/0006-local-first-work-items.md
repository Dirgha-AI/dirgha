# ADR 0006: Work items are local-first JSON with seven states

- Status: accepted
- Date: 31 December 2026
- Scope: work tracking (`dirgha work`), tracker connectors, PR status sync
- Related: [docs/work-items.md](../work-items.md), `src/work/`

## Context

Work tracking had lived in external services: an issue appears in a tracker,
a branch and PR appear on a forge, and the link between them exists only in a
chat message or a person's memory. That makes the loop hard to audit and
impossible to run offline: the unit of work, its acceptance criteria and its
state are not in the repository.

## Decision

1. **The local provider is the default.** `dirgha work` keeps work items in
   `.dirgha/work/items.json`, with `cycles.json`, `projects.json`,
   `views.json`, an append-only `activity.jsonl` and plan artifacts under
   `plans/<item>.json`. The files are plain JSON/JSONL so they can be
   reviewed, diffed and committed.
2. **Trackers are connectors, not the source of truth.** Linear and GitHub
   are optional providers over the same `WorkItem` shape. `dirgha work sync`
   is dry-run by default and writes only with `--apply`: `--pr` maps PR state
   onto the item's status (draft → `in_progress`, open or approved →
   `in_review`, changes requested → `in_progress`, merged → `done` by base
   rule; terminal states `done` and `canceled` are never moved back), and
   `--issues` pulls GitHub issues keyed by source and issue number, with
   `--direction two-way` pushing local status, label and comment changes
   (the remote wins when both changed, and the local edit is reported under
   `skipped`).
3. **States are fixed at seven.** `triage`, `backlog`, `planned`,
   `in_progress`, `in_review`, `done` and `canceled` (`src/work/types.ts`;
   `WORK_ITEM_STATUSES` in `src/work/local-provider.ts`). Providers map onto
   these seven; custom per-team state names are not implemented.
4. **Submit is an explicit, idempotent plan.** `dirgha work submit` builds a
   deterministic commit / push / open-or-update PR plan with
   `Fixes <externalId>` and prints it by default; only `--apply` writes the
   provider status and link. Its status sync never moves a terminal status
   back and leaves a status a human edited after the last agent sync alone.
5. **Decisions leave signed receipts.** `dirgha work decide` records a signed
   `work.decision` decision receipt (the `dirgha.decision-receipt/1` schema)
   in the workspace evidence ledger, and `dirgha work decisions` lists them.
   `dirgha work metrics` reads those plus signed `pr.review`,
   `pr.merge.decision` and `pr.dossier` receipts from the ledger and from
   `--receipts` paths.
6. **Acceptance criteria live on the item.** The `acceptance` array is
   extracted or supplied explicitly and rendered under
   `## Acceptance criteria` in the item's markdown, so "what done looks like"
   travels with the work item.

## Consequences

- An air-gapped checkout can create, plan, link and close work with no
  account: the local provider is the native, zero-dependency tracker.
- Connector authors implement a mapping onto the seven states and the same
  `WorkItem` shape; `work sync` and `work submit` stay dry-run until
  `--apply`.
- A tracker outage never loses state: the local files are the source of
  truth, and git provides sync and review.
- Multi-user auth, real-time sync, notifications, attachments and a
  mobile/desktop UI are out of scope for this layer.
