# src/mcp — MCP client, server and event channels

Purpose: speak JSON-RPC 2.0 MCP over stdio or streamable-HTTP, both as a client
(consuming external servers) and as a server (`McpServer`, used by the kernel's
`--mcp` verb).

## Entry points

- `transport.ts` — `StdioTransport`, `HttpTransport` (SSE), `Transport` iface.
- `client.ts` — `DefaultMcpClient`: initialize / tools / resources, request
  correlation, timeouts; `onNotification(handler)` streams server push (CLI-36).
- `server.ts` — `McpServer`: tools, resources, permission gate, `notify()` for
  server-initiated push, `createLoopbackTransportPair()` for in-process tests.
- `events.ts` — `McpEventChannel`: topic-filtered subscription of notifications
  into a live session, bounded queue with backpressure (drops oldest, counts it),
  `BufferedEventSink` for a render-tick inbox. `ingest()` accepts either a raw
  frame or the parsed `{ method, params }` the client emits.
- `session-events.ts` — `McpSessionConsumer`: the production consumer. Subscribes
  a live `Session`, appends each notification as a `system`/`mcp.notification`
  entry (and a single counted `mcp.notification.dropped` entry when its own
  bounded queue overflows), calls `onNotice` after the durable append, and
  unsubscribes on `close()`. `/mcp connect` wires it when a session exists.

## Invariants

- Notifications (no `id`) never resolve a pending request; responses with an
  unknown id are dropped.
- A throwing notification subscriber must not break the transport read loop or
  starve other subscribers.
- Channels never touch IO; transport and time are injected for tests.

## Tests

`npx vitest run src/mcp/__tests__ --config vitest.offline.config.ts --no-file-parallelism --maxWorkers=1`

Event tests drive a real `McpServer` over the loopback pair — no subprocess.
