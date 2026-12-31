# Cerebrium adapter — design

**Status:** design only. No Cerebrium API client exists; `dirgha deploy
--target cerebrium` prints a plan and makes no network call. Everything about
Cerebrium below comes from its public docs and pricing page read on
31 December 2026; field names must be re-checked against the live docs when
the adapter is implemented.

## 1. What the adapter is for

The Kubernetes targets run the whole control plane inside the customer's
cluster. The Cerebrium target covers the other case: a team that wants the
**gate** and **GPU-bound jobs** (evaluation runs, code-scan batch jobs,
model-bound steps) without operating a cluster, paid per second and scaled to
zero.

Cerebrium runs Python HTTP services described by `cerebrium.toml` and exposes
them at `https://api.cerebrium.ai/v4/p-<project>/<app>/<endpoint>`. So the
adapter has two apps:

| App | Compute | Role |
|---|---|---|
| `dirgha-gate` | CPU (`compute = "CPU"`) | Stateless gate endpoint: one request in, one deny-wins decision out, signed receipt returned |
| `dirgha-worker` | GPU (`compute = ["HOPPER_H100", "AMPERE_A100_80GB", "ADA_L40S"]`) | Runs one bounded GPU job per invocation and returns its artifacts + receipt |

A local or in-VPC `dirgha` control plane keeps policy, approvals and ledger
state; Cerebrium holds only stateless execution. The control plane signs the
request; the app verifies the token and returns a receipt that the control
plane records.

## 2. Configuration the adapter generates

```toml
# dirgha-gate/cerebrium.toml
[cerebrium.deployment]
name = "dirgha-gate"
python_version = "3.12"
disable_auth = false            # never expose the gate without the token
include = ["main.py", "cerebrium.toml"]
exclude = [".*"]
use_uv = true

[cerebrium.runtime.custom]
port = 8000
entrypoint = ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]
healthcheck_endpoint = "/health"
readycheck_endpoint = "/ready"

[cerebrium.hardware]
cpu = 2
memory = 4.0
compute = "CPU"

[cerebrium.scaling]
min_replicas = 1                # the gate is latency-critical; keep one warm
max_replicas = 10
replica_concurrency = 50
scaling_metric = "concurrency_utilization"
scaling_target = 70
cooldown = 30
```

```toml
# dirgha-worker/cerebrium.toml
[cerebrium.deployment]
name = "dirgha-worker"
python_version = "3.12"
disable_auth = false
use_uv = true

[cerebrium.hardware]
cpu = 8
memory = 32.0
compute = ["HOPPER_H100", "AMPERE_A100_80GB", "ADA_L40S"]   # preference list
gpu_count = 1
region = "global"               # or a pinned region for data residency

[cerebrium.scaling]
min_replicas = 0                # scale to zero between runs
max_replicas = 1                # per-tenant cap (see §6)
replica_concurrency = 1         # one GPU job per replica
cooldown = 60
response_grace_period = 1800

[cerebrium.dependencies.pip]
# pinned per release; no "latest"
```

`compute` accepts a preference list, so one app can land on H100 with A100 and
L40S as fallback when H100 capacity is tight. `dirgha deploy` would write
these two files from the deploy request (`--target cerebrium --gpu h100,a100`;
the exact CLI mapping is still open, see §8).

## 3. Cold start

Cerebrium's own benchmarks quote 2–4 second cold starts across GPU types, with
1–3 second container scaling and snapshot restore for faster boot. That is the
platform floor; the adapter's job is not to add to it.

| Source of added latency | Mitigation in the adapter |
|---|---|
| Image size (CUDA + torch + weights) | Slim base image (`docker_base_image_url`), only the pinned wheels in the build, model weights downloaded at boot or from a mounted volume rather than baked in |
| Model load inside the handler | Load at module import so the ready check only passes once the model is resident; `readycheck_endpoint = "/ready"` keeps the load balancer away until then |
| First request after idle | `min_replicas = 1` for the gate; workers keep `min_replicas = 0` and report `cold_start_ms` from the first request so the ledger can tell warm from cold runs |
| Build/deploy time | `use_uv = true` and a locked dependency file; `deployment_initialization_timeout` raised only as far as the model load needs |
| Cold-start failures | `healthcheck_endpoint` wired so a hung boot is restarted by the platform; the adapter records the attempt and never silently retries a paid run |

Receipt fields the adapter must return: `cold_start_ms`, `queue_ms`,
`billed_ms`, `gpu` (the class that actually ran, not the preferred one).

## 4. Isolation

Cerebrium isolates app instances at the container level; the adapter adds the
application boundary on top:

- **One app per tenant.** The app name carries the tenant (`dirgha-<tenant>`),
  so a misrouted request cannot cross tenants. A shared app is not offered.
- **No tenant state in the image.** The image is the generic worker; tenant
  keys, prompts, datasets and outputs arrive per request and are written only
  to the invocation's ephemeral disk.
- **Auth is never disabled.** `disable_auth = false` on both apps; the gate
  accepts only a short-lived, single-use token signed by the control plane
  (`sub`, `tenant`, `run_id`, `exp`), and refuses a missing or expired token
  before any policy work.
- **Secrets** are set in the Cerebrium dashboard / CLI secret store, never in
  `cerebrium.toml` and never in the repository.
