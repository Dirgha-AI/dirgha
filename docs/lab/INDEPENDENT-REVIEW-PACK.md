# Dirgha Lab independent review pack

This pack is for an external or independent reviewer of the Dirgha Lab
foundation. It states what to review, where the evidence lives, how to
reproduce the current results, what is already known, and what is worth trying
to break.

`SECURITY-REVIEW.md` is the maintainers' internal self-audit. It is **not** an
independent review. Nothing here claims that an external review has happened
or that the code is certified.

## 1. Scope

In scope:

- `packages/lab-*` - contracts, compiler, simulator, runtime, evidence,
  drivers, ops, shadow, assay, supervised, optimize, bench, campaign,
  conformance, packs, protocols, fleet, console, SDK;
- `src/modules/lab` - the physical-action policy and evidence adapter;
- `docs/lab/*` - architecture, driver conformance, fleet operations, protocol
  packs, console, quickstart;
- `examples/lab-*` - reference workcells and a protocol pack;
- `scripts/lab-*` - Lab SBOM and secrets scan.

Out of scope: the Dirgha core platform, gateway, Lokahi policy engine, native
host, Rust/WASM crates, third-party dependencies, real instrument hardware,
operational and regulatory controls. See `SECURITY-REVIEW.md` section 8.

## 2. How to get the code

The reviewed base is commit `48d6360`
(`feat(lab): harden release with SBOM OTA and 60 protocols`).

```bash
git clone <DIRGHA_REPOSITORY_URL> dirgha-lab
cd dirgha-lab
git checkout 48d6360
npm ci
```

Part of the Lab surface referenced by the self-audit (the operations console,
RBAC/tenancy/entitlements/audit export) was still uncommitted in the working
tree when the review was written. A reviewer should ask the maintainers for the
exact tree or commit that supersedes it and record the hash. Uncommitted paths
are marked **(working tree)** in the evidence index; they cannot be addressed
with `git show <commit>:<path>` yet.

Environment used for the recorded results: Windows, Node.js 22+, npm.
`npm ci` is the only network step; every Lab run after it is offline.

## 3. Threat model summary

Full tables are in `SECURITY-REVIEW.md` section 3. In one paragraph: Lab
executes protocol-driven actions against simulated or real instruments, driven
by model output that is not trusted. Protocols, workcells, packs and fleet
manifests are untrusted JSON. Instrument HTTP responses are untrusted device
data. Evidence bundles carry integrity claims signed with Ed25519 by default
(legacy HMAC or unsigned-dev require explicit development-only opt-in). Fleet releases are sealed with Ed25519
key and recorded in local state files. The console serves artifacts over a
loopback-only HTTP socket. The npm package set is part of the shipped product.

The seven primary boundaries:

| ID | Boundary | Attacker position |
|---|---|---|
| B1 | Model output → Lab policy | Prompt injection or a compromised agent |
| B2 | JSON input → validators/compiler | A malicious protocol, pack or manifest |
| B3 | Driver ↔ instrument HTTP | A hostile or buggy device on the network |
| B4 | Evidence ↔ signing keys | Someone who can rewrite a bundle |
| B5 | Fleet release/state | Someone with the signing private key or local file access |
| B6 | Console HTTP | Any local process or a malicious web page |
| B7 | Package supply chain | A compromised dependency or registry |
| B8 | Principal/tenant (extension) | A caller with a forged or cross-tenant identity |

## 4. Evidence index

All paths are relative to the repository root. "48d6360" means the file is
tracked at the base commit and can be retrieved with
`git show 48d6360:<path>`.

