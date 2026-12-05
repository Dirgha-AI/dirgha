# Desktop agent panel

The desktop app's **Agent inbox** (`desktop/src/features/agents/`) is a
management page over the M14 mailbox and M19 task lifecycle
(`docs/agent-bus.md`): one session's inbox with read state, its tasks in
every lifecycle state, a send form, and task transitions. It exists so a
non-terminal user can see the agent bus — the CLI remains the source of
truth and the panel changes no mailbox semantics.

## Discovery (what the desktop app actually is)

Mapped before building, from this tree:

- **Frontend:** React 19 + Vite + TypeScript, no router. Navigation is the
  `DesktopDestination` union in `desktop/src/app/useDesktopUi.ts`
  (`threads | automations | skills | plugins | mcp | control-plane`, now
  plus `agents`); the sidebar (`DesktopSidebar.tsx`) calls
  `onDestination`, and `App.tsx` renders `ManagementWorkspace` for every
  non-thread destination. This panel follows that exact path.
- **Backend calls:** the house pattern is frontend → Tauri command
  `rpc_request` (`desktop/src-tauri/src/lib.rs`) → `RpcBridge` → the Python
  App Server sidecar, JSON-RPC over stdio, typed by
  `desktop/src/rpc/contracts.ts`. Domain Tauri commands do not exist; the
  registered commands are the generic bridge, status, restart, diagnostics
  export, and `open_path`. One management page (control plane) instead
  fetches HTTP from the frontend — the exception, not the pattern.
- **Web mode:** the same `App` also runs in a browser (`BrowserShell` +
  `BrowserRuntime`); there is no Tauri host and the webview can never spawn
  a process.
- **State:** threads/projects live in `useWorkspaceController` over RPC;
  management pages keep page-local state. The panel does the same.
- **CLI state DB:** `~/.dirgha/dirgha.db` (`src/state/db.ts`); the mailbox
  and task tables are additive tables in that one file. The panel never
  opens it directly.
- **CLI surface found:** `agent inbox --json` → `{session, messages}`,
  `agent send --json` → `{id, from, to, createdAt, attempt}`,
  `agent task create|show|<transition> --json` → a TaskView. **No
  `agent task list` verb existed**, although `AgentTaskStore.listForSession`
  did — it was unwired. M20 wires it as a read-only listing (below).

## Transport chosen, and why

The panel talks to a small interface
(`desktop/src/features/agents/agentPanelTransport.ts`):

```
listInbox(session)            listTasks(session)
sendMessage({from,to,body})   createTask({from,to,body})
taskTransition({id,verb,actor,message?})
```

whose production implementation shells the existing CLI JSON. The webview
cannot spawn processes, so the desktop runner is one thin Tauri command,
`agent_cli` (`desktop/src-tauri/src/agent_mailbox.rs`), following the
`rpc_request` house pattern for reaching native code. It executes
`dirgha <argv...>` with `std::process::Command::arg` per element — **an
argv array at every layer, never a shell string** — so message text cannot
become shell syntax. `DIRGHA_CLI_PATH` may point at a specific binary
(e.g. a Windows `.cmd` shim). In browser/web mode the runner reports the
typed missing-CLI state rather than pretending an inbox exists.

Rejected alternatives: new App Server RPC methods (Python backend +
generated types for a read-mostly panel — not bounded), and direct SQLite
access from the frontend (shared-DB coupling the brief forbids; the
webview has no SQLite anyway).

### Build vs integrate

| Need | Adopted component | Why |
|---|---|---|
| Panel UI | React 19, Vite, lucide-react icons — already pinned in `desktop/` | The house stack; no new dependency |
| Native process spawn | Rust stdlib `Command` via one Tauri command | Stdlib first (POLICY supply chain). `@tauri-apps/plugin-shell` was considered and rejected: a new dependency plus capability-scoping machinery to do what `Command::arg` already does safely |
| Mailbox backend | The existing `dirgha agent` CLI JSON (M14/M19) | Zero new backend, zero shared-DB coupling; the CLI is the maintained contract |
| JSON validation | Small hand validators in the transport | zod is not in this tree (the M19 call, `src/state/agent-tasks.ts`); adding it for these shapes would not earn its place |

No dependency was added, so there is no new licence or NOTICE obligation.
Upstream names stay out of the UI; this is a Dirgha surface
(`POLICY.md` branding rule).

