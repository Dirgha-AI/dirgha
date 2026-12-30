# SLA schedule and severity tiers (draft for enterprise contracting)

> **Status: draft.** This is a proposed schedule for a signed enterprise
> agreement. It is not a public offer and not a commitment today. Current
> support is best-effort as stated in [`SUPPORT.md`](../../SUPPORT.md); a
> service-level agreement exists only in a signed enterprise agreement. 24x7
> coverage applies only while a named primary and secondary on-call are
> staffed ([`ONCALL-ROTA.md`](ONCALL-ROTA.md)).
>
> Machine-readable copy: [`ops/sla-schedule.json`](../../ops/sla-schedule.json).

<!-- evidence: scripts/__tests__/ops-docs.test.mjs -->

## Severity tiers (Sev1–Sev4)

| Tier | Definition | Examples | Page? | Status page state | Customer notice | Update cadence |
|---|---|---|---|---|---|---|
| **Sev1 — Critical** | The hosted control plane is unavailable or unusable for all or most customers, or a confirmed security or data-integrity incident is in progress. | Health endpoint failing for more than 2 consecutive synthetic probes; receipts or approvals cannot be written or verified; confirmed unauthorised access to a workspace or signing key. | Yes | Major outage | Within 60 minutes of confirmation | Every 60 minutes |
| **Sev2 — High** | A core function is degraded for many customers, or one customer is blocked with no workaround. | p95 latency above 1000 ms for more than 15 minutes; error rate above 1% sustained; one workspace cannot sign in or approve actions. | Yes | Partial outage | Within 2 hours of confirmation | Every 4 hours |
| **Sev3 — Moderate** | A non-core function is degraded, or one customer is affected with a workaround. | A non-critical endpoint returns errors; billing reconciliation mismatch flagged for a human; one integration or export path failing. | No | Degraded performance | On request or in the next status update | Daily |
| **Sev4 — Low** | A cosmetic defect, documentation error or question with no customer impact. | Typo in a status message; question about a runbook step. | No | None | Not required | Weekly |

Severity is set by the incident commander at declaration and can be raised or
lowered as facts change; every change is recorded in the incident log.

## Support tiers

| Tier | Availability target | Support hours | Channels | Sev1 first response | Sev2 first response | Sev3 first response | Sev4 first response |
|---|---|---|---|---|---|---|---|
| **Community** | None | Best-effort | GitHub issues | — | — | 2 working days | 2 working days |
| **Pilot** (14-day hosted pilot) | 99% monthly | Business hours (09:00–18:00 IST, Mon–Fri) plus best-effort out-of-hours | Email | 4 business hours | 1 business day | 2 business days | Best-effort |
| **Enterprise** (signed agreement) | 99.9% monthly | 24x7 for Sev1 and Sev2 only while a named primary and secondary on-call are staffed; 24x5 otherwise | Email, pager, status page | 30 minutes | 2 hours | 1 business day | 3 business days |

Enterprise update cadence: Sev1 every 60 minutes, Sev2 every 4 hours, Sev3
daily, Sev4 weekly. Enterprise restore targets: Sev1 4 hours, Sev2 8 hours
(measured against the single-host recovery numbers in
[`RTO-RPO-DRILL.md`](RTO-RPO-DRILL.md)).

## Uptime target and measurement

- **Target:** 99.9% monthly for Enterprise, 99% monthly for Pilot, measured on
  a calendar month in UTC.
- **Measurement:** synthetic checks every 60 seconds from at least one
  external prober (`scripts/slo-synthetic.mjs`, config
  `ops/synthetic-checks.json`; the scheduled workflow runs a 60-second probe
  loop every 5 minutes). A probe counts as available when it returns an
  expected HTTP status inside its timeout. The 30-day error budget at 99.9% is
  43.2 minutes; at 99% it is 432 minutes.
- **Exclusions:** scheduled maintenance announced at least 48 hours ahead (up
  to 4 hours per calendar month, preferred window 02:00–06:00 UTC);
  customer-side network, configuration or credentials; force majeure;
  third-party provider outages only where the signed agreement says so.
- **No backfilled history:** periods without probe data are reported as no
  data, not as uptime ([`STATUS-PAGE.md`](STATUS-PAGE.md)).

## Service credits (proposed)

Credits are enforceable only when written into a signed agreement. Proposed
schedule, claimed within 30 days of the affected month:

| Monthly uptime | Credit (% of monthly fee) |
|---|---|
| Below 99.9% | 10% |
| Below 99% | 25% |
| Below 95% | 50% |

## Recovery posture

The control plane is a single host with a single-writer SQLite database and no
automatic failover. RPO equals the backup interval (up to 24 hours with the
daily 02:00 backup). RTO is measured per drill on the reference single-host
deployment; the latest numbers are in [`RTO-RPO-DRILL.md`](RTO-RPO-DRILL.md).
RTO and RPO are not promised for multi-host failover that does not exist.

## Vulnerability response

The repository states one response window everywhere:

> acknowledgement within 48 hours and a remediation status update within 14 days

See [`SECURITY.md`](../../SECURITY.md) §1,
[`docs/security/DISCLOSURE.md`](../security/DISCLOSURE.md) §3 and
[`SUPPORT.md`](../../SUPPORT.md). Patch, CVE and CSAF publication have no fixed
deadline and depend on severity, reproducibility and maintainer capacity.

## What this schedule does not claim

- No public SLA is in force today; the published terms say SLAs exist only in
  a signed enterprise agreement.
- No 24x7 human coverage until a named rota is staffed; the template is
  [`ops/oncall-rota.template.yaml`](../../ops/oncall-rota.template.yaml).
- No high-availability or automatic failover; the topology is one host.
- No certification, audit report or insurance is implied by this schedule.
