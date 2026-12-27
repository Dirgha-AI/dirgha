# 30-day synthetic SLO burn plan

The plan runs synthetic probes against the hosted control plane for 30 days,
evaluates availability and latency SLOs with multi-window burn-rate alerts,
and records the evidence for the monthly review. The same rules are simulated
deterministically by `scripts/slo-burn-simulate.mjs` so the alert logic is
tested before it pages anyone.

<!-- evidence: scripts/__tests__/slo-burn-simulate.test.mjs -->

## Targets and budget

| SLO | Target | Measurement |
|---|---|---|
| Availability | 99.9% over 30 days | Share of 60-second probes returning an expected HTTP status inside the timeout |
| Latency | p95 ≤ 1000 ms | Nearest-rank p95 over the trailing 60 minutes |
| Error budget | 43.2 minutes per 30 days | `(1 - availability) / (1 - target)`; 100% = budget exhausted |

At one probe per minute a 30-day window holds 43,200 samples. One failed
probe is 2.3% of the monthly budget, which is why a single failure is a warn
and a sustained failure is a page.

## Alert rules

Implemented in `scripts/slo-synthetic.mjs`; thresholds live in
`ops/synthetic-checks.json` (`burnRate`).

| Alert | Condition | Severity | Runbook |
|---|---|---|---|
| `fast-burn` | 1 h burn ≥ 14.4 **and** 5 min burn ≥ 14.4 **and** ≥ 2 failed probes in 5 min | Page | Declare Sev1/Sev2, check the last deploy, roll back if correlated |
| `slow-burn` | 6 h burn ≥ 6 **and** 30 min burn ≥ 6 **and** ≥ 2 failed probes in 30 min | Page | Declare Sev2, inspect error rate and provider status |
| `ticket-burn` | 3 d burn ≥ 1 **and** 6 h burn ≥ 1 **and** ≥ 2 failed probes in 6 h | Ticket | Open a ticket, review at the weekly SLO review |
| `probe-down` | Last 2 consecutive probes failed | Page | Treat as an outage until proven otherwise; check from a second network |
| `latency` | 1 h p95 > 1000 ms **and** ≥ 2 slow probes in 5 min | Page | Declare Sev2, check database and provider latency |
| `latency` (warn) | 1 h p95 > 1000 ms with fewer than 2 slow probes in 5 min | Warn | Watch the next probes |
| `single-failure` | 1 failed probe in 5 min (below the page threshold) | Warn | Watch; page only if a second probe fails |
| `budget-exhausted` | 30-day burn ≥ 1 with at least 80% window coverage | Page | Freeze non-urgent changes, review the month's incidents |
| `no-data` | No probe sample in the last 5 minutes | Warn | Check the prober and the workflow schedule; do not report uptime |

Burn rules are evaluated only when the recorded series covers at least 50% of
the rule's long window, so a fresh state file cannot page on a few early
failures. `budget-exhausted` requires 80% coverage of the 30-day window.

## 30-day schedule

| Day | Planned event | Expected alerts |
|---|---|---|
| 1–4 | Healthy baseline (0.005% random probe failures, p95 ~156 ms) | None (occasional `single-failure` warn only) |
| 5 | 8-minute total outage at 10:00 UTC | `fast-burn`, `probe-down` page |
| 12 | 30-minute latency degradation (2.4 s) at 14:00 UTC | `latency` page |
| 19 | 60 minutes at 20% errors at 07:00 UTC | `slow-burn` page |
| 26 | One failed probe at 05:00 UTC | `single-failure` warn, no page |
| Daily | Probe report JSON archived; budget and burn recorded | — |
| Weekly | SLO review: alerts, budget, open actions | — |
| Day 30 | 30-day report: availability, budget remaining, alerts, misses | — |

Success criteria: every planned incident is detected inside its window, no
page fires outside a planned incident, the 30-day error budget stays
positive, and the latency SLO holds.

## Simulated result (2026-12-27)

Command:

```bash
node scripts/slo-burn-simulate.mjs --json
```

Result: **GREEN** — 30 days, 43,200 samples, availability **0.999421**
(target 0.999), error budget remaining **42.13%**, p95 **156 ms** (target
1000 ms), 0 missed incidents, 0 unexpected pages. All four planned incidents
fired their expected alerts; the day-26 single failed probe produced only a
`single-failure` warn.

The simulation is deterministic for a fixed seed (`--seed 20261227`). A plan
whose expected alert cannot fire, or whose outage exhausts the budget, is
reported as not green and exits 1.

## Live operation

- **Config:** `ops/synthetic-checks.json` (targets, timeouts, SLOs, burn
  thresholds). Verify the target URLs before enabling the schedule.
- **State:** a JSON file (`dirgha.slo-synthetic-state/v1`) holding the
  trailing samples; keep it on a persistent volume or workflow cache.
- **Run once:**

  ```bash
  node scripts/slo-synthetic.mjs --config ops/synthetic-checks.json \
    --state state/slo-state.json --json
  ```

  Exit 0 when no page fired, 1 when at least one page fired, 2 on a usage or
  config error. `--loop <n> --interval-seconds <s>` runs several probe rounds
  in one invocation and saves state after every round. A webhook URL can be
  set with `--webhook-url` or `DIRGHA_SLO_WEBHOOK_URL`; the URL is never
  printed.
- **Schedule:** `.github/workflows/slo-synthetic.yml` runs every 5 minutes
  and on demand. Each run probes every 60 seconds for 5 rounds
  (`--loop 5 --interval-seconds 60`, about 4 minutes) so the alert rules keep
  60-second resolution even though the Actions cron minimum is 5 minutes. It
  skips honestly unless the repository variable `DIRGHA_SYNTHETIC_ENABLED` is
  `true`, so no workflow fails before the hosted target is configured.
  `DIRGHA_SYNTHETIC_CONFIG` can point at another config file; the probe state
  is carried between runs in the Actions cache.
- **Status page:** feed the probe report to `scripts/status-page.mjs`
  ([`STATUS-PAGE.md`](STATUS-PAGE.md)).
- **Escalation:** the alert severity maps to the incident tiers in
  [`INCIDENT-RESPONSE-COMMS.md`](INCIDENT-RESPONSE-COMMS.md) §2.

## What the plan does not measure

- Per-workspace or per-tenant availability; the probes are external and
  synthetic.
- Provider response time, model time-to-first-token or queue wait.
- Client-side failures or customer network issues.
- Uptime for periods with no probe data; those are reported as no data.
