# Dirgha Lab operations console

<!-- evidence: packages/lab-console/tests/console.test.ts -->

`packages/lab-console` (`@dirgha/lab-console`) is a dependency-free,
loopback-only, read-only console over a directory of Dirgha Lab JSON artifacts.
It scans a root tree, classifies recognized artifacts by their frozen `schema`
id, serves the inventory as JSON and as a single self-contained HTML report
viewer, verifies campaign evidence bundles in memory, and adapts evidence and
protocol artifacts into readable views.

The console has no write path, no authentication, no outbound network access
and no hardware access. It uses `node:http`, `node:fs` and `node:path` only, plus
the frozen `@dirgha/lab-contracts` types and `verifyCampaignBundle` from
`@dirgha/lab-evidence`.

## Run

Build the TypeScript once, then start the console against an artifact root:

```sh
npm run build:lab-console
node packages/lab-console/dist/packages/lab-console/src/cli.js D:/lab-artifacts --public-key ./public.pem

# optional: a fixed port, IPv6 loopback, trust store, or development-only unsigned opt-in
node packages/lab-console/dist/packages/lab-console/src/cli.js D:/lab-artifacts --port 7317 --host ::1 --trust-store ./trust-store.json
node packages/lab-console/dist/packages/lab-console/src/cli.js D:/lab-artifacts --allow-unsigned
```

The CLI prints the URL it is listening on. `--port 0` (the default) asks the
operating system for a free port. Use `--help` for the full usage text.

Programmatic use:

```ts
import { createConsoleServer } from "@dirgha/lab-console";

const console = await createConsoleServer({
  root: "D:/lab-artifacts",
  port: 0,
  publicKey, // or trustStore
  // allowUnsigned: true, // explicit development-only opt-in
});
console.log(console.url); // http://127.0.0.1:<port>
// ...
await console.close();
```

`createConsoleServer` resolves once the socket is listening, so `url` always
carries the real port. `close()` is idempotent and drops keep-alive sockets.

To verify signed evidence bundles, pass verification keys programmatically:

```ts
const console = await createConsoleServer({
  root: "D:/lab-artifacts",
  hmacKey: process.env.LAB_HMAC_KEY,
  publicKey: publicPem,
});
```

Keys are held in memory only, never logged, and never returned by any endpoint.
Without a matching key, a signed bundle is reported as failed (never green).
The CLI intentionally has no key flags, so secrets do not appear in process
arguments.

## Endpoints

Every endpoint is `GET` only. Non-GET methods receive `405` with `Allow: GET`.
There are no cookies, login routes, tokens, or write endpoints.

| Endpoint | Response |
|---|---|
| `GET /` | Single-page HTML console (inline CSS and JS, no external assets) |
| `GET /api/health` | `{ ok: true, name: "@dirgha/lab-console", version: "0.1.0" }` |
| `GET /api/artifacts` | `{ ok, root, counts, artifacts }`; `root` is absolute, artifacts are sorted by path |
| `GET /api/artifact?path=<relative>` | The raw parsed JSON artifact |
| `GET /api/evidence?path=<relative>` | `{ ok, path, verified, trust, errors }` for a campaign bundle |
| `GET /api/report?path=<relative>` | `{ ok, path, category, schema, report }` adapted view model for any recognized artifact |

Unknown routes return a JSON `404`. Error bodies share one shape:

```json
{ "ok": false, "error": "not_found", "message": "No recognized Lab artifact at that path." }
```

`/api/artifact`, `/api/evidence` and `/api/report` distinguish the failure
cases:

| Case | Status |
|---|---|
| `path` missing or empty | `400` (`missing_path`) |
| Absolute, drive-qualified, or containing a `..` segment (plain or percent-decoded) | `403` (`forbidden_path`) |
| Not a scanned, recognized artifact inside the root | `404` (`not_found`) |

`/api/evidence` uses the same path rules, then returns `404` unless the path is
a scanned artifact whose schema is `dirgha.lab.campaign-bundle/1`. Bundles are
verified with Ed25519 using the configured `publicKey` or `trustStore`, or with
HMAC using a configured `hmacKey`. Unsigned `unsigned-dev` bundles are rejected
by default; pass `allowUnsigned: true` (CLI `--allow-unsigned`) only for
explicit development-only acceptance. A tampered bundle still returns HTTP
`200`; the envelope `ok` reports that the request succeeded, while `verified`
reports the verification decision:

```json
{
  "ok": true,
  "path": "evidence/tampered.json",
  "verified": false,
  "trust": null,
  "errors": ["events[0].hash does not match its canonical event hash"]
}
```

## Report adapter and verification badge

`buildReportView(artifact, value, verification)` in `src/report.ts` adapts a
scanned artifact into one of three view models:

- **Evidence report** (`campaign-bundle`): campaign manifest summary, receipt
  summary (`scheme`, `signed`, hashes, `issued_at`), attached artifacts, ordered
  event timeline (`seq`, `ts`, `type`, payload summary, `hash`, `prev_hash`) and
  an evidence badge.
- **Protocol report** (`protocol`): protocol id, version, name, hazards, stop
  conditions and ordered steps with action, instrument, hazard, duration,
  parameters, preconditions and postconditions.
- **Generic artifact**: category, schema, summary and the parsed JSON document.

`classifyEvidenceBadge(verification)` is fail-closed:

| Verification result | Badge status | Tone |
|---|---|---|
| `verified` with `hmac-sha256-dev` or `ed25519-v1`, no errors | `verified` | `good` (green) |
| `verified` with `unsigned-dev`, no errors | `unsigned` | `warn` (never green) |
| tampered, malformed, missing key, unknown scheme, or any error | `failed` | `bad` |
| missing verification result | `unavailable` | `bad` |

Only a verified signature with an intact hash chain is green. Unsigned chains
are shown as a warning and are never green; tampered bundles show `failed` with
the verification errors. The UI applies the same rule in the browser and uses
text labels as well as color, so status is never communicated by color alone.

## Views

The HTML page is one document with `header`, `nav`, `main` and `footer`
landmarks, a skip link to `main`, visible `:focus-visible` outlines, live
status regions, alert error regions, and no emoji or external assets.

- **Runtime health** shows the API identity, the scanned root, the artifact
  counts and the offline-mode notice.
- **Artifact inventory** renders the scanned artifacts in a table with path,
  category, schema, size, an evidence badge and a `View report` button. Rows in
  the `campaign-bundle` category call `/api/evidence` and display the badge
  (`verified (<scheme>)`, `unsigned (unsigned-dev)`, `failed (n errors)` or
  `unavailable`). Non-evidence rows show `n/a`.
- A path filter and a category filter narrow the table without another scan
  request; evidence results are cached per path for the session.
- **Report viewer** loads `/api/report` for the selected row. Evidence bundles
  show the evidence report, receipt, attached artifacts and campaign/run
  timeline; protocols show the protocol viewer; other artifacts show a JSON
  preview. Results are cached per path for the session.
- **Trust boundary** repeats the loopback, read-only and offline guarantees.

### Keyboard and accessibility

- `/` focuses the path filter from anywhere outside a text field.
- `Escape` in the filter clears it and re-renders the table.
- `ArrowDown` / `ArrowUp` / `Home` / `End` move focus between the report
  buttons in the artifact table; `Tab` and native button activation work too.
- Opening a report moves focus to the report content region (`tabindex="-1"`)
  and announces the selection in a polite live region.
- The table is inside a labelled, focusable scroll region (`role="region"`,
  `tabindex="0"`), the timeline is an `<ol aria-label="Campaign event timeline">`
  and the protocol steps are an `<ol aria-labelledby="steps-heading">`.
- Status is conveyed with text labels and pill borders as well as color.

### Responsive layout and screenshots

The page uses fluid widths, wrapping toolbars, a scrollable table region,
single-column fact lists below 640 px and a two-column report grid at 760 px
and wider. Captured screenshots (320, 768 and 1440 px) live in
`docs/lab/screenshots/lab-console-{320,768,1440}.png`.

Recapture them through the root build and capture commands. `npm ci` installs
the pinned `axe-core` and Playwright development dependencies; an existing
Chromium is required and is never downloaded. Set `CHROME_PATH` only when the
auto-discovery does not find it.

```sh
npm ci
npm run capture:lab-console
```

The capture script builds and starts the real local console, generates and
seals a development HMAC evidence fixture, and proves it through both
`/api/evidence` and the verified inventory/report badges. It records full-page
screenshots, fails on page-level horizontal overflow, fails on any non-console
network request, and runs axe's default-enabled rules with `color-contrast`
explicitly enabled. `axe-core` is mandatory: a missing module or invalid
`AXE_PATH` fails before the server or browser starts. Every axe violation is a
failure regardless of impact.

This is not a complete-rule-set or conformance claim. In axe-core 4.14.1, 90
rules are enabled by default and 15 are disabled; the committed runs contain
only the 90 default-enabled rule IDs. Disabled and therefore unmeasured rules
include WCAG 2.2 AA `target-size`, `css-orientation-lock`, `p-as-heading`, and
other experimental, AAA or deprecated rules. No passing result is claimed for
these excluded rules. This capture does not establish `target-size` compliance
or replace separate real-browser target measurements.

Raw axe results are committed per viewport at
`docs/lab/evidence/lab-console-a11y-{320,768,1440}.json`. Each document keeps
the source, tool and browser versions, executed steps, verification decision,
target failures, and unabridged `findings`, `incomplete`, `passes` and
`inapplicable` records. The recorded run on 2026-12-26 used axe-core 4.14.1,
Playwright 1.66.0 and Chromium 154.0.8037.57:

