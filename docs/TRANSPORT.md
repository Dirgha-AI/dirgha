# Transport — one typed client, two hosts

Status: **unified contract (W96, 2026-12-16)**. The desktop UI talks to the
app server through one typed interface, `ClientRuntime`
(`desktop/src/rpc/contracts.ts`), regardless of which host it runs on.
Two adapters implement it:

| Host | Adapter | Transport | Path to the app server |
|---|---|---|---|
| Desktop (Tauri) | `desktop/src/rpc/tauriRuntime.ts` | Tauri IPC `rpc_request` | Rust bridge (`desktop/src-tauri/src/sidecar.rs`) → stdio JSON-RPC to the sidecar process |
| Browser (Web) | `desktop/src/rpc/browserRuntime.ts` | HTTP + WebSocket `/api/rpc` | The local service's WebSocket endpoint |

`desktop/src/rpc/adapter.ts` is the single selection path:
`createClientRuntime("desktop")` returns the native runtime,
`createClientRuntime("browser", { chooseDirectory })` builds the browser
one. `detectHostKind()` infers the host from the runtime environment
(Tauri exposes `__TAURI_INTERNALS__`). The parity tests in
`desktop/src/rpc/adapter.test.ts` run the representative flow (connect,
list, one governed read-only operation, one typed error) against both
adapters with fake transports — mocked Tauri `invoke` and a mocked
`WebSocket`. That proves adapter/API parity, not server behaviour.

## Error vocabulary (shared)

Both adapters raise a `TransportError` (`desktop/src/rpc/errors.ts`)
implementing `BridgeError` with a stable `code`, `message` and
`retryable`. The shared codes live in `TRANSPORT_ERROR_CODES`:

| Code | Meaning |
|---|---|
| `NOT_CONNECTED` | The request was not sent: no live connection. |
| `CONNECTION_LOST` | The connection dropped; the request may or may not have been applied. |
| `RESPONSE_TIMEOUT` | The service did not answer in time; the task may still be running. |
| `RESULT_UNKNOWN` | A side-effecting request may have been applied; inspect state before trying again. Never auto-retried. |
| `REQUEST_TOO_LARGE` | The request exceeds the service message limit. |
| `RPC_ERROR` | The app server returned an error without a stable code. |
| `UNSUPPORTED_CAPABILITY` | The capability does not exist on this host. The operation is not faked and the host is never silently switched. |

Host-specific codes remain where they belong: `AUTH_REQUIRED`,
`HTTP_ERROR`, `DISCONNECTED`, `CLIENT_BUSY`, `WEB_BUILD_MISMATCH`,
`NO_THREAD` and `UPLOAD_TOO_LARGE` are browser-session concerns (HTTP
auth, file uploads, the pending-request cap), while the native bridge
reports its own lifecycle failures (`SIDECAR_LAUNCH_FAILED`,
`SIDECAR_NOT_FOUND`, `SIDECAR_ALREADY_RUNNING`, and friends). When the
service sends an app error, both hosts surface its stable `code`,
`message` and `retryable`, and `BridgeError.data` is the service's wire
`error.data` object on both transports.

## Cancellation and retry semantics (identical)

Neither transport auto-retries a side-effecting request. The service
advertises its retry policy in the `initialize` handshake
(`capabilities.requestRetry`): read methods and keyed submissions
carrying a non-empty idempotency key may be resent; everything else is
never resent. Both adapters apply the same rule —
`isSafeRetryRequest` in `errors.ts`, mirrored in
`src-tauri/src/sidecar.rs` — so a **lost or timed-out side-effecting
request reports `RESULT_UNKNOWN` with `retryable: false` on both
hosts**, never a bare "retryable" timeout. On the web, a lost read
reconnects and retries with bounded attempts and a frozen copy of the
original params; the native bridge never reconnects mid-request (local
IPC does not drop the way a socket does) but reports the same
`RESULT_UNKNOWN` if a write's answer never arrives. Approval responses
(`approval/respond`) are not read methods and carry no idempotency key,
so they are never auto-retried on either host.

Both adapters also honour the service's per-method response budgets
(`capabilities.requestTimeouts`) with the same 5-second margin, default
30 seconds and 120/125 seconds for the long-running test method.

## Capability matrix

`HOST_CAPABILITY_MATRIX` in `adapter.ts` names the non-RPC members of
`ClientRuntime` per host:

- `supported` — does the same thing on both hosts (`status`,
  `onNotification`, `onStatus`).
- `adapted` — the honest host equivalent: file pickers become a
  server-side folder picker plus thread-scoped uploads (web only);
  `restart` becomes a reconnect (web) versus a sidecar restart
  (desktop); `openPath` copies the path to the clipboard on web
  instead of opening it in the default application; `exportDiagnostics`
  downloads a JSON file on web instead of writing one to disk.
- `unsupported` — genuinely unavailable. Optional methods stay absent
  and callers feature-check them (`serviceStatus`, `stopService` on web;
  `downloadFile` on desktop; `onLog` on web). Methods that exist must
  either do the real work or throw a typed `UNSUPPORTED_CAPABILITY`
  error — `checkForUpdate`/`installUpdate` on web — never a fake
  success.

The web host hides update controls from its settings card when
`runtime.host.updates` is false, so the typed error is a safety net,
not the primary path.

## Remaining differences (known, intentional)

- Web `openPath` copies the path to the clipboard; desktop opens it.
  Both succeed, but they do different things — the web host has no
  local filesystem reader to open files with.
- Web `onLog` is a no-op: the web service does not stream sidecar
  stderr. Log events simply never arrive on web.
- Web auto-reconnects (bounded, with backoff); desktop requires an
  explicit restart to replace the sidecar process.
- The web adapter caps pending requests at 64 (`CLIENT_BUSY`); the
  native bridge has no client-side cap.
- Native `status()` reports sidecar lifecycle failures with its
  `SIDECAR_*` codes; web `status()` reflects the browser connection
  state instead.
