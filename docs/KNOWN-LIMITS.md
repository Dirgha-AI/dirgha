# Known limits — Dirgha pilot scope

This page states plainly what the pilot does **not** cover. Anything not
listed here as covered by a proof-backed claim (checked by
`dirgha demo --check`) should be read as out of scope until a proof ID says
otherwise. [proof:G16.C7]

## Desktop RPC surface

The desktop contract is larger than the in-tree Python app-server. The
executable inventory (`python app_server/inventory_methods.py`, see
[`docs/PROTOCOL.md`](PROTOCOL.md)) measured on 2026-12-17:

- 115 quoted declared methods (plus the unquoted `initialize` / `shutdown`
  lifecycle methods),
- 80 detected call sites in non-test desktop sources,
- 15 implemented app-server methods,
- 70 detected called methods explicitly unsupported with JSON-RPC error
  `-32004`,
- 0 detected called methods missing both an implementation and an explicit
  unsupported response.

Unsupported requests return `UNSUPPORTED_METHOD: <method> — not implemented by
the desktop app-server`, with no result and no subsystem side effects.
Notifications remain silent. Unknown methods that are not explicitly declared
unsupported still return `-32601`.

The scan is deliberately conservative: it counts double-quoted two-segment
`ns/method` literals only, so three-segment calls such as `browser/proof/list`
and dynamic calls are a coverage floor, not a complete count. Explicit
unsupported responses contain the implementation gap honestly; they are not
implemented features. The desktop is therefore **not yet fully supported**
against the Python app-server, and panels must fail honestly rather than
fabricate data. Native end-to-end status and its exact scope are documented in
[`docs/release/desktop-native-e2e.md`](release/desktop-native-e2e.md).

The pilot pack (`dirgha demo --offline`) exercises the CLI governed path and
the canonical receipt layer, not the full desktop surface.

## SCITT / DSSE profile scope

The pilot exports one receipt as a DSSE envelope
(`evidence/dsse-receipt.json`) that verifies offline against the pack key.
[proof:G16.C5] That is an evidence-envelope slice compatible with the SCITT
model. It is **not** a certified SCITT profile, and it does not claim
registry participation.

## High availability and multi-tenancy

The pilot scope is a single host (laptop, VPC instance or edge box run from
one stack lock). There is no HA claim and no failover claim. The supported
control-plane topology is one active SQLite writer; the decision and future HA
requirements are recorded in
[`docs/adr/0001-single-writer-sqlite.md`](adr/0001-single-writer-sqlite.md).
Multi-tenant authorization is covered by focused control-plane tests, not a
claim of complete tenant or data-residency certification. Running the pilot on
one host is the supported shape; anything larger needs the HA implementation
described in the ADR.

## Robotics

Robotics coverage in this slice is a CPU-simulation refusal check only: a
proposed action is refused or escalated before execution, and the decision
is recorded. There is no hardware safety claim and no teleoperation claim.
No robot hardware is driven by the demo.

## Payments

The pilot pack contains no payment action and no funds move. Payment
settlement remains local/test-only behind its own gate; the demo proves
policy, approval and evidence, not settlement.

## Compliance wording

Dirgha produces evidence a customer's auditor can check offline:
[proof:G16.C3] a tampered bundle fails verification and names the field.
[proof:G16.C4] Dirgha is not the auditor and does not certify anyone's
compliance; a valid receipt proves what was decided and recorded, not that a
decision was wise.

## Performance

Budgets are measured on named hardware with published raw samples. The demo
is timed on the host it runs on (see the pilot transcript); there is no
universal SLA behind these numbers.

## Desktop release signing

The desktop installer pipeline (`.github/workflows/release-desktop.yml`)
now fails closed for production tags: a `desktop-v*` tag build validates the
platform signing credentials (`desktop/scripts/validate-release-environment.py`)
before building, always builds the Python app-server sidecar, and verifies the
finished installers — including the packaged sidecar, signatures and (on macOS)
notarization — with `desktop/scripts/verify-release-bundle.py` before
`SHA256SUMS.txt` is attached. Releases stay drafts; promotion is manual
(`gh release edit <tag> --draft=false`). The only unsigned path is an explicit
manual dispatch with `allow_unsigned_draft: true`, whose artifacts are unsigned
and not for distribution. Full details: `desktop/README.md`.

**Signed desktop installers are not yet proven.** No credentialed tag run has
succeeded end-to-end, so no signed/notarized installer has been produced.
Remaining blockers before that claim can be made: Windows certificate import
(`desktop/scripts/import-windows-certificate.ps1`) and the release updater
config overlay (`desktop/scripts/create-release-config.py` +
`check-tauri-config.mjs`) are not wired into the release build; `.deb` is
excluded until Debian signing and verification are wired; Linux AppImage
signing has not been exercised on a credentialed runner; macOS notarization
has not been exercised. Do not claim desktop signing or notarization works
until a credentialed tag run succeeds and its bundles verify.

## Demo signing key

Pilot-pack receipts are signed with a deterministic demo key derived from a
public label. It signs demo receipts only and is not a secret; it proves the
integrity of the demo run, not an operator identity. Production deployments
sign with per-host or per-organisation keys via `dirgha evidence`.
