# Agent and enterprise integrator quickstart

This page takes an integrator or an automation agent from zero to a governed
task using public docs only, with machine-readable and human-readable paths
side by side.

- **Human path:** install, sign in, run one task, read what it did.
- **Machine path:** OpenAPI, MCP `tools/list`, ACP, and `dirgha --json` output
  with a stable exit-code contract.

All commands below are **examples** to copy and adjust. They describe
documented commands; run `dirgha <verb> --help` for the exact flags on your
build. Normative detail lives in the pages linked at the end; this page does
not replace it.

---

## 1. Install and verify

Prerequisite: Node.js 22 or newer. Rust stable is optional and only needed to
build the native kernel from source.

One-command install, then two verifications:

```bash
# bash
npm install -g @dirgha/code
dirgha demo     # zero-key offline proof — no account or API key needed
dirgha doctor   # exits 0 when ready; add --json for the machine report
```

```powershell
# PowerShell
npm install -g @dirgha/code
dirgha demo
dirgha doctor
```

`demo` runs a deterministic offline check that writes a signed receipt,
verifies it, and confirms tampered copies fail. `doctor` reports the local
environment. Neither one needs an account, a model key, or a server.

Alternative: build the current source instead of the npm release:

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha
npm ci
npm run build
node bin/dirgha.mjs doctor
```

PowerShell: replace `cd dirgha` with `Set-Location dirgha` and chain the
remaining commands line by line.

See [getting-started.md](getting-started.md) for the full first-run
walkthrough, including the optional native build and
[windows-installation.md](windows-installation.md) on Windows.

---

## 2. First local task

### 2.1 `dirgha setup`

```bash
dirgha setup
```

The wizard has three steps: pick a provider, authenticate, pick a default
model. On a non-interactive shell it prints how to configure manually instead
of prompting.

For a bring-your-own-key (BYOK) provider, step 2 prompts for the key with
input hidden: the typed value does not echo, and the value is stored at
`~/.dirgha/keys.json` with file mode `0600`. Type the key only into that
hidden prompt. Do not put a real key on the command line, where it is visible
in shell history and process lists. The same file is written by
`dirgha login --provider=<name>` when no `--key` value is given; with `--key`
the CLI warns that the argv value is visible.

For headless use, pass the key through the environment instead of the hidden
prompt:

```bash
# bash
export OPENROUTER_API_KEY='<paste-key-here>'
dirgha models list
dirgha keys list   # values are masked
```

```powershell
# PowerShell
$env:OPENROUTER_API_KEY = '<paste-key-here>'
dirgha models list
dirgha keys list
```

`keys list` masks values. Use it to confirm a key is stored; never print a
raw key into a log or a ticket.

Prefer no key at all? Run fully offline against a local model server:

```bash
ollama pull qwen2.5-coder:7b
dirgha -m ollama/qwen2.5-coder:7b
```

See [local-models.md](local-models.md) for llama.cpp and related options.

### 2.2 Run one task and check it

```bash
cd your-project
dirgha init                                    # writes DIRGHA.md, read every session
dirgha ask "find where we parse config files and explain it"
```

To keep the agent from declaring its own success, name a check that must exit
0:

```bash
dirgha verify "fix the parser edge case" --accept "npm test"
```

After a run, read what happened:

```bash
dirgha audit tail   # recent tool calls and decisions
dirgha stats today  # usage summary
```

Session export and evidence commands are covered in
[approval and evidence](#approval-and-evidence).

---

## 3. Enterprise self-host

Start the control plane on one host with
Docker Compose. This is the smallest real deployment: one container, one
SQLite database on a named volume, served on `:4100`.

Prerequisites: Docker Engine with Compose v2, 2 vCPU and 2 GB RAM minimum.

```bash
# bash — example
cd deploy/compose
cp .env.example .env
openssl rand -hex 32   # paste the 64 hex characters after DIRGHA_MASTER_KEY= in .env
docker compose up -d --build
curl http://localhost:4100/api/v1/health
docker compose ps      # STATUS should read healthy after about 20 seconds
```

```powershell
# PowerShell — example
Set-Location deploy/compose
Copy-Item .env.example .env
openssl rand -hex 32   # paste the 64 hex characters after DIRGHA_MASTER_KEY= in .env
docker compose up -d --build
curl.exe http://localhost:4100/api/v1/health
docker compose ps
```

If `DIRGHA_MASTER_KEY` is empty the container exits `78` and names the
variable. That is the intended failure; check `docker compose logs
control-plane`.

### 3.1 First account, workspace, and token

The API is the interface in this topology, so the first account, workspace,
and token are created with `curl`. The values below are examples. Use
`curl.exe` in PowerShell so the request is not rewritten to
`Invoke-WebRequest`, and mind the quoting difference: single quotes in bash,
double quotes in PowerShell.

```bash
# bash — example. Password: 10+ characters. Save the session cookie and note
# the csrfToken in the response body.
curl -sS -c cookies.txt -X POST http://localhost:4100/api/v1/auth/register \
  -H 'content-type: application/json' \
  -d '{"email":"you@example.com","password":"change-this-password"}'

