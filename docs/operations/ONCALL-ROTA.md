# On-call rota

How the control-plane on-call rota is filled, handed over and escalated.
The fillable template is
[`ops/oncall-rota.template.yaml`](../../ops/oncall-rota.template.yaml).

<!-- evidence: scripts/__tests__/ops-docs.test.mjs -->

## Coverage today (honest statement)

- **Business hours:** 09:00–18:00 IST, Monday–Friday, best-effort founder
  coverage.
- **Out of hours:** best-effort until a named primary and secondary on-call
  are staffed. The rota template has `sev1_24x7: false` by default; set it to
  `true` only for a week where both humans are named and have confirmed the
  pager test.
- **No unstaffed 24x7 promise.** The enterprise schedule in
  [`SLA-SCHEDULE.md`](SLA-SCHEDULE.md) applies 24x7 coverage only while the
  rota is staffed.

## Roles

| Role | Responsibility | Escalation order |
|---|---|---|
| **Primary on-call** | First responder: acknowledge pages, declare severity, open the incident log, drive containment | 1 |
| **Secondary on-call** | Escalation if primary does not acknowledge within 15 minutes; backup for planned absence | 2 |
| **Incident commander** | Owns severity, decisions and timeline; may be the primary for small incidents | 3 |
| **Comms lead** | Status page and customer notices within the windows in [`SLA-SCHEDULE.md`](SLA-SCHEDULE.md) | 3 |
| **Backup founder** | Executive escalation, contract and regulator decisions | 4 |

## Escalation ladder

| After | Escalate to | Channel |
|---|---|---|
| 0 min | Primary on-call | Pager |
| 15 min without acknowledgement | Secondary on-call | Pager |
| 30 min | Incident commander | Pager |
| 60 min | Backup founder | Phone |

Severity-to-paging map: Sev1 pages primary, secondary and incident commander;
Sev2 pages primary and secondary; Sev3 pages primary during business hours;
Sev4 does not page. The severity definitions are in
[`SLA-SCHEDULE.md`](SLA-SCHEDULE.md#severity-tiers-sev1sev4).

## Weekly handover

Handover runs Monday 09:00 IST. The outgoing and incoming primary both
confirm:

1. Open incidents and their current status are linked in the incident log.
2. Any active maintenance window or change freeze is named.
3. Pager test: primary and secondary both acknowledge a test page.
4. Access check: control-plane admin token, status-page output directory,
   incident log and backup bundle location are reachable.
5. Known gaps: open advisories, degraded components and pending restores are
   listed.

Record the handover in the incident log with the date and both names.

## Filling the rota

1. Copy `ops/oncall-rota.template.yaml` to a private operations file outside
   this repository (never commit real phone numbers, pager addresses or
   secrets).
2. Fill every `<placeholder>`: names, contacts, week start dates, incident
   commander and comms lead for each week.
3. Set `coverage.sev1_24x7: true` only for weeks with both a named primary
   and a named secondary.
4. Run the pager test before the week starts and record the result.
5. Keep the previous week's file for the post-incident review trail.

## Game days

Run one exercise per month from the scenarios in
[`INCIDENT-RESPONSE-COMMS.md`](INCIDENT-RESPONSE-COMMS.md#12-tabletop-and-game-day-record):
account compromise, signing-key concern, database loss and restore, status
page or prober outage, unavailable founder. The database-loss exercise is the
live kill/restore drill:

```bash
node scripts/db-kill-restore-drill.mjs --rows 100000 --row-bytes 1024 --json
```

Record the measured RTO/RPO and the gaps found in the exercise record.

## What the rota does not cover yet

- No contractor or second engineer is under contract; the backup founder is
  the only named second person.
- No automated pager integration is configured in this repository; the
  webhook in `scripts/slo-synthetic.mjs` posts the alert JSON to whatever
  pager or chat endpoint the operator configures.
- No 24x7 coverage claim is made until the rota is staffed and tested.
