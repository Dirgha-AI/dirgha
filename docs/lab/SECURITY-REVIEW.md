# Dirgha Lab security review

Status: **internal self-audit**. This is not an independent review and must not
be presented as one. It was prepared during the Lab security and compliance
work item by an AI-assisted source review under maintainer
direction; every finding still needs human maintainer sign-off.

| Field | Value |
|---|---|
| Review date | 2026-12-16 |
| Base commit | `48d6360` (`feat(lab): harden release with SBOM OTA and 60 protocols`) |
| Scope | Lab packages, the Lab module adapter, Lab docs/examples, Lab scripts |
| Method | Architecture reading, source inspection, targeted searches, secrets scan. No fuzzing, no penetration testing, no hardware. |
| Critical findings | 0 |
| High findings | 0 |
| Medium findings | 8 |
| Low findings | 11 |
| External review | **None performed** |

The working tree also contained uncommitted Lab work when this review was
written (the operations console, RBAC/tenancy/entitlements/audit export, and
other packages). Paths that exist only in the working tree are marked
**(working tree)** below; they are not yet commit-addressable and must be
re-reviewed when they land. The rest of the tree is addressable through the
base commit.

## 1. Scope and method

In scope:

- `packages/lab-*`: contracts, compiler, simulator, runtime, evidence, drivers,
  ops, shadow, assay, supervised, optimize, bench, campaign, conformance,
  packs, protocols, fleet, console (working tree), SDK;
- `src/modules/lab`: the fail-closed physical-action policy and evidence
  adapter;
- `docs/lab/*`: the published Lab architecture and operational guidance;
- `examples/lab-*`: reference workcells and protocol packs;
- `scripts/lab-*`: Lab SBOM and secrets scan.

Out of scope: everything in section 8 ("Not reviewed").

What was actually done:

1. Read `FOUNDATION.md`, `DRIVER-CONFORMANCE.md`, `FLEET-OPERATIONS.md`,
   `PROTOCOL-PACKS.md`, `OPERATIONS-CONSOLE.md` and the SDK/contracts/evidence
   sources.
2. Traced every trust boundary listed in section 2 through the code.
3. Searched Lab sources for process spawning, dynamic evaluation, environment
   reads, and external dependencies.
4. Wrote and ran `scripts/lab-secrets-scan.mjs` against all 289 tracked Lab
   files: `--self-test` passes 17/17 cases and the repository scan reports
   `{"ok":true,"scanned":289,"findings":[]}`.
5. Assigned each finding a severity, evidence path, owner and status.

Not done in this pass, by work-item constraint: the full build, the full test
suite, the console tests, and any run against real instruments. Claims that
depend on those are cited to the existing test suites and docs, not
reproduced here.

Severity scale: **critical** = compromise of physical safety or signing
identity with no barrier; **high** = cross-tenant or unauthenticated compromise
of execution or evidence in a shipped configuration; **medium** = a real
weakness that needs a second condition (local access, dev key, deployment
choice); **low** = hardening, documentation or defense-in-depth.

## 2. Assets and trust boundaries

| ID | Asset | Why it matters | Boundary |
|---|---|---|---|
| A1 | Model/agent output (tool calls, protocol parameters) | Drives what the Lab executes | B1 |
| A2 | Protocol, workcell, pack and fleet manifest JSON | Declares capabilities, hazard and identity | B2 |
| A3 | Instrument HTTP responses, run state, firmware identity | Untrusted device data enters observations and evidence | B3 |
| A4 | Campaign evidence bundles, receipts, audit exports | What an auditor believes happened | B4 |
| A5 | Signing material: fleet HMAC key, campaign HMAC key, Ed25519 private key | Forgery of releases or evidence | B4, B5 |
| A6 | Sealed fleet releases and durable update state | What the fleet believes it runs | B5 |
| A7 | Console artifact root and loopback socket | Displays possibly sensitive artifacts | B6 |
| A8 | npm packages, lockfile, SBOM | What code actually ships | B7 |
| A9 | Principal, role, tenant and entitlement records | Who may act and read | B8 |
| A10 | Audit records and hash chains | Non-repudiation and detection | B4, B8 |