CSRF='<paste-csrfToken-here>'
curl -sS -b cookies.txt -X POST http://localhost:4100/api/v1/workspaces \
  -H 'content-type: application/json' -H "x-dirgha-csrf: $CSRF" \
  -d '{"name":"Default"}'

curl -sS -b cookies.txt -X POST http://localhost:4100/api/v1/tokens \
  -H 'content-type: application/json' -H "x-dirgha-csrf: $CSRF" \
  -d '{"workspaceId":"<paste-workspace-id>","name":"laptop"}'
```

```powershell
# PowerShell — example
curl.exe -sS -c cookies.txt -X POST http://localhost:4100/api/v1/auth/register -H 'content-type: application/json' -d '{"email":"you@example.com","password":"change-this-password"}'
$CSRF = '<paste-csrfToken-here>'
curl.exe -sS -b cookies.txt -X POST http://localhost:4100/api/v1/workspaces -H 'content-type: application/json' -H "x-dirgha-csrf: $CSRF" -d '{"name":"Default"}'
curl.exe -sS -b cookies.txt -X POST http://localhost:4100/api/v1/tokens -H 'content-type: application/json' -H "x-dirgha-csrf: $CSRF" -d '{"workspaceId":"<paste-workspace-id>","name":"laptop"}'
```

The token in the response starts with `drg_live_` and is shown once. Delete
`cookies.txt` when done; it is a live session.

### 3.2 Sign the CLI in and run a governed task

`dirgha login --server` verifies the token against `GET /api/v1/auth/me`
before writing anything, then stores `{url, token}` in
`~/.dirgha/control-plane.json`. A rejected token never lands on disk.
`--url` is an accepted alias of `--server`.

The `--token` value travels on the command line, so read it without echo and
clear it when done:

```bash
# bash — example
read -s DIRGHA_CP_TOKEN
dirgha login --server http://localhost:4100 --token "$DIRGHA_CP_TOKEN"
unset DIRGHA_CP_TOKEN
dirgha doctor
dirgha status
```

```powershell
# PowerShell — example
$SecureToken = Read-Host -AsSecureString 'Control-plane token'
$BSTR = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($SecureToken)
$env:DIRGHA_CP_TOKEN = [System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($BSTR)
dirgha login --server http://localhost:4100 --token $env:DIRGHA_CP_TOKEN
Remove-Item Env:\DIRGHA_CP_TOKEN
dirgha doctor
dirgha status
```

Rotate or revoke the token if it was ever copied into history, a log, or a
ticket. The token plaintext exists once, in the mint response and in the
local config file above; only hashes are stored by the server.

First governed task against the deployment:

```bash
dirgha ask "hello"
dirgha verify "summarise the auth flow" --accept "npm test"
```

### 3.3 Identity: OIDC, SAML and SCIM

Point the deployment at your identity provider. The control plane is an OpenID
Connect relying party and a SAML 2.0 service provider, not a single-vendor
integration: the same code runs against Keycloak, Microsoft Entra ID, and Okta.
Group claims or SAML group attributes map to roles (`admin`, `approver`,
`viewer`) and membership is rewritten at each sign-in; no role can escalate to
`owner` from a claim. SAML 2.0 supports SP-initiated Web Browser SSO
(HTTP-Redirect AuthnRequest, HTTP-POST ACS, signed Response/Assertion
validation, single-use assertion IDs); setup and limits are in
[`security/SAML-SSO.md`](security/SAML-SSO.md).

Inbound SCIM provisioning (`/scim/v2/...`) exists separately and is scoped to
one configured workspace. It stays disabled with a `503` until
`DIRGHA_SCIM_WORKSPACE_ID` and `DIRGHA_SCIM_BEARER_TOKEN` are set, supports
Users and Groups, and can never grant `owner`.

Environment variables for all three paths, the Entra ID and Okta claim notes,
and the Keycloak proof deployment are listed in
[`../packages/control-plane/README.md`](../packages/control-plane/README.md)
(Enterprise SSO), [`security/SAML-SSO.md`](security/SAML-SSO.md), and in
[privacy/DATA-RESIDENCY.md](privacy/DATA-RESIDENCY.md). Do not put the
client secret or the SCIM bearer token on a command line; supply them through
the environment or the container's `environment` block, as shown in
[../deploy/compose/README.md](../deploy/compose/README.md).

---

## 4. Agent path

### 4.1 OpenAPI

The control plane publishes its full HTTP contract from the live route table,
so the description cannot drift from the served routes:

```bash
# bash — example
curl http://localhost:4100/api/v1/openapi.json
```

```powershell
# PowerShell — example
curl.exe http://localhost:4100/api/v1/openapi.json
```

Authenticate with the `dirgha_session` cookie plus the `x-dirgha-csrf` header,
or with `Authorization: Bearer drg_live_...`. The per-endpoint table is in
[`../packages/control-plane/README.md`](../packages/control-plane/README.md),
with the protocol boundary stated in [PROTOCOL.md](PROTOCOL.md).

### 4.2 MCP `tools/list`

The native kernel serves its tools over stdio. This request lists them and
returns full JSON schemas:

```bash
# bash — example
printf '%s\n' \
  '{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' \
  | dirgha-native-host --mcp
```

```powershell
# PowerShell — example
@'
{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}
{"jsonrpc":"2.0","id":1,"method":"tools/list"}
'@ | dirgha-native-host --mcp
```

Every call passes through the safety gate. Run `tools/list` against your
build for the live schemas; [mcp-tools.md](mcp-tools.md) is generated from the
same reply. The Savvy computer-use surface and client configuration for
opencode, Hermes and codex are in [mcp-guides.md](mcp-guides.md).

In the enterprise deployment, workspace MCP server registration is an admin
act and each tool call is gated before it reaches the server. The allowlist
contract and probe/call endpoints are described in
[`../packages/control-plane/README.md`](../packages/control-plane/README.md)
(MCP servers, gated).

### 4.3 ACP

The control plane can host one operator-configured agent over the Agent Client
Protocol: JSON-RPC 2.0 over stdio, `protocolVersion: 1`, with baseline methods
`initialize`, `session/new`, `session/prompt`, the `session/cancel`
notification, and client methods `session/update` and
`session/request_permission`.

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/v1/acp/sessions` | Start one session from `{workspaceId, cwd?}` → `201 {session}` |
| `GET` | `/api/v1/acp/sessions?workspaceId=` | List running sessions for one workspace |
| `GET` | `/api/v1/acp/sessions/<id>` | Read one session's phase, turns, and trace id |
| `GET` | `/api/v1/acp/sessions/<id>/events` | Out-of-band SSE: approvals and notices |
| `POST` | `/api/v1/acp/sessions/<id>/prompt` | Send one turn, streamed as SSE |
| `POST` | `/api/v1/acp/sessions/<id>/abort` | Cancel the turn, kill the tree, seal the trace |

The executable comes only from operator configuration
(`DIRGHA_ACP_AGENT_COMMAND` / `DIRGHA_ACP_AGENT_ARGS`); request fields for a
command are ignored. Each permission request is judged before the agent is
answered: `ALLOW` selects allow-once, `REFUSE` selects the reject option with
the policy reason attached, `ESCALATE` opens a real 45-second approval and
silence is refusal. Every decision lands in the trace, and the session seals
one signed trace bundle when it ends. Full frames and gate detail are in
[`../packages/control-plane/README.md`](../packages/control-plane/README.md)
(ACP agent host).

### 4.4 CLI `--json` and the NDJSON exception

Read the exit code as the coarse class and the JSON payload as the reason.
Branch on `0` versus non-zero first; then check the payload (`status`,
`valid`, `ok`, or a named failure code) before deciding what to do. The
normative exit-code table, including what each non-zero value means inside the
verb that defines it, is in [EXIT-CODES.md](EXIT-CODES.md).

`status`, `doctor`, `models list|info`, and `keys list` use the stable
single-document envelope below. Other verbs are migrating; treat each verb's
help and the exit-code table as the source of truth until they adopt the same
shape.

Success (example):

```json
{ "ok": true, "data": { "status": "READY" } }
```

Failure (example):

```json
{ "ok": false, "error": { "code": "NOT_FOUND", "message": "No model matched that id", "hint": "Run dirgha models list." } }
```

Two rules hold for a caller:

1. **Single JSON document** (`demo --json`, `evidence export`/`verify`,
   `status --json`, `policy ... --json`): parse stdout as one JSON value and
   read `status` / `ok` / `valid` plus any `code` or `errors` field.
2. **NDJSON exception** (`dirgha --json "<prompt>"`, `audit ... --json`):
   the output is a stream of newline-delimited JSON events, not one document.
   Read one object per line until EOF. A prompt run exits `2` only when the
   run stops with an error; `MAILBOX-TIMEOUT`, `demo` `PASS`/`FAIL`, and
   similar named reasons live in the payload, not in the exit code alone.
   `doctor --json` is **not** in this list: it prints one JSON document (the
   report, or `{ "ok": true, "data": … }`), so parse stdout as a single value.

```bash
# bash — example: one JSON object per line
dirgha --json "summarise this repository" | while IFS= read -r line; do echo "$line"; done
```

```powershell
# PowerShell — example
dirgha --json "summarise this repository" | ForEach-Object { $_ }
```

If a field name differs on your build, trust the newer of the verb help and
[EXIT-CODES.md](EXIT-CODES.md) and adapt the parser.

---

## 5. Approval and evidence

Every gated action records a decision before execution: allow, refuse, or
escalate. An approval is bound to the digest of the exact action, so a ticket
minted for one action does not apply to another. The record is hash-chained
and signed; verification is offline and works with the service stopped.

### Inspect

```bash
dirgha audit list 20          # last 20 local entries
dirgha audit tail             # follow the local log
dirgha audit search <query>   # entries containing <query>
dirgha audit kinds            # tally by kind
dirgha audit list 20 --json   # one JSON object per line
dirgha evidence path          # print the local evidence ledger path
dirgha policy status          # active profile and gate state
```

Against the control plane, list the approval queue and live events:

```bash
# bash — example
curl -b cookies.txt http://localhost:4100/api/v1/approvals?workspaceId=<workspace-id>
curl -b cookies.txt -N http://localhost:4100/api/v1/events?workspaceId=<workspace-id>
```

### Verify

```bash
# canonical evidence bundles (example)
dirgha evidence export --out evidence-bundle.json
dirgha evidence verify --in evidence-bundle.json --key <trusted-public.pem>

# policy manifests (example)
dirgha policy verify <manifest.json> --pubkey <public.pem>

# per-host receipts, verified with the daemon stopped (example)
dirgha-hostd verify-ledger --ledger <dir>/ledger.jsonl --pubkey <dir>/host.pub
```

`dirgha evidence verify` exits `0` only when the chain is unbroken and every
signature matches the supplied public key. A broken chain exits `2`.
`dirgha-hostd verify-ledger` checks the host's hash-chained ledger offline with
its published key, exits `0` when every receipt verifies and `1` on any break.
The canonical bundle and the per-host receipt are different artefacts with
different verification lines; they are not interchangeable. See
[host-exec.md](host-exec.md) and [demo.md](demo.md).

### Export

```bash
dirgha export-session <session-id> session.json
dirgha policy evidence --out <evidence-pack.json>
dirgha evidence export --format jsonl --out receipts.jsonl
```

Control-plane exports: signed policy manifests through
`GET /api/v1/policies/<id>/export`, and the per-workspace audit bundle
through `GET /api/v1/traces/export?workspaceId=...` (admin only; `format=json`
default, `format=ndjson` for line-delimited output, with an
`x-dirgha-bundle-digest` header). See
[`../packages/control-plane/README.md`](../packages/control-plane/README.md)
(Audit export and retention).

Approvals close after 45 seconds; silence is refusal. Decide inside the
window through `POST /api/v1/approvals/<id>/decide`; after the window the
endpoint returns `410`.

---

## 6. Error handling

### CLI exit codes

| Code | Meaning | Retry guidance |
|---|---|---|
| `0` | Success, including `--help` / `--version` and a clean broken-pipe close. | Do not retry. Parse the payload. |
| `1` | Refusal or failure: unknown verb, bad `--sandbox` value, missing required argument, policy error, unbuilt `dist/`, degraded `doctor`, uncaught exception. | Read stderr first. Fix the cause; do not blind-retry unchanged. |
| `2` | Meaning owned by the verb: usage error in most subcommands, `agent inbox --wait` deadline, prompt run ending in `stopReason: "error"`, fatal including a missing provider key. | Fix arguments inside that verb. Never branch on `2` across verbs. |
| `75` | One-shot prompt reached `--max-turns` (`EX_TEMPFAIL`). | Resume the printed session id: `dirgha --resume <session-id> "<prompt>"`. |
| `78` | Control-plane process only (`EX_CONFIG`), not a CLI code. | Fix the deployment variable named on stderr, then restart the server. The CLI has no `78`. |
| `130` / `143` | Interrupt or termination after cleanup on the prompt path. | Treat as operator stop, not success or failure of the task. |
| passthrough | Hardcoded verbs (`login`, `setup`, `connect`, …) return their target's code unchanged. | Follow the target verb's own table. |

Full contract and audit table: [EXIT-CODES.md](EXIT-CODES.md). `dirgha demo`
follows its own `0` pass / `1` step failed / `2` usage split.

### Control-plane status and named failures

| Status / code | Meaning | Retry guidance |
|---|---|---|
| `401` | No valid session or bearer token. | Re-authenticate; do not retry with the same token. |
| `403` | Authenticated but not allowed for that workspace or role (includes `oauth_email_unverified`). | Check workspace membership and role; do not retry unchanged. |
| `410` | Approval window already closed. | Start a new approval; the old ticket cannot be decided. |
| `503 master_key_unconfigured` | `DIRGHA_MASTER_KEY` missing, so policy signing is refused. | Set the master key and restart. |
| `503 pilot_not_configured` | `DIRGHA_PILOT_WORKSPACE_ID` unset. | Configure the pilot workspace or stop using pilot routes. |
| `503 scim_not_configured` | SCIM bearer token or workspace id unset. | Configure both before calling SCIM. |

Named codes are authoritative over the HTTP status alone; include the code in
logs and tickets.

---

## 7. Security

### Secrets

- Prefer the environment or a hidden prompt. Never place a secret in argv,
  where it is visible in history and process lists. That rule covers model
  keys, `DIRGHA_MASTER_KEY`, OAuth/OIDC client secrets, the SCIM bearer
  token, and control-plane tokens.
- Model keys: `dirgha setup` BYOK hidden prompt, `dirgha login
  --provider=<name>` without `--key`, or a provider environment variable such
  as `<PROVIDER>_API_KEY`. Confirm storage with `dirgha keys list` (masked).
- Control-plane token: `dirgha login --server <base> --token <...>` stores the
  value in `~/.dirgha/control-plane.json` after verifying it. Read it with
  echo disabled (section 3.2), clear the shell variable, and revoke if it was
  exposed.
- Deployment keys: `DIRGHA_MASTER_KEY` comes from the environment only. In the
  Compose topology `.env` is gitignored but stored in plain file form on the
  host; protect the host and never commit it. Rotating the master key makes
  previously encrypted signing keys unreadable, so treat rotation as a
  migration, per
  [../deploy/compose/README.md](../deploy/compose/README.md) (Limits).

### Telemetry

Telemetry is off by default. Nothing is sent until you explicitly opt in, and
the telemetry ping never carries prompts, file contents, keys, or file paths.
Audit sync to a gateway is opt-in per gateway and off by default too:
`dirgha telemetry enable` opts the current gateway (`DIRGHA_GATEWAY_URL`,
default `https://api.dirgha.ai`) in, and while you are logged in each turn's
audit records go to that gateway; `dirgha telemetry disable`,
`DIRGHA_TELEMETRY=0` or `dirgha logout` stops it. The update check is not
telemetry and stays on until you stop it (`DIRGHA_NO_UPDATE_CHECK=1`).
Status and control:

```bash
dirgha telemetry status
dirgha telemetry disable    # default state
```

The full field list and consent flow are in
[privacy/CLI-TELEMETRY.md](privacy/CLI-TELEMETRY.md).

### Policy profiles

| Profile | Lokahi policy gate | Arniko scan | Best for |
|---|---|---|---|
| `developer` *(default)* | Off | Off | Solo builders; no overhead |
| `safe-dev` | Advisory (log only) | Off | Seeing calls without blocking |
| `team` | Enforced (fail-closed) | Pre-commit scan | Shared repositories |
| `enterprise` | Enforced + signed manifests | Pre-commit and write guard | Regulated teams, verifiable traces |
| `robotics` | Enforced + S2 human approval | On | Simulation and physical-AI pipelines |

Per session: `--profile <name>`, `--lokahi`, `--arniko`. The organization
lock at `/etc/dirgha/policy.json` (or `DIRGHA_ORG_POLICY`) fails closed on
managed machines and cannot be overridden by a bypass flag. Inspect the
resolved profile with `dirgha policy status`. The gate model, approval
binding, and ledger properties are in [safety.md](safety.md) and
[ARCHITECTURE.md](ARCHITECTURE.md).

---

## 8. Human versus agent

| Surface | Entry point | Auth | Output | Use it when |
|---|---|---|---|---|
| **CLI / TUI** | `dirgha`, `dirgha ask "<prompt>"`, `dirgha verify "<goal>" --accept "<cmd>"` | Provider keys from the environment or `~/.dirgha/keys.json`; no Dirgha account | Text by default; NDJSON events with `--json` | One task, a script, or CI. The local default needs no server. |
| **Desktop** | Tauri app plus JSON-RPC sidecar | Local process boundary and workspace trust state | Interactive panels, terminals, approval review | A person reviews diffs, terminals, and approvals in one window. |
| **Web console** | Control-plane bundle (`STATIC_DIR`) | `dirgha_session` cookie + CSRF, or `drg_live_...` bearer token; roles `owner` > `admin` > `approver` > `viewer` | HTTP JSON, SSE live events, approval queue with `secondsRemaining` | Approvers and auditors decide and read records from a browser. |
| **OpenAPI / MCP / ACP** | `GET /api/v1/openapi.json`; `dirgha-native-host --mcp` (`tools/list`); `/api/v1/acp/sessions...` | HTTP auth as above; MCP over stdio; ACP by operator-configured agent | Full OpenAPI description, JSON-RPC tool schemas, SSE frames | An agent or integrator drives every step without a terminal. |

`dirgha web` starts a separate read-only localhost dashboard (audit, cost,
ledger) and never binds `0.0.0.0`; it is not the web console above.
Architecture detail, deployment shapes, and the protocol seam are in
[ARCHITECTURE.md](ARCHITECTURE.md) and [PROTOCOL.md](PROTOCOL.md), with wide
coverage gaps stated plainly in [KNOWN-LIMITS.md](KNOWN-LIMITS.md).

---

## Further reading

- [getting-started.md](getting-started.md) — canonical quickstart from a
  fresh clone.
- [README.md](../README.md) — overview, install, and progressive governance.
- [EXIT-CODES.md](EXIT-CODES.md) — exit codes and `--json` branching rules.
- [mcp-tools.md](mcp-tools.md) — generated native tool registry.
- [PROTOCOL.md](PROTOCOL.md) — desktop app-server contract and coverage.
- [ARCHITECTURE.md](ARCHITECTURE.md) — surfaces, execution path, evidence.
- [safety.md](safety.md) — gate, approvals, ledger, and limits.
- [demo.md](demo.md) — zero-key offline proof and receipt format.
- [host-exec.md](host-exec.md) — loopback host receipts and offline verify.
- [../deploy/compose/README.md](../deploy/compose/README.md) — one-VM Compose.
- [`../packages/control-plane/README.md`](../packages/control-plane/README.md)
  — endpoints, SSO, ACP, audit export.
- [privacy/CLI-TELEMETRY.md](privacy/CLI-TELEMETRY.md) — telemetry policy.
- [privacy/DATA-RESIDENCY.md](privacy/DATA-RESIDENCY.md) — residency and SCIM.
