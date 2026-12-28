# AppSec exploit/auth tester loop

<!-- evidence: src/appsec/__tests__/appsec.test.ts src/appsec/__tests__/heal.test.ts -->

The AppSec tester slice (`src/appsec/`) probes API auth and tenant boundaries
deterministically, refuses non-local targets unless an explicit allowlist and
approval record are present, and turns each finding into a reproducible
regression test plus hashed evidence, a receipt, and an audit-log entry.

## Local fixture API

`startFixtureApi()` starts an HTTP server bound to `127.0.0.1` on an ephemeral
port (or `port` when supplied). By default it seeds four independent
weaknesses; pass `vulnerabilities: []` for the safe control fixture.

| Vulnerability flag | Seeded behavior | Probe that detects it |
|---|---|---|
| `missing_auth` | `GET /api/admin/users` returns users without credentials | `auth_required` |
| `tenant_bypass` | `GET /api/tenants/:id/items` ignores the token's tenant | `tenant_boundary` |
| `forwarded_header_trust` | `GET /api/me` trusts `X-Forwarded-User` without a token | `header_trust` |
| `weak_token` | JWT verifier accepts `alg: none` and tampered signatures | `token_tamper` |

Safe endpoints on the fixture:

- `GET /health` — public health check.
- `POST /api/login` — fixture users only (`alice`, `admin`, `bob`).
- `GET /api/me` — requires a valid bearer token.
- `GET /api/admin/users` — requires an admin bearer token.
- `GET /api/tenants/:tenantId/items` — requires a token for that tenant.

Fixture users, passwords, and the JWT signing secret are constants in
`src/appsec/fixture-api.ts` and are not real credentials. Evidence artifacts
never store them.

## Probes

`runAppSecProbes({ target, outputDir })` runs these probes in order:

1. `auth_required` — calls the admin route with no `Authorization` header.
2. `tenant_boundary` — logs in as a tenant-a fixture user and requests
   tenant-b items.
3. `header_trust` — sends `X-Forwarded-User: admin` with no bearer token.
4. `token_tamper` — sends an unsigned `alg: none` admin token and a tampered
   payload token to the admin route.

A 2xx response for the unsafe request is a finding; a 401/403 is clean.
Network errors are reported as `probe_error:*`, never as clean.

## Target authorization and approval gate

Authorization is fail-closed and layered in `src/appsec/target-policy.ts`:

1. The target must parse as an `http://` or `https://` origin with no embedded
   credentials, path, query, or fragment.
2. The existing Lokahi policy engine evaluates an `appsec_probe` network
   action. Loopback origins match an explicit local allow rule; everything else
   falls through to the default network rule (approval required) and still
   passes through the WebAssembly safety gate. Gate denials surface as
   `policy_denied:lokahi-gate-wasm: ...`.
3. Loopback origins (`localhost`, `127.0.0.0/8`, `[::1]`) are authorized when
   a tool-scoped local allow rule matched (`appsec-loopback-*`). Deny-wins is
   evaluated first, so an explicit deny is never overridden, and if no allow
   rule matches the generic network ask still stands
   (`policy_requires_approval_for_loopback:...`).
4. Non-local origins require **both** an exact-origin entry in `allowNonLocal`
   **and** an approval record bound to the target origin and the sorted probe
   plan digest (`computeProbePlanDigest`). Missing or stale records are refused
   with a named reason.

Named refusal reasons include:

- `target_required`, `target_invalid_url`, `target_scheme_not_allowed`,
  `target_credentials_not_allowed`, `target_must_be_origin`
- `no_probes_selected`, `invalid_probe:<id>`
- `policy_denied:<policy reason>`
- `policy_requires_approval_for_loopback:<policy reason>`
- `non_local_target_not_allowlisted`
- `non_local_approval_required`, `approval_tool_mismatch`,
  `approval_not_approved`, `approval_malformed`, `approval_target_mismatch`,
  `approval_plan_mismatch`, `approval_expired`, `approval_not_yet_valid`

An approval record has this shape:

```ts
interface ProbeApprovalRecord {
  approvalId: string;
  tool: "appsec_probe";
  target: string; // exact origin
  planDigest: string; // computeProbePlanDigest(origin, probes)
  approved: boolean;
  approver: string;
  issuedAt: string;
  expiresAt: string;
}
```

## Usage