Boundaries:

- **B1** model output → Lab policy and tool dispatch.
- **B2** external JSON → validators, compiler, pack loader.
- **B3** driver → instrument HTTP API (and instrument → driver responses).
- **B4** evidence construction/verification ↔ signing keys.
- **B5** sealed release + update state → fleet bookkeeping.
- **B6** console HTTP server → browser/local client.
- **B7** package source → installed artifact.
- **B8** operator/principal → RBAC and tenant-scoped resources.

## 3. STRIDE per boundary

Legend: "Control" is what exists today; "Gap" references findings in section 5.

### B1 - Untrusted model output → Lab actions

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Model claims an instrument or capability it was not granted | Compiler resolves instrument/capability from the workcell manifest, not from model text; `MockLabRuntime` rejects capability metadata mismatch (`CAPABILITY_METADATA_MISMATCH`) | None found inside a run; the workcell manifest itself is operator-supplied |
| Tampering | Model invents `protocol_sha256`, sample IDs or `approval_ref` | `src/modules/lab` requires 64-hex protocol hash, instrument ID, non-empty sample IDs, `approval_ref`, and non-empty approvals before `lab.execute` | `approval_ref` authenticity is not checked (F-10) |
| Repudiation | Agent denies it requested an action | `afterAction` emits an outcome evidence ref; campaign evidence is hash-chained | The Lab module artifact is unsigned dev (`lab-module-unsigned-dev`, F-14) |
| Information disclosure | Model receives instrument or artifact data it should not see | Personal/clinical data classes are denied; transport sanitizes metadata; console is local-only | Console has no auth (F-01) |
| Denial of service | Enormous protocol or parameter tree | Structural validation, canonical JSON, compiler range checks | No explicit step/size cap (F-12) |
| Elevation of privilege | Forge a low-risk physical action | Compiler rejects physical+low risk; policy re-checks risk/reversibility metadata; runtime requires `approval_ref` | Approval verification (F-10) |

### B2 - Protocol, workcell, pack and fleet manifest input

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Pack claims an author, licence or protocol identity it does not own | Structural checks, unique `(protocol_id, version)`; canonical `manifest_sha256` | No signature or provenance on packs (F-17) |
| Tampering | Manifest is edited after review | Deterministic review hash covers canonical manifest; submissions are local only | Nothing binds a stored review to the file a user later executes (F-17) |
| Repudiation | Author disputes a submission | Canonical hash and stable check IDs in the review | Unsigned |
| Information disclosure | Secrets embedded in metadata or examples | Heuristic secrets scan over tracked Lab files; transport redaction | Validators do not inspect metadata content (F-19) |
| Denial of service | Deeply nested or huge JSON | Cycle detection, catch-all failure paths in compiler and evidence verification, console size and depth caps | CLI loaders read whole files without a size cap (F-12) |
| Elevation of privilege | `__proto__` or getter tricks in JSON | `canonicalSnapshot` round-trips through `JSON.parse` so `__proto__` stays an own data property; `isRecord` checks prototypes; no `eval`/`new Function` | No gap found |

### B3 - Driver boundary (instrument HTTP API)

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Rogue device impersonates a robot | Configured base URL; returned identity must match the configured `instrument_id`; HTTPS uses system TLS | No client auth or certificate pinning (F-15) |
| Tampering | Malicious response injects observations or artifacts | Response validators; finite numbers; sha256 shapes; metadata sanitized | Redaction is heuristic, not a guarantee |
| Repudiation | Device denies receiving a stop | `stop()` attempted, conformance always attempts it; shadow sets a local flag | No independent device-side log (deployment responsibility) |
| Information disclosure | Credentials in headers or bodies reach evidence | Header allow-list; `sanitizeMetadata` redacts secret-shaped keys/values; URL must not contain credentials or query | Sanitizer is best-effort |
| Denial of service | Huge, slow or endless response | 10 s timeout, `redirect: "error"`, 1 MiB cap | Cap is applied after the body is fully buffered (F-05) |
| Elevation of privilege | Shadow mode actuates, or a read capability drives hardware | Shadow returns `SHADOW_MODE_NO_ACTUATION` before any request; supervised supports only `safety_stop`; action metadata must match declared capability | Third-party drivers are outside this repository |

