# The Dirgha developer workflow

<!-- evidence: src/work/__tests__/state-machine.test.ts src/work/__tests__/workflow-engine.test.ts src/work/__tests__/workflow-loop.test.ts src/cli/subcommands/__tests__/work-workflow.test.ts -->

A developer workflow for agent and human teams: a **work item** moves through
a Dirgha-owned state machine, is executed by a **run**, lands as a **pull
request** on a forge, passes a **review**, is closed by a **merge decision**,
and every step emits a signed `dirgha.receipt/v1`.

Dirgha owns the workflow state. Trackers (local, Linear, GitHub, Jira) are
connectors that mirror it: they may create items and reflect status, they can
never mark an item `done` on their own authority.

## 1. Invariants

- **One state machine, many connectors.** The canonical states, events,
  actor rules and guards live in `src/work/state-machine.ts`. Connector
  mappings are a view over the same states.
- **Receipt before state.** A transition is only applied (mirrored into the
  tracker) after its signed receipt has been written and the journal entry
  appended.
- **Maker ≠ checker.** An approving review by the run's own maker never
  satisfies the merge guard.
- **Merge needs a decision receipt.** `in_review → done` requires an
  approving review at the exact PR head SHA **and** an allow
  `pr.merge.decision` receipt at that same head SHA.
- **The journal is append-only and chainable.** Each transition receipt
  carries `previous_receipt_sha256`, so the item's history verifies offline
  in order.

## 2. Object model

| Object | What it is | Where it lives |
|---|---|---|
| **Work item** | The unit of intent: title, description, acceptance criteria, source connector ref. | The tracker connector (`local`, `linear`, `github`); Dirgha journal for workflow state |
| **Run** | One execution attempt bound to a work item: run id, branch, optional DAG node/run, maker actor. | `WorkflowRunRef` in the journal entry for `start` |
| **Pull request** | The forge-side change: repo, number, head SHA, base, URL. | Forge (GitHub via `gh`); `WorkflowPullRequestRef` in the journal |
| **Review** | A reviewer verdict at a head SHA: `approve`, `reject`, `abstain`, optional review artifact digest. | `work.review` receipt + journal entry |
| **Decision** | The merge decision: verdict `allow`/`refuse`, gates, head SHA, approver. | `pr.merge.decision` receipt + `merge_decision` in the journal |
| **Receipt** | A signed `dirgha.receipt/v1` record of any transition or review. | `.dirgha/workflow/receipts/<payload_sha256>.json` |

## 3. States and transitions

States: `triage → planned → in_progress → in_review → done`, plus `canceled`.
The legacy tracker status `backlog` normalises to `triage`.

| Event | From | To | Allowed actors | Guards (all must pass) | Receipt |
|---|---|---|---|---|---|
| `accept` | `triage` | `planned` | human, agent, dag, connector | agent/dag: ≥1 acceptance criterion | `work.transition` |
| `start` | `planned` | `in_progress` | human, agent, dag | a run id | `work.transition` |
| `fail` | `in_progress` | `planned` | human, agent, dag | a reason (failure or lease expiry) | `work.transition` |
| `submit` | `in_progress` | `in_review` | human, agent, dag | PR with `owner/name`, number and 40-hex head SHA | `work.transition` |
| `changes_requested` | `in_review` | `in_progress` | human, agent | latest review is `reject`; reviewer ≠ run maker | `work.transition` |
| `merge` | `in_review` | `done` | human, agent, dag | PR linked; `approve` review at the PR head by a non-maker; `pr.merge.decision` `allow` at the PR head for that repo/PR | `work.transition` |
| `cancel` | `triage`, `planned`, `in_progress`, `in_review` | `canceled` | human, agent, dag, connector | a reason | `work.transition` |
| `reopen` | `done`, `canceled` | `in_progress` | human only | — | `work.transition` |

### Who can transition

- **human** — any valid transition, including `reopen` and a forced merge
  once the evidence is present.
- **agent** — `accept` (with acceptance criteria), `start`, `fail`,
  `submit`, `changes_requested` (never on its own run), `merge` via the rail
  once a valid merge decision exists, `cancel`.
- **dag scheduler** — `accept` for triaged cards with acceptance criteria,
  `start` on claim, `fail` on lease expiry, `submit`, `merge` when the
  decision receipt exists, `cancel`. Never `reopen`.
- **connector** — may `accept` imported items and `cancel` externally closed
  ones. It may not `start`, `submit`, `merge`, `reopen` or mark `done`.

## 4. Receipts

Every state transition **must** emit `dirgha.receipt/v1` of kind
`work.transition` with payload schema `dirgha.work.transition/v1`:

```json
{
  "schema": "dirgha.work.transition/v1",
  "work_item": { "id": "local:local-1", "source": "local", "external_id": "local-1", "title": "Fix parser" },
  "event": "submit",
  "from": "in_progress",
  "to": "in_review",
  "actor": { "kind": "agent", "name": "maker-1" },
  "guards": [{ "id": "pr_present", "passed": true, "detail": "Dirgha-AI/dirgha#12 @ aaaaaaaaaaaa" }],
  "run": { "id": "run-1", "branch": "fix-parser", "dag_node": "node-7", "dag_run": "dag-run-3" },
  "pr": { "repo": "Dirgha-AI/dirgha", "number": 12, "head_sha": "…40 hex…" },
  "previous_receipt_sha256": "…",
  "issued_at": "2026-12-30T13:00:00.000Z"
}
```

Reviews emit `work.review` (`dirgha.work.review/v1`): work item, reviewer,
verdict, optional run id, PR ref and review-artifact digest.

The merge decision is the existing `pr.merge.decision` receipt: verdict,
gates, reasons, approver, PR + head SHA, work-item ref. The `merge`
transition receipt embeds the decision's `receipt_sha256`, so one offline
check follows the chain from work item to decision.

Receipts are signed with the workspace audit Ed25519 key by default
(`dirgha-cli:<pubkey16>`), or an explicit `--key` / `--key-id`. Verification
is offline: `dirgha work history <id> --verify` verifies every receipt in the
journal against the public key; the shared verifier rejects tampered
payloads and schema mismatches.

## 5. Trackers as connectors

- The tracker record keeps its own status; the **journal is authoritative**
  when they disagree, and a transition mirrors the new state back.
- Connector mapping: `triage`, `planned`, `in_progress`, `in_review`, `done`,
  `canceled` (Linear state types, GitHub labels/close, Jira statuses map onto
  these six). `backlog` is an alias of `triage`.
- Import rules: a connector may `accept` an imported item into `planned` and
  `cancel` an externally closed one. `done` requires a merge decision receipt
  — a tracker closing an issue never moves a Dirgha item to `done` on its
  own.

## 6. The minimum end-to-end loop

`driveWorkflow` (`src/work/workflow-loop.ts`) wires one item through the
whole chain with GitHub as the forge backend:

```text
work item (triage)
  → accept  (dag scheduler)            → planned
  → start   (agent run: run-id, DAG node/run) → in_progress
  → submit  (PR read from the GitHub forge: repo, number, head SHA) → in_review
  → review  (reviewer verdict at the PR head)  → work.review receipt
  → merge   (forge shows PR merged; allow pr.merge.decision receipt) → done
```

Each step is a signed receipt in `.dirgha/workflow/receipts/` and a line in
`.dirgha/workflow/journal.jsonl`. The loop stops and reports at the first
refused step (e.g. self-review, an unmerged PR, a moved head).

## 7. CLI

```bash
dirgha work states [--json]
dirgha work transition <id> --event <accept|start|fail|submit|changes_requested|merge|cancel|reopen> \
  --actor-kind <human|agent|dag|connector> --actor <name> \
  [--run-id <id>] [--branch <b>] [--dag-node <n>] [--dag-run <r>] \
  [--pr <n> --repo <owner/name> --head-sha <sha>] [--reason <text>] \
  [--reviewer <name> --verdict approve|reject|abstain] \
  [--merge-decision <receipt.json> --public-key <public.pem>] \
  [--key <private.pem> --key-id <id>] [--apply] [--json]
dirgha work review <id> --verdict <approve|reject|abstain> --reviewer <name> \
  [--reviewer-kind <human|agent|dag>] [--head-sha <sha>] [--artifact-sha256 <hex>] \
  [--apply] [--json]
dirgha work history <id> [--verify] [--public-key <public.pem>] [--json]
```

`transition` is dry-run by default: it prints the evaluation, guards and
outcome, and writes nothing until `--apply`. `review` and `history --verify`
follow the same receipt and offline-verification model. For the `merge`
event, pass `--merge-decision <receipt.json>` with a signed `pr.merge.decision`
receipt; it is verified against `--public-key` (default: the workspace audit
key), must carry an `allow` verdict at the PR's head SHA, and its payload
digest is recorded as `receipt_sha256` in the transition receipt and journal.

## 8. Data files

- `.dirgha/workflow/journal.jsonl` — one entry per transition or review
  (`dirgha.work-journal-entry/v1`), carrying the run, PR, review and merge
  decision refs and the receipt digest.
- `.dirgha/workflow/receipts/<payload_sha256>.json` — the signed
  `dirgha.receipt/v1` records.
- The work item itself stays in the tracker (`local`: `.dirgha/work/items.json`;
  `github`; `linear`).

## 9. Status

Implemented in this change: the state machine (`state-machine.ts`), signed
transition and review receipts (`workflow-receipt.ts`), the append-only
journal (`workflow-journal.ts`), the GitHub forge reader
(`workflow-forge.ts`), the transition engine (`workflow-engine.ts`), the
end-to-end driver (`workflow-loop.ts`), and the CLI surface here.

Next: a `Jira` connector mapping onto the same six states; surfacing the
journal through `dirgha work board`/TUI; and DAG scheduling reading the
journal's `run` refs directly.