### Contracts and input validation (B2)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-contracts/src/index.ts` | 48d6360 | Frozen protocol/experiment/observation/outcome/capability validators |
| `packages/lab-contracts/src/evidence.ts` | 48d6360 | Campaign manifest/receipt/bundle validation |
| `packages/lab-contracts/src/driver.ts` | 48d6360 | Driver identity, health, calibration and result contracts |
| `packages/lab-contracts/src/compiler.ts` | 48d6360 | Compiled protocol contract |
| `packages/lab-contracts/schemas/*.json` | 48d6360 | Canonical JSON Schemas |
| `packages/lab-compiler/src/index.ts` | 48d6360 | Parameter resolution, range checks, physical+low-risk rejection |
| `packages/lab-packs/src/index.ts` | 48d6360 | Pack loader, review and local submission |
| `packages/lab-protocols/src/index.ts` | 48d6360 | Versioned protocol catalog |

### Drivers and transport (B3)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-drivers/src/transport.ts` | 48d6360 | URL guard, timeout, redirect refusal, response cap, redaction |
| `packages/lab-drivers/src/opentrons.ts` | 48d6360 | Identity/health checks, shadow no-actuation, supervised stop only |
| `packages/lab-drivers/src/simulated.ts` | 48d6360 | Deterministic simulated instruments |
| `packages/lab-drivers/tests/*.ts` | 48d6360 | Driver behavior tests |

### Runtime, supervised execution and policy (B1, B4)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-runtime/src/index.ts` | 48d6360 | Mock runtime, approval gate, hash-chained audit |
| `packages/lab-supervised/src/index.ts` | 48d6360 | Approval-gated execution, reservations, evidence sealing |
| `packages/lab-shadow/src/index.ts` | 48d6360 | Shadow runner that never calls `LabDriver.execute()` |
| `src/modules/lab/index.ts` | 48d6360 | Fail-closed physical policy, bundle verification |
| `packages/lab-contracts/src/runtime.ts` | 48d6360 | `LabCommand` / `LabRuntime` contract |

### Evidence and keys (B4)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-evidence/src/index.ts` | LB4 | Ed25519-default sealing and verification, trust store, chain checks |
| `packages/lab-evidence/src/canonical.ts` | 48d6360 | Strict canonical JSON, SHA-256 helpers |
| `packages/lab-evidence/tests/evidence.test.ts` | 48d6360 | Tamper and signature tests |
| `docs/lab/QUICKSTART.md` | 48d6360 | Key custody guidance for deployments |

### Fleet (B5)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-fleet/src/release.ts` | LB4 | Ed25519 sealing, trust store verification, legacy HMAC explicit opt-in |
| `packages/lab-fleet/src/state.ts` | 48d6360 | Atomic save/load/restore |
| `packages/lab-fleet/src/update.ts` | 48d6360 | Fail-closed apply, downgrade refusal |
| `packages/lab-fleet/src/rollback.ts` | 48d6360 | Semver-gated rollback planning |
| `docs/lab/FLEET-OPERATIONS.md` | 48d6360 | Operator model and key custody warning |

### Console (B6)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-console/src/server.ts` | working tree | Loopback bind, Host check, GET-only routes, root confinement |
| `packages/lab-console/src/paths.ts` | working tree | Request path normalization and rejection |
| `packages/lab-console/src/scan.ts` | working tree | Bounded scan, symlink skip, size/depth caps |
| `packages/lab-console/src/page.ts` | working tree | Inline UI, `textContent` rendering, CSP |
| `packages/lab-console/tests/console.test.ts` | working tree | Console test suite |
| `docs/lab/OPERATIONS-CONSOLE.md` | working tree | Console trust model and endpoints |

### Ops, RBAC, tenancy, audit (B8)

| Path | Commit | What it shows |
|---|---|---|
| `packages/lab-ops/src/rbac.ts` | working tree | Fail-closed role/permission matrix |
| `packages/lab-ops/src/tenancy.ts` | working tree | Tenant-scoped site registry |
| `packages/lab-ops/src/entitlements.ts` | working tree | Feature gating, default off |
| `packages/lab-ops/src/audit-export.ts` | working tree | Chained audit JSONL and manifest verification |
| `packages/lab-ops/tests/{rbac,tenancy,entitlements,audit-export}.test.ts` | working tree | Behavior tests |

### Supply chain and secrets (B7)