### B4 - Evidence and signing keys

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Forge a receipt or a signature | HMAC verified with `timingSafeEqual`; Ed25519 via `node:crypto` verify; unsigned evidence requires explicit `allowUnsigned`; domain-separated input | Dev HMAC is a shared key, not a publisher identity (F-07); CLI/console accept unsigned by default (F-06) |
| Tampering | Mutate manifest, events, artifacts or receipt | Canonical manifest hash, event `prev_hash` chain, receipt head/`last_seq` binding, artifacts bound into the signature input | None found for the bundle itself |
| Repudiation | Signer denies issuing evidence | `ed25519-v1` gives asymmetric identity | No key registry, revocation or rotation in the repo; dev schemes cannot attribute |
| Information disclosure | Key material leaks into logs or evidence | Keys are runtime-injected; receipts contain only the signature; CLI never prints the key; secrets scanner | Seal keys can be supplied inside request JSON (F-11) |
| Denial of service | Huge events/artifacts array | Verification is linear and catch-all; no count cap | No cap (low, local input) |
| Elevation of privilege | Treat unsigned evidence as trusted | `trust` reports the actual scheme; signed schemes without keys fail | UI copy could still be misread (F-06) |

### B5 - Fleet update channel

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Attacker with the HMAC key seals a malicious release | Key comes only from `DIRGHA_FLEET_HMAC_KEY`, never the repo | Symmetric scheme authenticates possession, not publisher identity (F-07) |
| Tampering | Edit a sealed manifest or the update state | Ed25519 over canonical manifest; full manifest validation; state validation; apply verifies first | The update state file itself is not authenticated (F-08) |
| Repudiation | Operator denies applying a release | Deterministic update report with applied/refused members | Report is not signed or timestamped by an authority |
| Information disclosure | Key in logs, argv or manifests | Key is read from the environment; errors do not embed it; nothing stores it | Same-user processes can read the environment (accepted) |
| Denial of service | Crash during apply | Temp file + fsync + rename; fail-closed (no partial write); restore validates the backup first | None found |
| Elevation of privilege | Downgrade or cross-workcell replay | Semver downgrade refused; workcell mismatch refused; rollback requires an explicit plan and matching versions | No rollback-to-artifact binding beyond version/release IDs |

### B6 - Operations console

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Malicious web page reaches the console through the browser (DNS rebinding) | Binds only `127.0.0.1`/`::1`; foreign `Host` headers get 403; CSP `default-src 'none'`; no CORS headers | Missing/empty `Host` is allowed; no `Origin` check (GET-only, so impact is read) |
| Tampering | Modify artifacts through the console | GET only, 405 otherwise; no write path | None found |
| Repudiation | Who read which artifact | None | No request log (F-02) |
| Information disclosure | Another local user reads artifacts | Loopback binding; docs say do not proxy or share the host | No authentication or per-artifact authorization (F-01); no redaction |
| Denial of service | Repeated scans of a large tree | Size/depth caps, pruned directories | Full rescan per request, no rate limit (F-04) |
| Elevation of privilege | Path traversal or symlink escape | `resolveArtifactPath` rejects absolute, drive-qualified, `..` (decoded), NUL; only scanned inventory paths are served; `isInsideRoot` check before read | Confinement is lexical; a local writer can swap a file for a symlink between scan and read (F-03) |
| XSS | Artifact fields execute script | UI uses `textContent` only; strict CSP; no external assets | None found |

