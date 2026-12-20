<!--
Copied verbatim from Dirgha-AI/savvy `docs/task-api.md` (PR #21), section
"HTTP API" route table. The contract test in src/savvy/__tests__/contract.test.ts
parses this fixture and pins SAVVY_HTTP_ROUTES against it, so engine route drift
fails loudly. When the engine adds or changes a route, update this fixture and
the adapter together.
-->
| Method | Path | Body / query | Result |
|---|---|---|---|
| POST | `/task/start` | `{goal?, task_id?, steps?}` | task status (running) |
| GET/POST | `/task/status` | `task_id?` | task status |
| POST | `/task/pause` | `{task_id?}` | task status (paused) |
| POST | `/task/resume` | `{task_id?}` | task status (running) |
| POST | `/task/stop` | `{task_id?}` | task status (stopped) |
| POST | `/task/inject` | `{task_id?, message}` | event + state |
| POST | `/task/respond` | `{task_id?, request_id?, message}` | event + state |
| POST | `/task/request-input` | `{task_id?, prompt}` | `request_id` (adapter/host handshake) |
| GET/POST | `/task/events` | `task_id?, after?, limit?` | ordered events |
| GET | `/task/events/stream` | `task_id?, after?`, `Last-Event-ID` | SSE stream |
| GET | `/task/screenshots` | `task_id?` | screenshot artifact list |
| POST | `/task/screenshots` | `{task_id?, name?}` | capture one screenshot artifact |
| POST | `/task/action` | `{task_id?, action, approval_id?}` | action outcome |
| POST | `/task/approval` | `{task_id?, action, source?}` | host approval id |

<!--
Copied verbatim from the same section:

Errors are JSON `{"error": "...", "code": "..."}` with stable codes:
`unauthorized`, `invalid_token_file`, `task_not_found`, `task_exists`,
`invalid_transition`, `invalid_action`, `invalid_request`, `invalid_json`,
`invalid_body`, `payload_too_large` (413), `length_required` (411),
`unsupported_transfer_encoding`, `approval_required`, `approval_denied`,
`gate_block`, `unknown_request`, `request_already_answered`,
`unsupported_action`, `screenshot_unsupported`, `not_found`,
`method_not_allowed`.
-->
