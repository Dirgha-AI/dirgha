# Known limits — Dirgha pilot scope

This page states plainly what the pilot does **not** cover. Anything not
listed here as covered by a proof-backed claim (checked by
`dirgha demo --check`) should be read as out of scope until a proof ID says
otherwise. [proof:G16.C7]

## Desktop RPC surface

The desktop contract is larger than the local Python app-server. Production
now delegates the missing desktop domains to a pinned upstream runtime. The
executable inventory (`python app_server/inventory_methods.py`, see
[`docs/PROTOCOL.md`](PROTOCOL.md)) measured on 2026-12-17:

- 115 quoted declared methods (plus the unquoted `initialize` / `shutdown`
  lifecycle methods),
- 80 detected call sites in non-test desktop sources,
- 15 local app-server methods,
- 70 detected called methods delegated to the pinned upstream runtime,
- 0 detected called methods explicitly unsupported,
- 0 detected called methods missing a disposition,
- 0 undeclared dispositions and 0 overlapping dispositions.

The local methods are artifact storage, browser proofs, plugins, checkpoints,
and `workflow/start`. Production `serve()` uses upstream `ServiceHost` and
`RpcPeer`, so notifications, retry policy, timeouts, and stable error data come
from the same runtime that implements the delegated methods. Each AppServer
owns a distinct upstream database and explicit session store.

`enable_upstream=False` preserves the legacy local fallback: delegated methods
return `UNSUPPORTED_METHOD: <method> — not implemented by the desktop
app-server` with no result and no subsystem side effects. Unknown methods return
`-32601`.

The scan is deliberately conservative: it counts double-quoted two-segment
`ns/method` literals only, so three-segment calls such as `browser/proof/list`
and dynamic calls are a coverage floor, not a complete count. A zero gap count
proves disposition coverage, not full platform support. Native end-to-end status
and its exact scope are documented in
[`docs/release/desktop-native-e2e.md`](release/desktop-native-e2e.md).

The pilot pack (`dirgha demo --offline`) exercises the CLI governed path and
the canonical receipt layer, not the full desktop surface.

## Desktop notifications and tray

Notifications, the in-app center, quiet hours and the tray menu model are
implemented and tested in `desktop/src/features/notifications/`. The native
tray icon and OS notification plugin are **host capabilities the shell must
provide**: this web bundle talks to them only through injected bridges
(`window.__DIRGHA_DESKTOP__.notifications` / `.tray`). Without those bridges
the app falls back to the browser Notification API where it exists, and to the
in-app center everywhere else. No approval is ever auto-decided by a
notification. See [`docs/desktop-notifications.md`](desktop-notifications.md).

## Desktop terminal scope

The vendored upstream app-server terminal service supports Windows through a
real ConPTY backend (`pywinpty`). It preserves the upstream `terminal/*`
dispatcher contract, bounded UTF-8 output, activity leases, exit notifications,
and process-tree cleanup. POSIX continues to use the existing `pty` backend.
If `pywinpty` or ConPTY is unavailable, terminal creation fails closed.

The top-level `app_server/server.py` facade delegates `terminal/*` to this
implementation. Windows ConPTY and POSIX PTY lifecycles are covered by focused
integration tests, and the frozen Windows executable passed a packaged ConPTY
smoke. Release CI must retain that smoke.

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

The desktop installer pipeline (`.github/workflows/desktop-release.yml`)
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
Remaining blockers before that claim can be made: `.deb` is excluded until
Debian signing and verification are wired; Linux AppImage signing has not been
exercised on a credentialed runner; macOS notarization has not been exercised.
The workflow now imports the Windows PFX and generates/validates the updater
overlay, but those paths also need a credentialed tag run to prove them. Do not
claim desktop signing or notarization works
until a credentialed tag run succeeds and its bundles verify.

## Demo signing key

Pilot-pack receipts are signed with a deterministic demo key derived from a
public label. It signs demo receipts only and is not a secret; it proves the
integrity of the demo run, not an operator identity. Production deployments
sign with per-host or per-organisation keys via `dirgha evidence`.