### B7 - Package supply chain

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Dependency confusion or typosquat | Every `packages/lab-*` package declares zero dependencies and is private; root install uses the lockfile | Root/third-party dependencies are outside this review |
| Tampering | Modified installed package | Lockfile integrity, `npm ci`; deterministic Lab SBOM package-set gate | SBOM is unsigned and there is no build provenance (F-20) |
| Repudiation | Dispute what shipped | Deterministic CycloneDX SBOM with hash-derived serial | No attestation |
| Information disclosure | n/a | - | - |
| Denial of service | Registry outage | Lab runs offline after install | - |
| Elevation of privilege | Install scripts | Lab packages define none; `tsc`/`vitest` are dev tooling | Root optional dependencies have install scripts, covered by root `SECURITY.md` |

### B8 - Principal, role and tenant (extension boundary)

| STRIDE | Threat scenario | Existing control | Gap |
|---|---|---|---|
| Spoofing | Principal claims another tenant | `authorize()` requires `principal.tenant_id === resourceTenantId` for every permission | Nothing calls it in an execution path (F-09) |
| Tampering | Audit JSONL edited | SHA-256 sequence chain verified by `verifyAuditExport` | Unkeyed chain; a writer can regenerate both files (F-18) |
| Repudiation | Deny an operation | Chained audit export | Not a signature |
| Information disclosure | Cross-tenant site read | `TenantRegistry.getSite` refuses a site under the wrong tenant | Not wired into console or CLI (F-09) |
| Elevation of privilege | Injected or typo'd role | Unknown role poisons the whole principal; unknown permission denies | Not enforced at entry points (F-09) |

## 4. ASVS-style self-audit

These are the controls this codebase can honestly be checked against. "Pass"
means I verified the behavior in source. It does not mean the deployment is
compliant with any standard.

| Area | What was checked | Result | Findings |
|---|---|---|---|
| V1 Input validation | Frozen validators, canonical JSON, compiler parameter checks, pack and fleet validators, driver result validators | Pass with notes: validators are structural and fail closed; metadata is not content-inspected | F-12 |
| V2 Authentication | Console, instrument transport, CLI | Console has no auth by design; instrument HTTP has no client auth | F-01, F-15 |
| V3 Authorization | Lab policy module, approvals, RBAC/tenancy libraries | Policy/approval gates exist; principal-based authorization is library-only | F-09, F-10, F-16 |
| V4 Cryptographic usage | HMAC/Ed25519 receipts, fleet HMAC, canonical JSON, constant-time compares, domain separation | Pass for primitives and comparison; schemes are explicitly dev-grade | F-07 |
| V5 Secrets handling | Key sources, logging, redaction, repository content | Pass: keys are runtime-injected, never stored, scanner clean; request-file keys accepted | F-11, F-19 |
| V6 Logging and evidence | Campaign evidence, audit export, runtime audit | Chains detect alteration; unsigned acceptance and missing console log | F-02, F-06, F-18 |
| V7 Dependency and supply chain | Lab manifests, SBOM, lockfile | Pass: zero Lab dependencies, deterministic SBOM gate; no provenance | F-20 |
| V8 Path traversal | Console request paths, file reads, fleet state paths | Console confines to inventory/root; fleet paths are operator-supplied | F-03 |
| V9 Deserialization | `JSON.parse` use, prototype handling, dynamic evaluation | Pass: no `eval`/`new Function`; `__proto__` preserved as data; no class revival | - |
| V10 Resource limits | Transport timeout/size, console size/depth, recursion | Timeout and caps exist; response cap is post-buffer | F-05, F-12 |

Cross-cutting: no Lab source spawns processes, evaluates strings as code, or
reads any environment variable other than the fleet key variables (and
`SOURCE_DATE_EPOCH` in the SBOM script). Lab packages declare no external
dependencies.

## 5. Findings

Status values: **accepted** (documented and owned), **open** (needs work),
**verify** (behavior confirmed, intent needs a decision), **mitigated**
(control exists and was verified).

### Summary

