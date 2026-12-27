# Status page generator

`scripts/status-page.mjs` turns a status document — or a synthetic-probe
report plus an incident file — into a self-contained `index.html` and a
machine-readable `status.json` feed. The HTML has no external scripts, styles,
fonts or images, so it can be hosted on any static host or opened from disk.

<!-- evidence: scripts/__tests__/status-page.test.mjs -->

## Honesty rules

- A component with no probe data is **No data** (`unknown`), never
  operational.
- Periods without samples are shown as no data, not as uptime: when the
  recorded series covers less than 80% of the window, the availability cell
  reads **Insufficient data** with the coverage percentage instead of a
  percentage that would look like uptime.
- Resolved incidents come from the recorded incident file only; the generator
  never invents or backfills history.
- With no incidents recorded, the page says "No incidents recorded in the last
  30 days."
- The footer states the source and the no-backfill rule on every page.

## Generate from synthetic probes

```bash
node scripts/slo-synthetic.mjs --config ops/synthetic-checks.json \
  --state state/slo-state.json --json > probes.json
node scripts/status-page.mjs --from-probes probes.json \
  --config ops/synthetic-checks.json --incidents incidents.json \
  --maintenance maintenance.json --out status-site
```

This writes `index.html` and `status.json` into the output directory. Omit
`--incidents` or `--maintenance` when there are none.

## Generate from a status document

```bash
node scripts/status-page.mjs --input status.json --out status-site
node scripts/status-page.mjs --check --input status.json
```

`--check` validates the document without writing files. Exit codes: 0 ok,
1 invalid input, 2 usage error.

## Status document (`dirgha.status-page/v1`)

```json
{
  "schema": "dirgha.status-page/v1",
  "service": "Dirgha hosted control plane",
  "generatedAt": "2026-12-27T13:00:00.000Z",
  "source": "synthetic-probes",
  "components": [
    {
      "id": "api-health",
      "name": "Control-plane API health",
      "status": "operational",
      "description": "GET /api/v1/health",
      "availability": {
        "observed": 0.9997,
        "target": 0.999,
        "windowDays": 30,
        "errorBudgetRemainingPct": 70,
        "samples": 43200,
        "coveragePct": 100
      },
      "latency": { "p95Ms": 210, "targetMs": 1000 },
      "lastSampleAt": "2026-12-27T12:59:00.000Z"
    }
  ],
  "slo": {
    "windowDays": 30,
    "availabilityTarget": 0.999,
    "availabilityObserved": 0.9997,
    "errorBudgetRemainingPct": 70,
    "coveragePct": 100,
    "burnRate": 0.3,
    "state": "healthy"
  },
  "incidents": [],
  "maintenance": []
}
```

Component statuses: `operational`, `degraded`, `partial_outage`,
`major_outage`, `maintenance`, `unknown`. The overall status is the worst
component status; all-unknown stays `unknown`.

When derived from probes, the mapping is:

| Probe state / alert | Component status |
|---|---|
| `probe-down` alert | `major_outage` |
| `budget-exhausted` alert | `partial_outage` |
| `degraded` state | `degraded` |
| `warn` state (single failure, latency warn) | `degraded` |
| `unknown` state (no data) | `unknown` |
| healthy | `operational` |

## Incident record

`incidents.json` is an array of incident objects:

```json
[
  {
    "id": "inc-2026-12-27-01",
    "title": "Elevated 5xx on the control-plane API",
    "severity": "sev2",
    "status": "resolved",
    "startedAt": "2026-12-27T10:00:00.000Z",
    "resolvedAt": "2026-12-27T10:42:00.000Z",
    "affectedComponents": ["api-health"],
    "updates": [
      {
        "at": "2026-12-27T10:05:00.000Z",
        "status": "investigating",
        "message": "Investigating elevated 5xx responses."
      },
      {
        "at": "2026-12-27T10:42:00.000Z",
        "status": "resolved",
        "message": "Rolled back the bad deploy; error rate back to baseline."
      }
    ]
  }
]
```

`severity` is `sev1`–`sev4`; `status` is `investigating`, `identified`,
`monitoring` or `resolved`. Active incidents (anything not `resolved`) are
shown in the Active incidents section; resolved incidents stay in the history
for 30 days after `resolvedAt`.

## Maintenance record

`maintenance.json` is an array of maintenance windows:

```json
[
  {
    "id": "mnt-2026-12-29-01",
    "title": "Database upgrade",
    "startsAt": "2026-12-29T02:00:00.000Z",
    "endsAt": "2026-12-29T04:00:00.000Z",
    "status": "scheduled",
    "description": "Brief restart during the preferred maintenance window."
  }
]
```

`status` is `scheduled`, `in_progress` or `completed`; completed windows are
not shown.

## Publishing

The repository does not publish a hosted status page. An operator copies
the generated `index.html` and `status.json` to the static host of their
choice; the page links to `status.json` relative to itself. Until a
hosted page is published, the same facts go in the customer notice described
in [`INCIDENT-RESPONSE-COMMS.md`](INCIDENT-RESPONSE-COMMS.md).
