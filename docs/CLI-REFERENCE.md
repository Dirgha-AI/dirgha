# CLI reference

<!-- Generated from src/cli/help-text.ts by scripts/render-cli-reference.mjs. Do not edit by hand. -->

The block below is the exact text `dirgha --help` (or `dirgha help`) prints.
Additional reference tables and examples follow. Regenerate with
`node scripts/render-cli-reference.mjs --write`; CI fails when this file drifts from the CLI.

Related: [EXIT-CODES.md](EXIT-CODES.md), [getting-started.md](getting-started.md),
[receipts.md](receipts.md).

```text
dirgha — coding agent CLI

Start here: dirgha init → dirgha login → dirgha models default <id> → dirgha status → dirgha chat

Usage:
  dirgha                              Interactive REPL
  dirgha "prompt"                     One-shot non-interactive (equivalent to dirgha ask)
  echo prompt | dirgha --print        Stdin prompt → stdout answer
  dirgha --json "prompt"              NDJSON event stream
  dirgha run "prompt" --output-format stream-json
                                      Headless JSONL stream (schema-validated)

Subcommands:
Run: coding and automation
  ask "<prompt>"                      Headless agent (tools, --max-turns 30 default)
  run "<prompt>" [--output-format text|json|stream-json]
                                      Headless agent with schema-validated JSON/JSONL
                                      output and stable exit codes (--json = stream-json)
                                      Also --command <name>
  chat "<prompt>"                     Pure LLM call, no tools
  init [path] [--force]               Scaffold DIRGHA.md
  memory <list|show|add|remove> ...   Long-term memory in ~/.dirgha/memory
                                      (project subcommands use .dirgha/memory)
  wiki build [--json]                 Static repo wiki in .dirgha/wiki
  knowledge <validate|list|search|attach>
                                      Project knowledge cards in .dirgha/knowledge
  avatar <list|create|show|...>       Local Avatars: versioned instructions,
                                      role templates, portable export/import
  desktop [--port=<n>] [--dev]        Desktop workbench (aliases: ui, workbench)
  history [query]                     Browse + search local chat history
  hunks [patch-file]                  Review a diff hunk by hunk, apply a subset
  undo [n] [--session <id>]           Roll back the last N turns of a session
  agent <send|inbox|read> ...        Durable messages between local sessions
  verify "<goal>" --accept "<cmd>"    Run goal then gate on shell exit 0
  formal <check|counterexample|apply> Formal verifier: Lean proof tasks and
                                      approval-gated counterexample drafts
  jobs <post|list|show|bid|accept|fund|deliver|verify|pay|dispute> ...
                                      Canonical dirgha.job.v1 work protocol
  market <workers|providers|worker|reputation> ...
                                      Worker directory, GPU providers, reputation
  compact [sessionId]                 Force-compact a session on disk
  export-session <id> [path|-]        Dump session JSON
  import-session <path>               Load session JSON or JSONL into the store
  sessions <tree|jump|export|share|verify>
                                      Session lineage tree, JSONL/HTML export
                                      bundles + manifest, share file
  import --from <claude|codex|opencode>  Import an agent session off disk
  browser-qa <run|approve|apply|push>
                                      Real-browser journey QA, evidence,
                                      regression tests, approval-gated fixes
  submit-paper <doi>                  Fetch Crossref metadata, emit JSON
  scaffold "<prompt>" [--serve]      Spin up a new project from a prompt
  scan [--sarif] [--scanners=...]     Opt-in Arniko security scan (OASIS SARIF 2.1)
  web [--port=<n>] [--json]           Read-only localhost dashboard (audit /
                                      cost / ledger), never binds 0.0.0.0
  kb <status|ingest|query>            Project knowledge base compiled from docs
  voice [prompt|--list]               Record, transcribe and optionally send as an ask prompt
  resume [<session-id>] [prompt]      Resume a stored session or open the picker
  robot <replay|model|verify-receipt> Robot replay, model registry and receipt checks
  robotics <ros2-check|policy-check>  ROS 2 / MoveIt 2 export checks and policy contract checks
  science <verb> [...args]            Launcher for the Dirgha Science engine
  lab <command> [...args]             Launcher for the Dirgha Lab SDK
  agents <status|...>                 Custom agent definitions and background runs
  computer [--json]                   Opt-in computer-use bridge (needs native host)
  pr <open|review|ship|...>           Stacked pull requests and guided diff review
  work <create|list|update|...>       Native local-first work items for the issue -> PR loop
  db migrate sqlite→postgres          SQLite store to PostgreSQL: dry-run diff, verification, receipt
  swarm <validate|plan|run|status|verify>
                                      SwarmSpec v1 validate/plan, run, status and receipt-bundle verify
  merge check --pr <number> [options] Deterministic merge gate for agent-authored PRs
  loop <plan|tick|start|stop|...>     Autonomous Build -> Test -> Auto-Merge pipeline
  audit-codebase [options]            Read-only audit sub-agent per top-level directory
  automations <list|add|remove|pause|resume|run|emit|tick|serve>
                                      Durable cron/event workflows for commands
                                      and headless agents (foreground scheduler)
  orchestra <up|list|attach|kill>     Multi-agent task orchestration
  fleet <launch|list|merge|...> ...   Parallel agents in git worktrees

Govern: control, approvals, policy and connections
  rules <validate|list|resolve>       Scoped rules in .dirgha/rules
  tools [list] [--json]               Built-in tools and their descriptions
  spend <status|authorize|commit|release|verify|...>
                                      Shared spend ledger (dry-run default)
  wallet <balance|caps|approvals> ... Wallet balance, caps and approvals
  policy <keygen|init|sign|verify|approve|evidence>
                                      Sign, verify and approve Lokahi/Ahimsa
                                      policy manifests; run 'dirgha policy --help'
  approvals <list|show|request|approve|deny|cancel|verify>
                                      One approval center: inspect, decide and
                                      verify the queue (--json supported)
  guard <check|explain|verify-log>    Dirgha Guard deny-wins policy check,
                                      explain trace and decision-log verify
  call <METHOD> <path> [--fresh|--copy] [--json]
                                      Call the control-plane API; --fresh uses a
                                      throwaway database, --copy a SQLite snapshot
  review <patch-file> [--json]        Review a patch (git apply --check, areas,
                                      required gates) without modifying the tree
  comments <list|add|reply|set-status|send> <artifact> [id]
                                      Anchored comment threads on an artifact
                                      (.comments/<id>.md); send prints the
                                      send-to-bot draft
  attach <session-id> [--url <url>]   Follow a running session's events (SSE)

  shell [-c "<command>"] [--json]      Run an interactive shell or one command in
                                      a PTY (alias: pty)

  codemap [--json] [--out <file>] [--dry-run]
                                      Deterministic repository map (modules, edges, tests)
  release <plan|approve|execute>      Dry-run release plan, risk flags and
                                      approval-gated tag/push/publish/deploy
  triage ci <log> [--json] [--stage] Analyze CI failures; stage approval-gated fixups
  monitor <triage|propose|approve|apply>
                                      On-call log triage, PII redaction,
                                      root-cause grouping, approval-gated fixes
  deploy --target <aws|gcp|azure|cerebrium>
                                      Deployment planner: AWS EKS Terraform
                                      module + Helm release, Cerebrium spec;
                                      renders only, never applies
  redteam <catalog|self-audit|campaign|verify|archive>
                                      Offline RedTeam self-audit and campaign tooling
  stack <resolve|plan|...>            Stack manifest resolution, lockfile and release
  keys <list|set|get|clear> ...       BYOK key store (~/.dirgha/keys.json)
  identity <show|list|create|import|export|verify|rotate|revoke|attest>
                                      Dirgha ID: did:key identity, trust store,
                                      rotation/revocation, attestation hook
  team <list|show|members|roles> <id> Workspace teams, members and roles from
                                      the control plane (--url/--token/--workspace)
  skills <list|show|where|install>    Loadable skill packs + security scan
  login / logout / setup / auth <login|logout|whoami>
                                      Auth + first-run wizard
  connect [options]                   Outbound machine bridge to a Dirgha control plane
  savvy <status|enable|disable>      Opt-in Savvy computer-use MCP (default: OFF)
  plugin <install|list|enable|...>    Install and manage declarative plugins
  acp                                 Serve Dirgha over the Agent Client Protocol (ACP) on stdio
  lsp <status|diagnostics|definition|references|code-actions|enable|disable>
                                      Opt-in language-server diagnostics and navigation
  register [--manifest <path>]        Register this agent from dirgha-agent.yaml
  hooks <list|test|...>               Inspect and test lifecycle hooks (command and HTTP)
  linear-code <investigate|implement|test|list>
                                      Local per-repository coding environments
  linear-agent <serve|verify|auth|activity|session>
                                      Linear Agent receiver, OAuth, signals, sessions

Train & serve: models, servers and integrations
  gpu <list|providers|submit|certify|budget|jobs>
                                      Open GPU Cloud Market & provider onboarding
  kiln <recipe|licence|offer|data|eval|policy|run|serve|receipt>
                                      First-party fine-tuning adapter (TRL SFT)
  serve <probe|bench|keygen|verify>   Local vLLM serving benchmark with pinned
                                      config and signed serve.benchmark receipts
  server [--port <n>] [--host 127.0.0.1]
                                      Loopback HTTP/SSE session control plane,
                                      one shared service per user
  models <list|default|info> ...      Model catalogue + default (list: type to filter)
  cluster <init|join|status|run>      P2P distributed inference / VRAM pooling
  gateway [--port <n>] [--host <addr>] [--engine typescript|native]
                                      Loopback gateway for Anthropic/OpenAI-wire agents
                                      (alias: proxy)
  mcp serve                           Expose Dirgha tools as an MCP stdio server
  node <start|stop>                   Node daemon for clustered/local compute
  integrations <command>              Governed third-party integrations

Evidence:
  receipt verify --in <file> [--key <pem>] [--trust-store <json>]
                                      Offline-verify canonical receipts/ledgers
  receipts <list|verify|export> ...   Receipt refs, offline verify alias, export
  eval <run|gate|report|replay>      Evaluate suites, gate reports, replay trajectories
  ledger <tail|add|...>               Project goal / decision ledger
  teleop verify <bundle>              Verify a teleoperation capture bundle
  evidence <export|verify|path|...>   Canonical evidence bundles, dossiers and verification

Diagnostics:
  doctor [--json] [--verbose]         Check that Dirgha is ready to use
  status [--json]                     Account / model / providers / sessions
  stats [today|week|month|all]        Usage aggregates
  audit [list|tail|search <q>|export] Local audit log (+ offline export)
  digest [--json] [--fixture|--file]  Engineering Chief of Staff digest: PRs,
                                      runs, approvals, budgets, open questions
  cost [today|week|all|ledger] [--json]
                                      Token spend from the audit log; ledger
                                      exports per-run/per-session cost summary
  update [--check] [--yes]            Check for + install latest @dirgha/code
  upgrade [target] [--check] [--yes]  Upgrade to latest or a specific version
  uninstall [--keep-config] [--keep-data] [--dry-run]
                                      Remove @dirgha/code and local state
  telemetry <status|enable|...>      Anonymous usage opt-in (default: OFF)
  hardware [--json]                   Detect machine specs and recommend local models
  state [--session <id>]              Query unified session state (checkpoints, cron)
  ping                                Send a minimal chat completion and measure latency
  optimize <bench|...>                Performance and optimisation benches
  support bundle [--out <path>]       Collect a redacted diagnostic support bundle

Reference:
  modules [list|show <id>] [--json]   Dirgha module map, versions, licences
                                      and local presence (alias: --modules)
  demo [--keep] [--json]              Zero-key proof: signed Lokahi manifest,
                                      real policy verdicts, verified trace
  config <show|get|set> [...]         Read or write ~/.dirgha/config.json (JSONC,
                                      {env:NAME} and {file:path} substitution)
  completion <bash|zsh|fish>          Print a shell completion script (verbs + model ids)
  prompt <save|list|show|rm|run> ...  Save named prompts and run one by name (alias: prompts)

Options:
  -m, --model <id>                    Model id, alias, or unique partial id (default from config)
  -t, --temperature <n>               Sampling temperature
  -s, --system <text>                 System prompt
      --max-turns <n>                 Max agent turns
      --max-tokens <n>                Hard per-run token cap (input + output)
      --max-tool-calls <n>            Hard per-run tool-call cap
      --max-cost-usd <n>              Hard per-run estimated USD cap
      --max-sandbox-calls <n>         Hard per-run sandbox tool-call cap
      --max-sandbox-ms <n>            Hard per-run sandbox execution-ms cap
      --add-dir <dir>                 Add a directory to the workspace for file
                                      tools and permissions (repeatable)
      --otel                          Opt in to local offline OTel span export (default off)
      --profile <name>                Stack profile: developer|safe-dev|team|enterprise|robotics
      --lokahi / --no-lokahi          Enable/disable Lokahi runtime gate (subject to org lock)
      --lokahi-mode <mode>            Lokahi mode: off | advisory | enforce
      --arniko / --no-arniko          Enable/disable Arniko security scanner
      --no-gpu                        Disable GPU Cloud Market tools for this run
      --lsp / --no-lsp                Enable/disable opt-in language servers (default off)
      --sandbox <mode>                Tool sandbox: off | auto | strict (default off).
                                      Enabled modes confine shell/git to the cwd via the
                                      OS sandbox and fail closed where none is available.
                                      (--sandbox=auto also accepted)
      --sandbox-allow-network         Opt sandboxed commands into network access
                                      (auto mode only; denied by default)
      --sandbox-deny-network          Explicitly deny sandboxed network (wins over allow)
      --animations / --no-animations  Enable/disable decorative TUI motion
      --debug-timing                  Print startup/first-draw timing to stderr
      --log-level <level>             Global diagnostic threshold: DEBUG | INFO | WARN | ERROR
                                       (case-insensitive; default INFO)
      --print-logs                    Print diagnostic log lines to stderr, filtered by
                                       --log-level
      --print                         Non-interactive; text output
      --json                          NDJSON event output
      --theme <name>                  TUI theme: default, high-contrast-dark,
                                      high-contrast-light, colorblind-safe,
                                      monochrome, readable, dark, light, none,
                                      or a catalogue palette name
      --plain                         Screen-reader/plain mode: linear, no ANSI,
                                      no spinner, no alternate screen
      --clean                         Safe mode: ignore user config, keys,
                                      memory, hooks, skills; isolated home
      --offline                       Refuse all network calls (same as
                                      DIRGHA_OFFLINE=1)
  -h, --help                          This help (also: dirgha help [<verb>])
  -V, --version                       Print the package version (also: dirgha version)

Accessibility:
  NO_COLOR disables ANSI colour; TERM=dumb implies plain mode.
  --plain (or config screenReaderMode) emits linear ASCII output with
  [tool]/[error] labels, no animations and no alternate screen.
  Keyboard: type + Enter sends, /help lists commands, Esc cancels a turn
  in interactive mode, Ctrl+C twice exits.

Environment:
  DIRGHA_MODEL, DIRGHA_MAX_TURNS, DIRGHA_SHOW_THINKING
  DIRGHA_ANIMATIONS (1|0), DIRGHA_REDUCE_MOTION (1), DIRGHA_DEBUG_TIMING (1)
  DIRGHA_LOG_LEVEL (DEBUG|INFO|WARN|ERROR), DIRGHA_PRINT_LOGS (1)
  DIRGHA_PROFILE, DIRGHA_LOKAHI_MODE, DIRGHA_LOKAHI_MANIFEST, DIRGHA_ARNIKO,
  DIRGHA_GPU_MARKET, DIRGHA_ORG_POLICY, DIRGHA_SANDBOX_MODE,
  DIRGHA_SANDBOX_NETWORK (allow|deny), DIRGHA_OFFLINE, DIRGHA_CLEAN,
  DIRGHA_LSP, DIRGHA_OBSERVABILITY (1 = local spans),
  DIRGHA_OTEL_EXPORTER (file|console), DIRGHA_OTEL_SPANS_FILE
  DIRGHA_TOOL_DISTILL_DISABLE (1 = keep full tool output),
  DIRGHA_TOOL_DISTILL_MAX_CHARS (default 20000),
  DIRGHA_TOOL_DISTILL_HEAD_CHARS (default 6000),
  DIRGHA_TOOL_DISTILL_TAIL_CHARS (default 2000)
  NO_COLOR, TERM, DIRGHA_THEME, DIRGHA_PLAIN, DIRGHA_REDUCED_MOTION
  NVIDIA_API_KEY, OPENROUTER_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY,
  GEMINI_API_KEY / GOOGLE_API_KEY

Aliases:
  hardware: sysinfo, system           history: h            gpu: gpus
  register: reg                       scan: arniko          policy: lokahi
  science: sci                        lab: wetlab           cluster: cl, swarm-infer
  optimize: perf                      digest: chief-of-staff  codemap: repomap
  export-session: export              import-session: import  hunks: hunk
  desktop: ui, workbench              modules: module
```

## Global diagnostics

| Flag | Accepted values | Effect |
| --- | --- | --- |
| `--log-level <level>` | `DEBUG`, `INFO`, `WARN`, `ERROR` (case-insensitive; default `INFO`) | Sets the minimum severity for diagnostic log lines. |
| `--print-logs` | Boolean switch | Prints diagnostic log lines to stderr, filtered by `--log-level`. |

These are global options. Place them before the command so the top-level parser handles them.

## `doctor`

Set the diagnostic threshold to `DEBUG` before running the readiness check:

```bash
dirgha --log-level DEBUG doctor --json
```

Enable diagnostic output on stderr (the default threshold is `INFO`):

```bash
dirgha --print-logs doctor --json
```