| ID | Severity | Area | One line | Status |
|---|---|---|---|---|
| F-01 | Medium | Authentication | Console has no authentication or per-artifact authorization | Accepted |
| F-02 | Low | Logging | Console has no request audit trail | Open |
| F-03 | Low | Path traversal | Console root confinement is lexical; symlink swap race | Accepted |
| F-04 | Low | Resource limits | Console rescans the root per request without rate limiting | Accepted |
| F-05 | Medium | Resource limits | Instrument response size is capped only after full buffering | Open |
| F-06 | Medium | Evidence | Unsigned campaign evidence is accepted by default in CLI and console | Accepted |
| F-07 | Medium | Crypto | Fleet release seal was shared-key HMAC with no publisher identity | Fixed in LB4: Ed25519 default with trust store/rotation; legacy HMAC requires explicit opt-in |
| F-08 | Low | Integrity | Fleet update state is unauthenticated local JSON | Accepted |
| F-09 | Medium | Authorization | RBAC, tenancy and entitlements are not enforced at execution entry points | Open |
| F-10 | Medium | Authorization | `approval_ref` is an unverified opaque string | Open |
| F-11 | Low | Secrets | Seal keys can be supplied through request JSON files | Accepted |
| F-12 | Low | Resource limits | No explicit step or file-size cap for protocol/pack input | Accepted |
| F-13 | Low | Input handling | `lab verify` reads the evidence file twice | Accepted |
| F-14 | Medium | Provenance | Lab module artifact digest/signature default to unsigned dev placeholders | Accepted |
| F-15 | Medium | Transport | Instrument HTTP has no client authentication or certificate pinning | Accepted |
| F-16 | Low | Policy | Physical actions declared `reversible` are denied by the policy module | Verify |
| F-17 | Low | Provenance | Protocol packs and driver certifications are unsigned | Open |
| F-18 | Low | Logging | Audit export chain is unkeyed and repairable by its writer | Accepted |
| F-19 | Low | Secrets | Secrets scan is heuristic and limited to tracked Lab paths | Accepted |

Counts: critical 0, high 0, medium 8 (F-01, F-05, F-06, F-07, F-09, F-10,
F-14, F-15), low 11 (F-02, F-03, F-04, F-08, F-11, F-12, F-13, F-16, F-17,
F-18, F-19).

### Details

**F-01 - Console has no authentication or per-artifact authorization** (Medium, accepted)
Evidence: `packages/lab-console/src/server.ts` (working tree),
`docs/lab/OPERATIONS-CONSOLE.md` (working tree).
Anyone who can reach the loopback port can read every artifact under the
configured root. Compensating controls: loopback-only bind, `Host` check,
read-only GET surface, no proxy guidance. This is acceptable only on a
single-user host pointed at non-sensitive artifacts. It becomes High if the
console is ever proxied, bound to a LAN address, or run on a shared host.
Owner: console maintainer. Revisit before any multi-user deployment.

**F-02 - Console has no request audit trail** (Low, open)
Evidence: `packages/lab-console/src/server.ts` (working tree).
There is no record of which artifact was read, when, or by whom. Given F-01,
an audit trail would be the compensating detective control. Owner: console
maintainer.

**F-03 - Console root confinement is lexical; symlink swap race** (Low, accepted)
Evidence: `packages/lab-console/src/server.ts`,
`packages/lab-console/src/scan.ts` (working tree).
The scan skips symlinks and paths are checked with `path.relative`, but a
local writer who can modify the artifact root can replace a scanned file with
a symlink between the scan and the read. Impact is limited to the same local
user who already has write access. A `realpath` check right before the read
would close it. Owner: console maintainer.

**F-04 - Console rescans the root per request without rate limiting** (Low, accepted)
Evidence: `packages/lab-console/src/server.ts`
(`findArtifact` calls `scanArtifacts` for each artifact/evidence request).
Large roots make each request O(files). Local-only, so this is a self-DoS.
Owner: console maintainer.

