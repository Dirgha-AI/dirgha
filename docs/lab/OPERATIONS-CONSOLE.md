# Dirgha Lab operations console

`packages/lab-console` (`@dirgha/lab-console`) is a dependency-free,
loopback-only, read-only console over a directory of Dirgha Lab JSON artifacts.
It scans a root tree, classifies recognized artifacts by their frozen `schema`
id, serves the inventory as JSON and as a single self-contained HTML page, and
verifies campaign evidence bundles in memory.

The console has no write path, no authentication, no outbound network access
and no hardware access. It uses `node:http`, `node:fs` and `node:path` only, plus
the frozen `@dirgha/lab-contracts` types and `verifyCampaignBundle` from
`@dirgha/lab-evidence`.

## Run

Build the TypeScript once, then start the console against an artifact root:

```sh
npx tsc -p packages/lab-console/tsconfig.json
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

## Endpoints

Every endpoint is `GET` only. Non-GET methods receive `405` with `Allow: GET`.

| Endpoint | Response |
|---|---|
| `GET /` | Single-page HTML console (inline CSS and JS, no external assets) |
| `GET /api/health` | `{ ok: true, name: "@dirgha/lab-console", version: "0.1.0" }` |
| `GET /api/artifacts` | `{ ok, root, counts, artifacts }`; `root` is absolute, artifacts are sorted by path |
| `GET /api/artifact?path=<relative>` | The raw parsed JSON artifact |
| `GET /api/evidence?path=<relative>` | `{ ok, path, verified, trust, errors }` for a campaign bundle |

Unknown routes return a JSON `404`. Error bodies share one shape:

```json
{ "ok": false, "error": "not_found", "message": "No recognized Lab artifact at that path." }
```

`/api/artifact` distinguishes the failure cases:

| Case | Status |
|---|---|
| `path` missing or empty | `400` (`missing_path`) |
| Absolute, drive-qualified, or containing a `..` segment (plain or percent-decoded) | `403` (`forbidden_path`) |
| Not a scanned, recognized artifact inside the root | `404` (`not_found`) |

`/api/evidence` uses the same path rules, then returns `404` unless the path is
a scanned artifact whose schema is `dirgha.lab.campaign-bundle/1`. Bundles are
verified with Ed25519 using the configured `publicKey` or `trustStore`.
Unsigned `unsigned-dev` bundles are rejected by default; pass
`allowUnsigned: true` (CLI `--allow-unsigned`) only for explicit
development-only acceptance. A tampered bundle still returns HTTP `200`; the
envelope `ok` reports that the request succeeded, while `verified` reports the
verification decision:

```json
{
  "ok": true,
  "path": "evidence/tampered.json",
  "verified": false,
  "trust": null,
  "errors": ["events[0].hash does not match its canonical event hash"]
}
```

## Views

The HTML page is one document with `header`, `nav`, `main` and `footer`
landmarks, a skip link to `main`, visible `:focus-visible` outlines, and no
emoji or external assets.

- **Runtime health** shows the API identity, the scanned root and the artifact
  counts.
- **Artifact inventory** renders the scanned artifacts in a table with path,
  category, schema, size and an evidence column. Rows in the
  `campaign-bundle` category call `/api/evidence` and display the verification
  status (`verified (ed25519-v1)`, `verified (unsigned-dev, development-only)`, `failed (n errors)` or `unavailable`).
- A path filter and a category filter narrow the table without another scan
  request; evidence results are cached per path for the session.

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
  is no upload, mutation, execution, shell, or outbound request path.
- **No authentication.** Anyone who can reach the port can read the artifacts.
  That is acceptable only because the socket is loopback. Do not proxy it, do
  not bind it to a LAN address, and do not run it on a shared multi-user host
  where other users can reach loopback.
- **Root-confined.** Request paths are resolved against the scanned inventory;
  traversal, absolute paths and paths outside the root are rejected before any
  file access.
- **No secrets handling.** The console does not redact artifact contents. Point
  it only at directories that are safe to display.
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
npx vitest run --config vitest.offline.config.ts packages/lab-console/tests
```