| Width | Default-enabled findings | Incomplete | Default-enabled passes | Overflow / external requests | Target failures |
|---|---:|---:|---:|---|---:|
| 320 px | 0 | 1 | 53 | none | 0 |
| 768 px | 0 | 0 | 52 | none | 0 |
| 1440 px | 0 | 0 | 52 | none | 0 |

At 320 px, the incomplete rule is `color-contrast`, covering five table nodes
whose backgrounds axe could not determine because they were partially clipped
by the horizontal scroll region. Its nodes and failure summaries are preserved
in the JSON; do not describe contrast at those five nodes as fully evaluated.
The signed fixture was verified as `hmac-sha256-dev` by the API and both badges
at all three widths.

## Recognized artifacts

Classification is by the top-level `schema` string only. Everything else is
ignored, including malformed JSON and unrecognized schemas.

| Category | Schema |
|---|---|
| `workcell` | `dirgha.lab.workcell/1` |
| `protocol` | `dirgha.lab.protocol/1` |
| `campaign-bundle` | `dirgha.lab.campaign-bundle/1` |
| `driver-conformance` | `dirgha.lab.driver-conformance/1` |
| `driver-certification` | `dirgha.lab.driver-certification/1` |
| `fleet-registry` | `dirgha.lab.fleet-registry/1` |
| `fleet-health` | `dirgha.lab.fleet-health/1` |
| `fleet-update-state` | `dirgha.lab.fleet-update-state/1` |
| `protocol-pack` | `dirgha.lab.protocol-pack/1` |

## Scan limits

- Only `.json` files are considered.
- `node_modules`, `.git`, `dist` and `sbom` directories are pruned at any depth.
- Symlinks are never followed, so a link cannot escape the root.
- Files larger than 2 MiB are skipped by default (`maxFileBytes`).
- Directory nesting is capped at depth 8 by default, where files directly in
  the root are depth 0 (`maxDepth`).
- Unreadable files and directories are skipped rather than failing the scan.

Both limits are options on `createConsoleServer({ root, maxDepth, maxFileBytes })`
and are validated at startup.

## Security boundary

- **Loopback only.** `host` may be `127.0.0.1` (default) or `::1`; every other
  value is refused at startup. Requests carrying a foreign `Host` header are
  refused with `403` to blunt DNS rebinding. Use the printed URL: a request
  addressed to `localhost` is refused like any other non-loopback name.
- **Read-only.** The server only reads files under the configured root. There
  is no upload, mutation, execution, shell, or outbound request path. The UI
  only issues same-origin `GET` requests to the `/api/*` routes.
- **No authentication.** Anyone who can reach the port can read the artifacts.
  There are no login forms, cookies, tokens or auth headers. That is acceptable
  only because the socket is loopback. Do not proxy it, do not bind it to a LAN
  address, and do not run it on a shared multi-user host where other users can
  reach loopback.
- **Offline.** All CSS and JS are inline, the CSP is
  `default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; ...`,
  and no fonts, images, scripts or URLs are fetched from anywhere.
- **Root-confined.** Request paths are resolved against the scanned inventory;
  traversal, absolute paths and paths outside the root are rejected before any
  file access.
- **No secrets handling.** The console does not redact artifact contents. Point
  it only at directories that are safe to display. Verification keys are never
  included in responses or logs.
- **Evidence trust policy.** Unsigned evidence is rejected unless the operator
  explicitly passes `allowUnsigned: true` / `--allow-unsigned`; signed evidence
  requires a configured Ed25519 public key or trust store.

## What it deliberately does not do

- It does not write, edit, delete, upload, or execute anything.
- It does not run experiments, talk to instruments, or connect to a fleet.
- It does not fetch remote artifacts, install packages, or call any network API.
- It does not authenticate users or authorize per-artifact access.
- It does not validate every artifact against its full contract; it classifies
  by schema and fully verifies only campaign evidence bundles.
- It does not cache the inventory: each `/api/artifacts` request rescans the
  root, so the view is always what is on disk.
- It does not follow symlinks or scan non-JSON files.

## Acceptance

From the repository root:

```sh
npx tsc -p packages/lab-console/tsconfig.json --noEmit
npx tsc --noEmit -p tsconfig.json
npm run build:lab-console
npm run test:lab-console-evidence
npx vitest run --config vitest.offline.config.ts packages/lab-console/tests
```

The lab-console suite covers badge logic (verified, unsigned, failed,
tampered), report adaptation, timeline and protocol rendering, read-only and
no-auth invariants, keyboard navigation, offline inline assets, responsive CSS
and the recorded screenshot widths.