| Path | Commit | What it shows |
|---|---|---|
| `package.json` | 48d6360 | Scripts, overrides, optional dependencies |
| `packages/lab-*/package.json` | 48d6360 | Every Lab package declares zero dependencies |
| `scripts/lab-sbom.mjs` | 48d6360 | Deterministic CycloneDX SBOM generation/check |
| `sbom/lab-sbom.cdx.json` | 48d6360 | Committed Lab SBOM |
| `scripts/lab-secrets-scan.mjs` | working tree | This review's secrets scanner and self-test |

### Architecture

| Path | Commit | What it shows |
|---|---|---|
| `docs/lab/FOUNDATION.md` | 48d6360 | Wave history and non-goals |
| `docs/lab/DRIVER-CONFORMANCE.md` | 48d6360 | Driver contract, safety rules, contribution gate |
| `docs/lab/PROTOCOL-PACKS.md` | 48d6360 | Pack review and submission boundaries |
| `docs/lab/FLEET-OPERATIONS.md` | 48d6360 | Fleet operations and no-OTA boundary |
| `docs/lab/QUICKSTART.md` | 48d6360 | Offline reference runs and deployment notes |
| `docs/lab/SECURITY-REVIEW.md` | working tree | Maintainers' self-audit (starting point, not a verdict) |

## 5. Reproduction commands

Run from the repository root. The first two were executed for this pack; the
rest were not run in this pass and are listed so a reviewer can run them.

Recorded results:

```bash
node scripts/lab-secrets-scan.mjs --self-test
# lab secrets scan self-test: 17/17 passed   (exit 0)

node scripts/lab-secrets-scan.mjs --json
# {"ok":true,"scanned":289,"findings":[]}    (exit 0)
```

Build and type gates:

```bash
npm run build:lab-sdk
npm run typecheck:lab
npm run test:lab
```

Relevant focused suites:

```bash
npx vitest run --config vitest.offline.config.ts packages/lab-evidence/tests packages/lab-drivers/tests packages/lab-fleet/tests packages/lab-sdk/tests
npx vitest run --config vitest.offline.config.ts packages/lab-console/tests
npx vitest run --config vitest.offline.config.ts packages/lab-ops/tests
npx vitest run --config vitest.offline.config.ts examples/lab-workcell/reference-pack.test.ts
```

Supply chain:

```bash
npm run lab:sbom:check
```

End-to-end offline demo (writes into a fresh directory, refuses to overwrite):

```bash
node bin/dirgha.mjs lab demo ./review-demo
node bin/dirgha.mjs lab conformance simulated-liquid-handler
node bin/dirgha.mjs lab conformance simulated-plate-reader
```

Protocol pack:

```bash
node bin/dirgha.mjs lab pack review examples/lab-protocol-pack/protocol-pack.json
node bin/dirgha.mjs lab pack bundle examples/lab-protocol-pack/protocol-pack.json
```

Fleet sealing and verification with a throwaway test key (never use a real
key here; the key below is deliberately fake):

```bash
# bash (Ed25519; generate a throwaway key pair first)
DIRGHA_FLEET_PRIVATE_KEY_FILE=./dev-private.pem node bin/dirgha.mjs lab fleet seal <release.json> > sealed.json
DIRGHA_FLEET_PUBLIC_KEY_FILE=./dev-public.pem node bin/dirgha.mjs lab fleet verify sealed.json

# Legacy development-only HMAC requires explicit opt-in
DIRGHA_FLEET_HMAC_KEY=dev-only-not-a-secret node bin/dirgha.mjs lab fleet seal <release.json> --allow-legacy-hmac > sealed.json
DIRGHA_FLEET_HMAC_KEY=dev-only-not-a-secret node bin/dirgha.mjs lab fleet verify sealed.json --allow-legacy-hmac
```

Console (loopback, read-only):

```bash
npx tsc -p packages/lab-console/tsconfig.json
node packages/lab-console/dist/packages/lab-console/src/cli.js <artifact-root> --port 7317
```

Evidence verification, after generating a bundle with the quickstart flow in
`docs/lab/QUICKSTART.md` section 4:

```bash
node bin/dirgha.mjs lab verify examples/lab-workcell/out/shadow/evidence.json
```

## 6. Known limitations

These are inherited from the self-audit and should shape expectations:

- **This is not an external review.** The self-audit was AI-assisted and
  maintainer-directed; treat its findings as leads, not conclusions.
- **The tree moves.** Several reviewed files were uncommitted and are still
  changing. Pin a commit hash and re-check anything marked (working tree).
- **No hardware.** The Opentrons driver's real paths (network identity,
  supervised stop) were not exercised against a robot.
- **No dynamic testing in this pass.** No fuzzing, property testing of the
  parsers, browser testing of the console, or load testing was performed.
- **Windows host.** POSIX-specific behavior (file modes, path casing,
  symlinks) is not covered by the recorded runs.
- **Dev-grade opt-ins remain weak.** `hmac-sha256-dev` and `unsigned-dev`
  require explicit opt-in and are development schemes, not production identity;
  Ed25519 is the default for evidence, fleet releases and audit exports.
- **The console is unauthenticated by design.** Its safety rests entirely on
  the loopback bind and a single-user host.
- **Authorization libraries are not wired into execution paths yet.**
- **Heuristic secret scanning.** A clean scan does not prove the absence of
  secrets.
- **Out of scope:** platform core, third-party dependencies, operational
  security, and regulatory validation.

## 7. What an independent reviewer should try

Concrete, adversarial starting points, grouped by boundary. Any deviation from
the expected behavior in the right column is worth a report.

### B1 - model output and policy

- Submit `lab.execute` with a valid-looking `protocol_sha256`, `instrument_id`,
  `sample_ids`, `approval_ref`, but `approvals: []`. Expect `ESCALATE`
  (`LAB_APPROVAL_REQUIRED`).
- Submit the same with approvals but `risk: "low"` on a physical action.
  Expect `DENY` (`LAB_PHYSICAL_METADATA_UNSAFE`) or a compile-time rejection.
- Set `metadata.risk: "moderate"` while the top-level `risk` is `low` (and the
  reverse). Check which one wins and whether the result is safe.
- Try `target.dataClass: "personal"` and `"clinical"` on a read. Expect denial.
- Try a `lab.`-prefixed unknown tool. Expect `LAB_UNKNOWN_TOOL_DENIED`.
- Try `lab.stop`/`lab.estop` with hostile surrounding metadata. Expect allow.

### B2 - protocol and manifest input

- Malformed JSON, unknown schema, duplicate step IDs, duplicate sample IDs,
  missing `stop_conditions`, empty steps, unknown hazard.
- Very deeply nested `parameters` (10k+ levels): check for stack overflow
  rather than a clean failure.
- Huge arrays and huge files: measure memory and time.
- `__proto__`, `constructor`, `prototype` keys; `-0`, `NaN`, `Infinity`,
  `1e309`, sparse arrays and getters through the programmatic API.
- Protocol parameters with extra undeclared keys: confirm they reach the
  driver's `parameters` unchanged.
- A pack with a valid structure but a protocol that resolves to a physical
  capability: confirm the review does not claim execution approval.

### B3 - driver boundary

- Point the driver at a fake server that returns 10 MB of JSON, then a slow
  body, then a redirect, then invalid JSON. Expect timeout/refusal, and note
  memory behavior (see F-05).
- Configure `http://` with a non-loopback host, credentials in the URL, a
  query string, or a fragment. Expect `INSECURE_URL` before any request.
- Return an identity for a different `instrument_id`. Expect refusal.
- Return secret-shaped headers and fields (`authorization`, `set-cookie`,
  `api_key`, `token`, `password`) and inspect the resulting metadata and
  errors for leaks.
- Return a capability manifest that disagrees with the configured driver and
  try to execute it.
- In shadow mode, assert that the fake server sees zero requests during
  `execute`.

### B4 - evidence and keys

- Take a valid bundle and flip one event payload, reorder events, drop an
  event, change an artifact, change the receipt scheme, and replace the
  signature with valid-shape garbage. Every case must fail.
