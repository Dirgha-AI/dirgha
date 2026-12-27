# Incident response and communications runbook

This runbook covers detection, severity, containment, evidence preservation,
customer and status-page communication, and the post-incident review for the
Dirgha control plane. It is the company-wide plan behind the "first five
minutes" pilot runbook in [`../pilot-operations.md`](../pilot-operations.md) §7.

<!-- evidence: scripts/__tests__/ops-docs.test.mjs -->

## 1. Principles

- Declare early and downgrade later; a false alarm costs less than a silent
  outage.
- One incident commander, one comms lead, one written incident log.
- Customers hear from us before they hear from a status page scrape: the
  status page is updated from the same facts as the customer notice.
- No speculation in customer copy. Say what is known, what is affected, what
  we are doing next and when the next update is due.
- Preserve evidence before fixing: logs, audit exports, database copies and
  the backup bundle used for any restore.

## 2. Severity

Use the Sev1–Sev4 definitions in
[`SLA-SCHEDULE.md`](SLA-SCHEDULE.md#severity-tiers-sev1sev4). The synthetic probe
rules in [`SLO-BURN-PLAN.md`](SLO-BURN-PLAN.md#alert-rules) map to severity:

| Signal | Default severity |
|---|---|
| `probe-down` or `fast-burn` page | Sev1 if the target is the API health check; Sev2 otherwise |
| `slow-burn` page | Sev2 |
| `latency` page | Sev2 |
| `budget-exhausted` page | Sev2 |
| `single-failure` warn | Sev3 until a second probe fails |
| `no-data` warn | Sev3 (the prober may be down, not the service) |
| Confirmed unauthorised access or key compromise | Sev1 |
| Backup or restore failure | Sev1 if no verified backup exists; Sev2 otherwise |

## 3. Roles

| Role | Owns | Who fills it |
|---|---|---|
| **Incident commander (IC)** | Severity, decisions, timeline, handover | Primary on-call; secondary on escalation |
| **Comms lead** | Status page, customer notices, update cadence | Named comms lead in the rota; IC if unstaffed |
| **Scribe** | Incident log: time, fact, decision, owner | Anyone on the call not driving |
| **Subject-matter expert** | Diagnosis and fix for the affected component | On-call engineer or founder |
| **Executive sponsor** | Customer/regulator escalation, contract notices | Founder or backup founder |

The rota template is [`ops/oncall-rota.template.yaml`](../../ops/oncall-rota.template.yaml);
the procedure is [`ONCALL-ROTA.md`](ONCALL-ROTA.md).

## 4. Detection

- Synthetic probes every 60 seconds (`scripts/slo-synthetic.mjs`, run as a
  5-round loop every 5 minutes by the scheduled workflow) with multi-window
  burn-rate alerts; a page exits non-zero and posts to the configured webhook.
- The control-plane SLO snapshot (`GET /api/v1/observability/slo`) and its
  alert state machine ([`SLO.md`](SLO.md)).
- The weekly backup/restore drill and the kill/restore drill
  ([`RTO-RPO-DRILL.md`](RTO-RPO-DRILL.md)).
- Private security reports to `hello@dirgha.ai` with `SECURITY` in the
  subject ([`SECURITY.md`](../../SECURITY.md) §1).
- Customer reports through the support channels in
  [`SUPPORT.md`](../../SUPPORT.md).

## 5. First 15 minutes

1. **Acknowledge the page** in the pager channel and open the incident log
   with the time, signal and affected component.
2. **Declare severity** (Sev1–Sev4) and name the IC and comms lead.
3. **Check the blast radius:** which component, which workspaces, whether
   writes or receipts are affected, whether data may be lost.
4. **Preserve evidence:** export the audit trail for the window, copy the
   database and WAL/SHM before any restore, keep the probe report JSON and the
   backup bundle id.
5. **Contain:** stop the bleeding with the smallest reversible action (roll
   back the last deploy, pause a scheduler, revoke a token, block a route).
6. **Communicate:** comms lead posts the first status-page update and customer
   notice within the window in [`SLA-SCHEDULE.md`](SLA-SCHEDULE.md).
7. **Set the next update time** and put it in the incident log.

## 6. Containment and evidence preservation

- Never delete the live database or its `-wal`/`-shm` files before a copy is
  taken; the kill/restore drill shows the restore path from the backup bundle
  ([`RTO-RPO-DRILL.md`](RTO-RPO-DRILL.md)).
- For a suspected key compromise: revoke the API token or workspace key,
  rotate `DIRGHA_MASTER_KEY` under the operator's secret-store procedure, and
  record which receipts were issued in the window.
- For a suspected data exposure: preserve access logs and audit exports, do
  not edit records, and escalate to the founder and counsel before any
  external statement.
- Keep the incident log in one place with UTC timestamps; every decision gets
  an owner and a time.

## 7. Communication cadence

| Severity | First customer notice | Status page | Updates | Resolution notice |
|---|---|---|---|---|
| Sev1 | Within 60 minutes of confirmation | Major outage | Every 60 minutes | Within 2 hours of resolution |
| Sev2 | Within 2 hours of confirmation | Partial outage | Every 4 hours | Within 1 business day |
| Sev3 | On request or next update | Degraded performance | Daily | In the next status update |
| Sev4 | Not required | None | Weekly | Not required |

If a target is missed, the next update says so and gives the new time. The
status page never backfills history; resolved incidents stay listed for 30
days ([`STATUS-PAGE.md`](STATUS-PAGE.md)).

## 8. Status page procedure

1. Write the incident record as JSON (`incidents.json`) using the shape in
   [`STATUS-PAGE.md`](STATUS-PAGE.md#incident-record).
2. Regenerate the page from the latest probe report and incident file:

   ```bash
   node scripts/status-page.mjs --from-probes probes.json \
     --config ops/synthetic-checks.json --incidents incidents.json --out status-site
   ```

3. Publish the generated `index.html` and `status.json` from the output
   directory to the static host. Until a hosted status page is published, the same text goes
   in the customer notice.
4. When the incident resolves, set `status: "resolved"` and `resolvedAt`, add
   the resolution update, and regenerate.

## 9. Customer communication templates

Replace every `<placeholder>` with facts from the incident log. Do not
include customer data, secrets or speculation.

**Initial notice (Sev1/Sev2)**

> **Investigating — <component> — <UTC time>**
> We are investigating an issue affecting <what customers see>. <What is
> known>. We will post the next update by <UTC time>.

**Update**

> **<Investigating | Identified | Monitoring> — <UTC time>**
> <What changed since the last update>. <What we are doing now>. The next
> update is due by <UTC time>.

**Resolution**

> **Resolved — <UTC time>**
> <What happened in one or two sentences>. <What we did>. If you still see
> errors, contact <support channel>. A post-incident review will be published
> within <5 business days for Sev1/Sev2>.

**Post-incident summary**

> **Post-incident review — <incident id> — <date>**
> **Impact:** <duration, affected components, affected customers>.
> **Cause:** <root cause>.
> **Timeline:** <UTC times>.
> **What went well / what did not:** <facts>.
> **Actions:** <action, owner, due date>.

## 10. Privacy and regulator escalation

- A personal-data breach follows the breach-notification window in the signed
  DPA (the published DPA states 72 hours) and the data-subject response
  window in that agreement.
- The founder and counsel decide whether a regulator, customer or data
  subject notice is required; the comms lead drafts, the founder approves
  before any external send.
- Security reports follow [`SECURITY.md`](../../SECURITY.md) §1: private
  acknowledgement within 48 hours and a remediation status update within 14
  days.

## 11. Post-incident review

Within 5 business days for Sev1/Sev2 (next weekly review for Sev3/Sev4):

- Timeline with UTC timestamps and the detection-to-acknowledgement time.
- Customer impact: duration, affected components, data loss (if any) and
  whether the measured RTO/RPO held.
- Root cause and contributing factors; what detection missed or caught.
- Actions with owner and due date; link each action to an issue or PR.
- Update the runbook, alert thresholds or drill if the incident exposed a
  gap.

## 12. Tabletop and game-day record

Run a tabletop or live exercise monthly. Record each exercise in the incident
log with this shape:

| Field | Content |
|---|---|
| Date and scenario | e.g. 2026-12-27, database loss and restore |
| Participants | IC, comms lead, scribe, SME |
| Injected signal | e.g. `probe-down` page, kill/restore drill failure |
| Time to acknowledge | target vs actual |
| Time to first customer notice | target vs actual |
| Time to restore | target vs actual; measured RTO/RPO |
| Gaps found | what did not work |
| Actions | owner and due date |

Scenarios to rotate: account compromise, signing-key concern, database loss
and restore, status page or prober outage, unavailable founder. The
kill/restore drill (`scripts/db-kill-restore-drill.mjs`) is the live exercise
for the database-loss scenario; record its JSON summary with the exercise.
