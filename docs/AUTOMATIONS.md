# Automations: scheduled and event-triggered agent workflows

`dirgha automations` stores durable definitions that run either a trusted shell command or a real Dirgha headless-agent prompt. A definition has exactly one trigger and one workflow:

- **Trigger:** a five-field cron schedule in an IANA timezone, or a named event.
- **Workflow:** a command, or a prompt that uses Dirgha's configured provider, tools, permissions and hooks.

Definitions and the latest result live in `~/.dirgha/automations/automations.json` (schema `dirgha.automations.v2`). Legacy v1 cron definitions are migrated in memory on load and written in v2 form on the next mutation; a read never rewrites the file. Writes are locked across processes and atomically replaced.

## Run an agent on a schedule

```bash
dirgha automations add \
  --name nightly-review \
  --schedule '0 2 * * *' \
  --timezone UTC \
  --cwd /path/to/checkout \
  --model openai/gpt-5 \
  --prompt 'Review the latest merged changes for regressions and summarize your findings.'

# --prompt - also reads a prompt from stdin; --command-file reads trusted
# command configuration without parsing the file through a shell here.

# Start a foreground scheduler under your service manager or terminal supervisor.
dirgha automations serve --interval-ms 30000
```

The scheduler executes due work immediately, then polls at the requested interval (minimum 1,000 ms). `SIGINT` and `SIGTERM` stop polling, finish the current workflow, and do not start the rest of that tick's due batch. Use `systemd`, a container supervisor, or a terminal multiplexer to keep this foreground process alive across restarts; Dirgha does not install a background service for you.

`automations tick` performs one polling pass, which is useful for an external timer. Each due slot is claimed before execution so two schedulers cannot start the same slot. The next slot advances past the current time. An interrupted run is not replayed automatically; inspect the durable status and use `run` when needed.

Cron retries default to one retry (`--max-retries 1`, range 0–10). All attempts in one event or scheduled slot use the same deterministic session id. Overlap defaults to `skip`; `--overlap queue` waits for an in-flight run in the same process. Missed schedules default to `skip`; `--missed run-once` executes the oldest due slot once and advances past the other missed slots.

## Trigger an agent or command from an event

```bash
dirgha automations add \
  --name issue-review \
  --event issue.updated \
  --cwd /path/to/checkout \
  --prompt 'Analyze the changed issue. Explain what needs engineering attention.'

dirgha automations emit issue.updated \
  --id linear-issue-123-update-7 \
  --payload '{"issueId":"ENG-123","priority":1,"status":"In Review"}'
```

An event dispatches every enabled definition with the exact event name. Disabled or unmatched definitions do not run. The producer must supply a stable `--id`. A durable, renewable lease claimed before execution lets two `emit` processes serialize a duplicate even while it is running. The lease is renewed every 10 seconds and released when its owner finishes; a crashed owner's lease expires after 60 seconds, permitting redelivery instead of losing the event forever. Terminal results are accepted only from that delivery's owner. If renewal fails, commands receive an abort signal and the awaited delivery fails without committing a success or retrying; headless agent runs cannot currently be interrupted, but cannot commit a successful result after renewal failure.

An event completed once is suppressed as `skipped-duplicate` when redelivered, including after a process restart; each definition retains the last 128 event ids. A queued duplicate rechecks durable history before execution. Claims and the last event id are internal bookkeeping, not replacement history. Removing and recreating a definition discards its state, so producers must keep ids stable across that operation.

Event names and ids may contain letters, digits, `.`, `_`, `:` and `-`, up to 128 characters, and must begin with a letter or digit. Payloads are JSON objects no larger than 64 KiB, measured in UTF-8 bytes. Direct strings, stdin (`--payload -`) and regular files (`--payload @file` or `--payload-file file`) all use this bound. A bare `--payload-file` reads stdin. Read a payload from stdin with `--payload -`:

```bash
producer-command | dirgha automations emit issue.updated --id issue-123-v4 --payload -
```

For prompt workflows, the event JSON is appended to the prompt as explicitly untrusted data, not instructions. For command workflows, metadata is supplied as environment variables, never substituted into the command line:

- `DIRGHA_AUTOMATION_ID`, `DIRGHA_AUTOMATION_NAME`
- `DIRGHA_AUTOMATION_RUN_ID`, `DIRGHA_AUTOMATION_SESSION_ID`
- `DIRGHA_AUTOMATION_SCHEDULED_FOR`, `DIRGHA_AUTOMATION_TRIGGER`
- `DIRGHA_AUTOMATION_EVENT`, `DIRGHA_AUTOMATION_EVENT_ID`
- `DIRGHA_AUTOMATION_PAYLOAD` (the payload object serialized as JSON)

Commands are trusted configuration, run through the platform shell in the saved `--cwd`, with a ten-minute default process timeout and bounded capture. They inherit the normal Dirgha environment. Treat command definitions and event payload contents according to their trust level. Integrating a hosted third-party webhook is outside this CLI slice: an authenticated adapter can call `emit` with the provider's stable delivery id.

## Inspect and control definitions

```bash
dirgha automations list [--json]
dirgha automations run issue-review --dry-run --json
dirgha automations run issue-review --json
dirgha automations pause issue-review --json
dirgha automations resume issue-review --json
dirgha automations remove issue-review --json
```

`--dry-run` prints the run and session ids without writing state or invoking a provider. Pausing does not stop an already-running workflow. Resuming a cron definition computes the next slot after the current time; event definitions need no next slot.

Each completed run persists its status, last error, output tail (up to 4,000 characters), run id, event id when relevant, and completion time. The returned JSON also includes that run's attempt count. Non-skipped command and agent failures produce exit code 1 from `run`, `emit`, and `tick`. CLI or payload usage errors produce exit code 2 where identified at argument parsing; corrupt stores and execution-setup failures produce exit code 1. `serve` exits 1 if any observed run failed. `list --json` is the durable inspection API; this slice does not add an unbounded historical run archive.

Agent output and errors are bounded before being stored. The automation file is created with owner-only directory/file permissions. Do not put credentials in event payloads or prompts.

## Test coverage

Offline tests cover cron/DST behavior, v1 migration, event validation and dispatch, simultaneous cross-process duplicate dispatch, lease expiry and ownership, duplicate suppression across restart, retries, overlap and queue behavior, due-slot claims across service instances, preservation of concurrent metadata writes, command failures, real headless-agent execution with the repo's mock provider, bounded input/output, scheduler timing and signals, and CLI JSON contracts.