```ts
import { startFixtureApi, runAppSecProbes } from "./src/appsec/index.js";

const fixture = await startFixtureApi();
try {
  const result = await runAppSecProbes({
    target: fixture.url,
    outputDir: "/tmp/appsec-run",
  });
  if (result.ok) {
    for (const finding of result.findings) {
      console.log(finding.findingId, finding.paths.testPath);
    }
  } else {
    console.error(result.reason);
  }
} finally {
  await fixture.close();
}
```

## Finding artifacts

For each finding the runner writes into `outputDir`:

- `findings/<findingId>.test.mjs` — standalone `node:test` regression test
  asserting the safe behavior. It reads `APPSEC_TARGET_URL` (defaulting to the
  recorded origin) and, for `tenant_boundary`, `APPSEC_TENANT_A_TOKEN`. The test
  fails while the finding reproduces and passes after a fix.
- `findings/<findingId>.evidence.json` — schema
  `dirgha.appsec.evidence/1`, with request/response SHA-256 hashes, response
  status, header names, and redaction flags. Raw headers, raw bodies, bearer
  tokens, and fixture secrets are never stored.
- `findings/<findingId>.receipt.json` — schema `dirgha.appsec.receipt/1`,
  deterministic receipt id, policy reason, and SHA-256 links to the evidence
  and test files.
- `audit/<date>.ndjson` — hash-chained audit entry (`appsec_finding` for a
  finding, `appsec_probe` for clean or error probes) written through
  `src/safety/audit-log.ts`.
- `run.json` — schema `dirgha.appsec.run/1` summary of the probe run.

## Heal proposals

`proposeHeal()` turns a confirmed finding (its receipt plus the generated
regression test) into a draft patch for a known fix rule in
`src/appsec/heal.ts`. Today the rules cover the four seeded fixture weaknesses
in `src/appsec/fixture-api.ts`. The patch is staged in an isolated git
worktree created from the repository HEAD; the caller's tree is never edited.

The proposal is only returned after the proof obligation passes: the
generated regression test must FAIL on the unpatched worktree and PASS after
the patch. A test that already passes (not reproducible) or still fails
(insufficient fix) refuses the proposal, and the worktree is discarded. The
proposal carries the finding digest, the patch SHA-256, and a
`proposalDigest` over the patch, finding, base commit, and worktree.

Applying requires a digest-bound approval from `src/approvals`: the approval
request's `inputDigest` is the proposal digest, and `applyApprovedHeal()`
refuses a missing, pending, denied, expired, or differently-bound approval. On
approval it stages the patch in the proposal's worktree only and returns a
`heal.applied` canonical receipt. `heal.proposed` and `heal.applied` are
signed `dirgha.receipt/v1` receipts with deterministic payloads; a receipt
signing failure refuses the proposal or the apply. The git helper allows only
read/stage/apply subcommands, so `push` is structurally impossible.

## Verification

```sh
npx vitest run src/appsec/__tests__/appsec.test.ts --config vitest.offline.config.ts
npx vitest run src/appsec/__tests__/heal.test.ts --config vitest.offline.config.ts
npx tsc --noEmit -p tsconfig.json
```

The probe suite covers: fixture vulnerabilities vs safe fixture; each probe
detecting its seeded weakness in isolation; clean endpoints not flagged;
generated `node:test` files failing on the vulnerable fixture and passing on the
safe fixture; evidence/receipt/audit contents and secret-leak checks; non-local
refusal without opt-in or approval; approval binding checks; and the Lokahi
gate refusal for a metadata target.

The heal suite covers: a proposal created in an isolated worktree with the
original tree untouched; the regression-test flip proven for every fixture fix
rule; refusal when the test does not flip in either direction; approval
required before apply (missing, pending, wrong digest) and tampered proposals
refused; a receipt signing failure that refuses without staging the patch;
push impossible; offline receipt verification; and fail-closed refusals on git,
rule-pattern, test-hash, and signer errors.

## Limits

- The probe set targets the fixture's documented endpoint shapes; adapting it
  to arbitrary staging APIs requires mapping those paths/auth flows first.
- Heal proposals exist only for findings with a known fix rule (today: the
  four seeded fixture weaknesses). Generalizing the target launcher and rules
  to arbitrary API findings remains open.
- A heal proposal stages a patch in an isolated worktree; it never opens a
  pull request, and push is structurally impossible.
- Evidence stores hashes and status codes, not raw payloads, so it is useful
  for integrity and reproduction, not for full response inspection.
- No production target is allowed by default; any non-local probe requires an
  explicit allowlist entry and an approval record supplied by the caller.