- **No outbound network by default.** A worker gets no credentials other than
  its own token; artifact upload goes back to the control plane. Egress
  filtering must be verified against what Cerebrium offers in the region
  chosen.
- **Digest evidence.** The control plane pins the app revision returned by
  each deploy and records it in the run receipt, so a silent redeploy is
  visible in the ledger.
- **Hard caps per invocation.** Maximum wall time enforced by the handler,
  `max_replicas` and `replica_concurrency` capped per tenant, so one tenant
  cannot expand the shared quota.

## 5. GPU classes and scaling

| Tier | `compute` value | Listed price (31 Dec 2026) | Adapter use |
|---|---|---|---|
| Hopper H100 | `HOPPER_H100` | $0.000944/s (~$3.40/hr) | Default for eval and scan batch jobs |
| Ampere A100 80GB | `AMPERE_A100_80GB` | $0.000583/s (~$2.10/hr) | Fallback when H100 is unavailable; cheaper long jobs |
| L40S | `ADA_L40S` | $0.000542/s (~$1.95/hr) | Long, memory-heavy batch jobs that do not need H100 bandwidth |
| L4 / T4 | `ADA_L4` / `TURING_T4` | $0.000222/s / $0.000164/s | Small utility jobs |

Prices are from the Cerebrium pricing page on 31 December 2026: GPU per
second, plus CPU and memory per second, plus build metering (billed per
second at $0.08/min for the build step). `compute_tier = "protected"` is
billed at 2× the interruptible rate and buys an interruption guarantee — the
adapter defaults to `interruptible` for batch jobs and lets the operator opt
into `protected` per app.

Scaling shape:

- **Gate (CPU):** warm floor of one replica, `replica_concurrency` 50,
  `scaling_metric = "concurrency_utilization"`, scale on concurrent requests.
- **Worker (GPU):** `min_replicas = 0`, `replica_concurrency = 1`, scale on
  concurrency; `max_replicas` is the per-tenant budget guard (one H100 at
  100% duty is about $2.45/day-hour — see §6 for the ceiling math).
- **Preference list, not a hard pin:** H100 → A100 → L40S lets the platform
  place a run where capacity is, at the cost of run-to-run variance the
  receipt records.
- **Region:** default `global`; pin `region` when the tenant's policy lock has
  a residency requirement (`gpuMarket.allowedJurisdictions` in the org policy).

## 6. Pay-per-second accounting

Cerebrium bills compute while a replica is processing: GPU-seconds,
CPU-seconds, memory-seconds, plus build time. The adapter turns each run into
a ledger entry the control plane can cap and audit.

Per-run cost:

```
usd = gpu_count * gpu_rate * billed_s
    + cpu_rate * cpu * billed_s
    + mem_rate * memory_gb * billed_s
    + build_usd                      # build metered separately, amortised per deploy
```

Worked examples at the 31 December 2026 listed rates (GPU only; CPU and
memory add a fraction):

| Run | Seconds | Cost |
|---|---|---|
| One gate decision on CPU | 0.02 s | negligible (CPU + memory only) |
| A100 80GB, 12 s batch job | 12 s | $0.0070 |
| 1,000 × A100 80GB, 12 s | 12,000 s | $7.00 |
| H100, 60 s | 60 s | $0.057 |
| H100, 3,600 s (an hour of work) | 3,600 s | $3.40 |

Guards the adapter enforces before dispatch:

1. **Per-run ceiling** from the control plane (`max_cost_usd` on the job;
   the org policy lock also carries `gpuMarket.maxHourlyUsd`).
2. **Max wall time per invocation**, so a stuck handler cannot bill forever.
3. **`max_replicas` per tenant**, so burst concurrency cannot multiply spend.
4. **Pre-dispatch estimate** is written into the receipt before the call; the
   post-run `billed_s` comes back from the invocation and the ledger records
   both.
5. **Scale to zero** for workers between jobs; the gate's warm replica is the
   only standing cost and is reported daily.

## 7. Adapter contract (to implement)

A small module `src/deploy/cerebrium-adapter.ts` behind the existing
`dirgha deploy --target cerebrium` surface:

```ts
interface CerebriumAdapter {
  plan(request: DeployRequest): DeployPlan;                    // already shipped
  render(request: DeployRequest): RenderedFile[];              // two cerebrium.toml files
  deploy(request: DeployRequest): Promise<{ app: string; revision: string }>;
  status(request: DeployRequest): Promise<{ replicas: number; revision: string }>;
  invoke(request: DeployRequest, job: JobEnvelope): Promise<RunReceipt>;
  destroy(request: DeployRequest): Promise<void>;
}
```

Nothing in this interface runs today: the plan path in
`src/deploy/targets.ts` returns `status: "spec"` and the CLI stops there.

## 8. Open questions before implementation

- The exact CLI shape for GPU choice and tenant binding (`--gpu`, `--tenant`):
  the plan above assumes a preference list, not a single class.
- Egress filtering options per region (needed for the "no outbound network"
  isolation claim).
- Whether one app per tenant hits a project app limit, and what the per-account
  GPU concurrency caps are on the plan the team is on.
- How a signed receipt from a Cerebrium invocation is returned to the control
  plane without a callback URL (the control plane is local-first and often has
  no inbound reachability).