- Strip the signature from a signed receipt and confirm it is refused.
- Verify an unsigned bundle without `allowUnsigned`; expect failure.
- Try an HMAC key of the wrong type/length, an Ed25519 public key where a
  private key is expected, and a P-256 key. Expect clean refusal, not a crash.
- Verify the same bundle with the wrong key and with a truncated signature.
- Check that the error output never contains the key or the raw signature
  input.

### B5 - fleet

- Seal a manifest, then mutate any field, the scheme, or the signature.
  Expect `ok: false`.
- Apply a sealed release to a state with a downgraded version, a different
  `workcell_id`, or a duplicate workcell. Expect whole-operation refusal and
  an unchanged state.
- Kill the process during `saveFleetUpdateState` and confirm the previous file
  is intact (crash injection).
- Restore from a corrupt backup and confirm the target is untouched.
- Edit the state JSON directly and confirm the loader accepts it (known:
  F-08) or rejects it.
- Verify no command contacts the network (watch a fake member or run with
  network disabled).

### B6 - console

- Traversal payloads for `/api/artifact?path=`: `../`, `%2e%2e%2f`,
  `..%5c`, `C:\Windows\win.ini`, `\\server\share`, `/etc/passwd`, `a/../../b`,
  embedded NUL, and double-encoded forms. Expect 403 or 404, never file bytes.
- `Host` header tricks: `localhost`, `127.0.0.1.evil.test`, `evil.test`,
  missing `Host`, IPv6 forms. Check which are refused.
- Methods: POST, PUT, DELETE, HEAD, OPTIONS. Expect 405 for non-GET (HEAD
  behavior should be noted).
- Artifact content: JSON with huge strings, `<script>` in every field, a
  `__proto__` key, and very deep nesting. Confirm the UI renders it inertly.
- File system: a symlink inside the root pointing outside, a directory with
  thousands of entries, and a file just under/over `maxFileBytes`.
- Race the scan/read window with a symlink swap if you can (F-03).
- Confirm no response header enables caching or cross-origin reads.

### B7 - supply chain

- `npm run lab:sbom:check` and diff `sbom/lab-sbom.cdx.json`.
- Inspect each Lab package manifest for dependencies, install scripts, and
  files outside the intended source.
- `npm pack --dry-run` the root package and inspect what ships under
  `packages/lab-*` and `docs/`.

### B8 - principal and tenancy

- For every role and permission, compare `authorize()` with the documented
  matrix; include unknown roles, empty roles, missing principal fields, and a
  different tenant.
- `TenantRegistry.getSite` with the right site and the wrong tenant: expect
  refusal, not the record.
- Entitlements: an unknown feature must be false; a non-boolean flag must
  throw.
- Audit export: truncate, reorder, edit one entry, edit the manifest. Then
  regenerate both from the edited log and confirm the known limitation
  (F-18) - that is expected, not a bug.

### Cross-cutting

- Try to evade `scripts/lab-secrets-scan.mjs`: split a token across lines,
  base64 it, put it in a comment or a markdown code fence, use a key name it
  does not know. Record what it misses so the coverage claim stays honest.
- Search for `process.env`, `child_process`, `eval`, `new Function`, and
  dynamic `import()` in Lab sources and confirm the self-audit's claims.
- Check that no private key, approval reference, or tenant ID appears in
  generated evidence, reports or examples.

## 8. Reporting

Report privately through the channel in `SECURITY.md` at the repository root
(`hello@dirgha.ai`). Do not open a public issue.

A useful report includes:

- affected path and commit hash;
- the boundary and STRIDE category;
- a minimal reproduction (input file, command, or test);
- observed versus expected behavior;
- impact, including whether physical safety, evidence trust, or tenant
  isolation is involved;
- whether it is already listed in `SECURITY-REVIEW.md` (then say which ID).

Maintainers should triage against the severity scale in
`SECURITY-REVIEW.md` section 1 and update the findings table with the report.
