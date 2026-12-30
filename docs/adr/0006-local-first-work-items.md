# ADR 0006: Work items are local-first JSON; the workflow state is authoritative

- Status: accepted
- Date: 31 December 2026
- Scope: work tracking (`dirgha work`), connectors, the developer workflow
- Related: [docs/work-items.md](../work-items.md), `src/work/`

## Context

Work tracking had lived in external services: an issue appears in a tracker,
a branch and PR appear on a forge, and the link between them exists only in a
chat message or a person's memory. That makes the loop hard to audit and
impossible to run offline: the unit of work, its acceptance criteria and its
state are not in the repository.

## Decision

1. **The local provider is the default.** `dirgha work` keeps work items in
   `.dirgha/work/items.json` (plus `cycles.json`, `projects.json`,
   `views.json` and an append-only `activity.jsonl`). The files are plain JSON
   so they can be reviewed, diffed and committed.
2. **Trackers are connectors, not the source of truth.** Linear and GitHub are
   optional providers over the same `WorkItem` shape. Imported items can be
   accepted into the plan, and externally closed items can be cancelled, but a
   connector never marks an item `done` on its own authority.
3. **States are fixed.** `triage → planned → in_progress → in_review → done`,
   plus `canceled`; the legacy tracker status `backlog` normalises to `triage`.
   Every provider maps onto these six states.
4. **Transitions leave receipts.** A state change is recorded with a signed
   `dirgha.receipt/v1` (a `work.transition` / `work.review` record in the
   workflow journal under `.dirgha/workflow/`), and the journal — not the
   tracker — is authoritative when the two disagree. Transitions carry guards:
   an acceptance criterion before a plan, a run id before work starts, a PR at
   an exact head SHA before review, an approving review by a non-maker at that
   head plus a merge decision before `done`.
5. **Acceptance criteria live in the item description.** A heading
   `## Acceptance criteria` with bullets is parsed into the item's acceptance
   list, so "what done looks like" is part of the work item, not a separate
   document.

## Consequences

- An air-gapped checkout can open, plan, claim and close work with no account.
- Automation (the agent loop, the DAG scheduler, crew workers) consumes the
  same items and emits the same receipts.
- A tracker outage never loses state; the journal replays it.
- Connector authors implement a small mapping onto the six states and cannot
  bypass the guards.