**F-05 - Instrument response size is capped only after full buffering** (Medium, open)
Evidence: `packages/lab-drivers/src/transport.ts`
(`response.text()` completes before `MAX_RESPONSE_BYTES` is checked).
A malicious or broken instrument endpoint can force the process to buffer an
arbitrarily large response before the 1 MiB limit is applied. Check
`content-length` first and stream with a byte counter. Owner: driver
maintainer.

**F-06 - Unsigned campaign evidence is accepted by default in CLI and console** (Medium, accepted)
Evidence: `packages/lab-sdk/src/cli.ts` (`verify` uses
`allowUnsigned: true` only via explicit opt-in), `packages/lab-console/src/server.ts` (default rejects unsigned;
`/api/evidence`), `docs/lab/QUICKSTART.md` (signed evidence requires the TS
API).
The hash chain is unkeyed for `unsigned-dev` evidence, so anyone who can
rewrite the bundle can recompute a consistent chain. `trust` reports the
scheme, and docs say this is schema/hash consistency only. Production
acceptance must require `ed25519-v1` with a pinned public key. Owner:
evidence maintainer.

**F-07 - Fleet release seal was shared-key HMAC with no publisher identity** (Medium, fixed in LB4)
Evidence: `packages/lab-fleet/src/release.ts`,
`docs/lab/FLEET-OPERATIONS.md` ("Key custody warning").
`hmac-sha256-dev` proves integrity and key possession only. A proper
asymmetric scheme (Ed25519, as `lab-evidence` already supports) is required
before fleet updates leave a single-operator environment. Owner: fleet
maintainer.

**F-08 - Fleet update state is unauthenticated local JSON** (Low, accepted)
Evidence: `packages/lab-fleet/src/state.ts`.
Atomic writes prevent corruption, not forgery: a local writer can edit the
state to claim any version. Acceptance is based on local filesystem trust and
the fact that the state is bookkeeping, not proof of deployment. A sealed
state or an append-only signed journal would raise assurance. Owner: fleet
maintainer.

**F-09 - RBAC, tenancy and entitlements are not enforced at execution entry points** (Medium, open)
Evidence: `packages/lab-ops/src/rbac.ts`, `tenancy.ts`, `entitlements.ts`
(working tree); `authorize()` and `permissionsFor()` are called only from
`packages/lab-ops/tests/rbac.test.ts`, and the SDK merely re-exports the
modules.
The libraries fail closed and handle cross-tenant access correctly, but no
SDK, CLI or console path asks them. A multi-tenant entry point added before
this wiring would be a cross-tenant risk. Owner: Lab platform maintainer.

**F-10 - `approval_ref` is an unverified opaque string** (Medium, open)
Evidence: `packages/lab-supervised/src/index.ts`,
`src/modules/lab/index.ts`, `packages/lab-contracts/src/runtime.ts`.
Non-empty approval references are required before physical actions, but
nothing checks that the reference was issued by an approval authority, for
this protocol hash, parameters, sample set, operator or time window.
`docs/lab/QUICKSTART.md` already says production deployments must bind
approvals this way. Owner: Lab platform maintainer. Becomes High in any
deployment that enables physical execution.

**F-11 - Seal keys can be supplied through request JSON files** (Low, accepted)
Evidence: `packages/lab-sdk/src/index.ts` (`runSupervisedRequest` forwards
`request.seal`), `packages/lab-sdk/src/cli.ts` (`supervise`).
A private key placed in a request file can end up in shell history, backups or
a repository. Docs warn against it, and the key is not copied into evidence,
but the API permits it. Prefer a key handle or an environment/keystore lookup.
Owner: SDK maintainer.

**F-12 - No explicit step or file-size cap for protocol/pack input** (Low, accepted)
Evidence: `packages/lab-compiler/src/index.ts`,
`packages/lab-packs/src/index.ts`, `packages/lab-sdk/src/io.ts`.
Work is linear in input size and malformed input is caught, but a multi-GB
protocol file or a million-step protocol will consume proportional memory and
CPU. These are local, operator-supplied inputs, so this is a robustness note.
Owner: Lab platform maintainer.