## CLI JSON consumed

| Panel call | CLI argv (exact) | JSON parsed |
|---|---|---|
| `listInbox` | `agent inbox <session> --all --json` | `{session, messages: MailboxMessage[]}` (`--all` so delivered/read state is visible) |
| `listTasks` | `agent task list <session> --json` | `{session, tasks: TaskRecord[]}` — **new in M20**, see below |
| `sendMessage` | `agent send <to> --from <from> --json -- <body>` | `{id, from, to, createdAt, attempt}` |
| `createTask` | `agent task create <to> --from <from> --json -- <body>` | TaskView; the panel keeps its `task` |
| `taskTransition` | `agent task <verb> <id> --actor <actor> [--message=<q>] --json` | TaskView; the panel keeps its `task` |

Bodies travel after `--` as a single argv element: the CLI flag parser
treats everything after `--` as positional text, so even a body starting
with `-` arrives intact, and no layer ever involves a shell. The
`--message=` equals form exists for the same reason (a space-separated
value starting with `-` would be swallowed as a flag by the CLI parser).

### The one shared-code change: `agent task list`

`dirgha agent task list [<session>] [--json]` is a read-only verb over the
existing `AgentTaskStore.listForSession` (which already applies expiry,
so an overdue task lists as `failed`, never as still open). It changes no
existing verb's semantics, exit codes, or output. It was necessary because
the panel's production transport must list tasks somehow, and no listing
verb existed — a panel that could only show a task by id would not be the
brief's Tasks view. The M14/M19 suites were re-run with it (see the M20
commit). Text mode prints one `task=… state=…` line per task;
`--json` prints `{session, tasks}`.

## Truthful states

- **CLI missing / unreachable** (including browser mode): a named state —
  "The Dirgha CLI is not reachable" — with the exact install command
  `npm install -g @dirgha/code` and the underlying refusal quoted.
- **Empty inbox / empty task list:** designed empty states with the CLI
  command that would populate them; never a blank region.
- **Malformed CLI output:** an error state quoting the parse failure
  (parser message plus the first bytes). A failed read is never rendered
  as an empty list.
- **CLI refusal** (non-zero exit, e.g. `MAILBOX-FULL`,
  `AGENT-TASK-ILLEGAL-TRANSITION`): the CLI's own stderr, quoted.
- **Loading:** a plain status text while the first read is in flight
  (the house pattern has no skeleton loader to copy).

Message bodies render as React text children only — there is no
`dangerouslySetInnerHTML` in the panel, and a test proves a `<script>`
payload creates no script element. Task and read-state chips always carry
their text label; colour only reinforces it.

Accessibility floor: every control is a real button/input with a visible
label (`htmlFor`/wrapping label), `:focus-visible` outlines are stated in
the panel stylesheet, icon-only affordances carry `aria-label`s, and
notices/errors use `role="status"`/`role="alert"`. There is no PCG
component library in this tree to reuse; the gap is documented here
rather than papered over.

## What this panel deliberately cannot do

- **No live push.** The mailbox has no push transport (M14 non-goal); the
  panel re-reads on **manual Refresh** only. There is no poll timer.
- **No cross-host bus.** It reads the one local store
  (`~/.dirgha/dirgha.db`) through the local CLI, on the machine the
  desktop app runs on.
- **No message claiming/reading.** `inbox --all` lists metadata and bodies
  without claiming delivery (claiming happens through `inbox --wait` /
  `read` in a session). Opening this panel never consumes mail.
- **No card/bundle UI.** Agent Cards and signed bundles stay CLI-only.
- **Browser mode cannot drive it.** Without a Tauri host the panel shows
  the missing-CLI state; the data layer is identical where a host exists.

## Verification scope

The transport and panel are covered by vitest suites next to the code
(`agentPanelTransport.test.ts`, `AgentPanelPage.test.tsx`) plus the CLI
`task list` cases in `src/__tests__/agent-a2a.test.ts`. The Rust
`agent_cli` command is a thin, validation-first wrapper; where no Rust
toolchain/Tauri system libraries are available its build is **not**
claimed — only the TS layer and the CLI JSON contract are verified by the
suites. The exact commands and hosts are recorded in the M20 commit
report, not here, so this page carries no stale test counts.