**F-13 - `lab verify` reads the evidence file twice** (Low, accepted)
Evidence: `packages/lab-sdk/src/cli.ts` (`readJsonFile` then
`verifyEvidenceFile`, which reads again).
The first parse is used only to decide whether the scheme is unsigned. A
concurrent writer could change the file between reads. Parse once and pass the
bundle. Owner: SDK maintainer.

**F-14 - Lab module artifact digest/signature default to unsigned dev placeholders** (Medium, accepted)
Evidence: `src/modules/lab/index.ts` (`lab-module-unsigned-dev`,
hash-derived digest).
The module manifest advertises a placeholder signature. In enforce mode,
module provenance should come from a real signed artifact identity. Owner:
Lab module maintainer.

**F-15 - Instrument HTTP has no client authentication or certificate pinning** (Medium, accepted)
Evidence: `packages/lab-drivers/src/transport.ts`,
`packages/lab-drivers/src/opentrons.ts`.
The transport refuses non-HTTPS (except loopback HTTP), credentials in URLs,
and redirects, but it relies on system TLS and sends no client identity. A
robot on a shared or hostile network can be impersonated by anything that can
answer for the configured host. Deployment must use a trusted network,
verified device identity and, ideally, pinning or mTLS. Owner: driver
maintainer.

**F-16 - Physical actions declared `reversible` are denied by the policy module** (Low, verify)
Evidence: `src/modules/lab/index.ts` (`unsafePhysicalMetadata` returns true
when `context.reversibility === "reversible"`).
The behavior fails closed (denial), so it is not exploitable, but it looks
inverted relative to the documented intent of rejecting *low*-reversibility
work. Either the taxonomy means something else or fully reversible physical
actions are being blocked by mistake. Owner: Lab module maintainer - confirm
intent and add a test either way.

**F-17 - Protocol packs and driver certifications are unsigned** (Low, open)
Evidence: `packages/lab-packs/src/index.ts`,
`packages/lab-conformance/src/index.ts`,
`docs/lab/PROTOCOL-PACKS.md`.
Canonical hashes give integrity within a review, but a pack or certification
record has no signer, so a passing review cannot be attributed or bound to the
bytes a consumer later loads. External publication is human-gated, which
limits current exposure. Owner: Lab platform maintainer.

**F-18 - Audit export chain is unkeyed and repairable by its writer** (Low, accepted)
Evidence: `packages/lab-ops/src/audit-export.ts` (working tree).
The module documents this: the chain detects accidental or partial tampering,
but an attacker who can rewrite both JSONL and manifest can regenerate a
consistent pair. Deliver the manifest through a separate trusted channel or
sign it. Owner: Lab ops maintainer.

**F-19 - Secrets scan is heuristic and limited to tracked Lab paths** (Low, accepted)
Evidence: `scripts/lab-secrets-scan.mjs`.
It detects known token shapes, PEM blocks with key material, and long values
assigned to secret-named keys. It cannot prove absence of secrets, does not
scan untracked files, and does not do entropy analysis across arbitrary
contexts. Run it after staging, and combine it with review and GitHub push
protection. Owner: release engineering.

## 6. Controls verified

Positive evidence, so the review is not only a defect list:

| Control | Evidence |
|---|---|
| Frozen contracts validate structurally and fail closed | `packages/lab-contracts/src/index.ts`, `evidence.ts`, `driver.ts`, `compiler.ts` |
| Canonical JSON refuses cycles, sparse arrays, symbols, non-JSON values; `__proto__` stays data | `packages/lab-evidence/src/canonical.ts` |
| Campaign evidence binds manifest, event chain, receipt and artifacts; verification never throws | `packages/lab-evidence/src/index.ts` |
| HMAC comparison is timing-safe; Ed25519 uses `node:crypto` verify; signature inputs are domain-separated | `packages/lab-evidence/src/index.ts`, `packages/lab-fleet/src/release.ts` |
| Unsigned evidence requires an explicit `allowUnsigned` option | `packages/lab-evidence/src/index.ts` |
| Shadow driver never actuates; supervised execution is limited to `safety_stop`; physical actions require `approval_ref` | `packages/lab-drivers/src/opentrons.ts`, `packages/lab-shadow/src/index.ts`, `packages/lab-runtime/src/index.ts` |
| Compiler rejects physical+low-risk actions and enforces declared numeric parameter ranges | `packages/lab-compiler/src/index.ts` |
| Policy denies personal/clinical data and unsafe physical metadata; safety stops are prioritized | `src/modules/lab/index.ts` |
| Transport allows only HTTPS (or loopback HTTP), rejects credentials/query/fragment, refuses redirects, has a timeout | `packages/lab-drivers/src/transport.ts` |
| Response metadata is redacted and headers allow-listed | `packages/lab-drivers/src/transport.ts` |
| Fleet apply is fail-closed, refuses downgrades and workcell mismatch, and saves atomically (temp + fsync + rename) | `packages/lab-fleet/src/update.ts`, `state.ts` |
| Console binds loopback only, checks `Host`, is GET-only, confines paths to the scanned inventory, skips symlinks, caps size/depth, sets CSP, and renders with `textContent` | `packages/lab-console/src/server.ts`, `scan.ts`, `page.ts` (working tree) |
| Protocol pack loading has typed errors and no network access | `packages/lab-packs/src/index.ts` |
| Every Lab package has zero npm dependencies; SBOM package-set gate exists | `packages/lab-*/package.json`, `scripts/lab-sbom.mjs`, `sbom/lab-sbom.cdx.json` |
| No `eval`, `new Function` or `child_process` in Lab package sources | repository search, 2026-12-16 |
| RBAC denies unknown roles and cross-tenant access (library level) | `packages/lab-ops/src/rbac.ts` (working tree) |
| Audit export verifies canonical JSONL and the sequence chain | `packages/lab-ops/src/audit-export.ts` (working tree) |
| Lab module is opt-in (`DIRGHA_LAB_MODULE=1`) | `src/modules/runtime.ts` |
| No secret material is tracked in the Lab surface | `node scripts/lab-secrets-scan.mjs --json` → 289 files, 0 findings |

## 7. Unresolved risk

There are **no unresolved critical or high findings**. The open items are the
eight Medium findings, of which F-01, F-05, F-09 and F-10 need attention before
any deployment that is multi-user, network-facing or physically actuating:

- F-05 is a small, local code fix in the transport.
- F-09 and F-10 need design decisions (wire authorization; bind approvals).
- F-01 is a deployment precondition until the console gains authn/z.

The rest are accepted with the compensating controls described above.

## 8. Not reviewed

This list is explicit so the review is not read as broader than it is:

- the Dirgha core platform, gateway, Lokahi policy engine, native host, and
  all Rust/WASM crates (only the Lab module adapter under `src/modules/lab`
  was reviewed);
- real Opentrons hardware, firmware or a live instrument network - none was
  available, and the driver's physical paths were not exercised;
- the console in a real browser, and its test suite;
- the full Lab test suite and full build (not run in this pass);
- third-party and root package dependencies (covered by the root
  `SECURITY.md`, not by this review);
- the cryptographic primitives inside `node:crypto` (assumed correct);
- operational security: key custody, backups, physical access, personnel,
  incident response;
- regulatory or clinical validation (GxP, HIPAA, IVDR, medical device) - this
  codebase is not certified for any of those;
- uncommitted files that landed after this review was written.

## 9. Conclusion

Within the reviewed scope, the Lab code is defensively written: validation is
structural and fail-closed, evidence verification binds content and signature,
dangerous capabilities are gated by approval and shadow-mode defaults, and the
Lab packages pull in no third-party code. The weaknesses are the ones typical
of a development-grade foundation: shared-key signing, unsigned-by-default
verification, an unauthenticated local console, and authorization libraries
that are not yet wired into execution paths.

This is a self-audit. An independent review is still required before any
production or physical deployment; see `INDEPENDENT-REVIEW-PACK.md`.
