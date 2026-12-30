# Getting started

This guide takes you from a fresh clone to a working agent in about ten minutes.

## 1. Install

You need Node.js 22 or later. Rust stable is only needed for the kernel (the safety gate's MCP server, the cockpit and the robotics tools).

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha
npm ci
npm run build
npm run build:native      # optional: the Rust kernel
node bin/dirgha.mjs doctor
```

In a terminal, `doctor` prints one plain verdict, then what matters — model
provider, policy gate, tools and workspace — with the exact one-line fix for
anything missing or broken:

```text
Ready — Dirgha is set up and you can start working.

  Model provider  OpenRouter connected
  Policy gate     On
  Tools           Available
  Workspace       Ready

Next: dirgha
```

The first line is one of `Ready`, `Ready, with N thing(s) to fix` or `Not ready`,
followed by one sentence saying what it means. Each of the four lines says what
is set up, or what is missing and the command that fixes it (for example
`No model provider connected — run: dirgha keys set OPENROUTER_API_KEY <key>`).
`Workspace` is `Ready` when `~/.dirgha` is writable, there is at least 100 MB
free and the current folder is inside a git repository; otherwise the line
names the fix (for example `git init`). `Ready` and `Ready, with N things to
fix` exit `0`; `Not ready` exits `1`.

`dirgha doctor --verbose` adds a `Details` section with the internal fields:
package and platform, Node version, the policy gate's red-team result and size,
the optional native Rust host, subcommand and tool counts, and the raw check
list.

Scripts, CI and agents get the JSON report instead: `dirgha doctor --json` wraps
it in `{ok,data}`, and any piped stdout (no TTY) prints the same report as plain
JSON with no flags. The human summary is only for a person at a terminal.

`dirgha doctor --v1` (the extended diagnostic suite) and `dirgha doctor --strict`
in a stack directory run the TypeScript doctor, which prints the same verdict
and four groups; `--verbose` (implied by `--v1`) lists every environment check
(`node`, `git`, provider auth, stores, stack checks) with its status and detail.
There each check has a `name` (`id` in the launcher report), a status of `PASS`,
`WARN` or `FAIL`, and a `detail`; `--json` there keeps its envelope unchanged
(`checks[]` of `{name,status,detail}`) and gains no fields.

To call it as `dirgha` from anywhere, run `npm link` in the repo. (This replaces a global `@dirgha/code` 1.x install.)

## 2. Pick a model

**Hosted model.** Store a key once:

```bash
dirgha keys set OPENROUTER_API_KEY sk-or-...
dirgha models list
```

On a terminal, `dirgha models list` opens a type-to-filter picker: type part
of a model id, provider or label to filter live (exact > prefix > substring >
subsequence), move with the arrow keys or `j`/`k`, press Enter to pick, Tab to
complete, Esc to clear or cancel, Ctrl-U to clear. Each row shows the provider,
the in/out price per million tokens and a `free` tag; the default and recently
used models are marked and sorted first. `dirgha models list <query>` prints
the ranked matches, `dirgha models list --no-pick` prints the static table, and
piping or `--json` keeps the machine-readable output unchanged. `-m/--model`
and `dirgha models default|info` accept an alias or a partial id when it
matches exactly one model, and list the candidates when it is ambiguous.

Keys go to `~/.dirgha/keys.json`. You can also use environment variables such as `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or `GEMINI_API_KEY`.

Not sure which model to pick? `dirgha models route --task code --budget balanced` ranks the catalogue for the task and explains the choice; see [models-route.md](models-route.md).

**Local model, no internet.** Install [Ollama](https://ollama.com), then:

```bash
ollama pull qwen2.5-coder:7b
dirgha -m ollama/qwen2.5-coder:7b
```

A quantized 7B model runs on an ordinary laptop without a GPU. See [local-models.md](local-models.md) for llama.cpp.

## 3. First tasks

```bash
cd your-project
dirgha init                                   # writes DIRGHA.md: notes the agent reads every time
dirgha "find where we parse config files and explain it"
dirgha                                        # interactive session
```

In the interactive session, type `/help` for slash commands. From a shell, `dirgha help` prints the command list, `dirgha help <verb>` prints one command's usage, and `dirgha version` prints the installed version.

## 4. Check what it did

```bash
dirgha audit tail          # recent tool calls and decisions
dirgha stats today         # usage
dirgha export-session <id> session.json
```

## 5. Go further

- Go from zero to a governed task as a human or an agent: [AGENT-INTEGRATION.md](AGENT-INTEGRATION.md)
- Run several agents in parallel: [tutorials/fleet.md](tutorials/fleet.md)
- Delegate to sub-agents: [tutorials/subagents.md](tutorials/subagents.md)
- Understand the safety gate: [safety.md](safety.md)
- Use the kernel's tools from another agent: [mcp-tools.md](mcp-tools.md)
- Try robot simulation: [robotics.md](robotics.md)
- On Windows: [windows-installation.md](windows-installation.md)

## 6. Computer use in one step

Dirgha Computer Use (Savvy) is off by default. One command installs the engine,
records the model profile, enables it and runs the smoke test:

```bash
dirgha computer setup --dry-run          # show the plan, change nothing
dirgha computer setup                    # install dirgha-savvy, enable, smoke test
dirgha computer setup --model qwen3-vl-4b --base-url http://127.0.0.1:8000/v1
dirgha computer setup --base-url https://your-endpoint/v1 --api-key-env SAVVY_API_KEY
dirgha computer status --json            # engine health and capabilities
dirgha computer start "open the settings app" --target desktop
```

`setup` needs Python 3.11+. When the system Python refuses user installs it
creates a private virtualenv at `~/.dirgha/savvy-venv`; when the `savvy` script
lands outside PATH it records `savvy.bin` in `~/.dirgha/config.json`. The model
step resolves the profile and probes `<base-url>/models`; an unreachable model
server is a warning (the engine stays dry-run) with the exact `llama-server` or
`vllm` command to start one. In the desktop app, the Computer Use panel shows
the same setup (model profile, optional model server URL, **Set up computer
use**) whenever the engine is unavailable. Details:
[docs/savvy/SURFACES.md](savvy/SURFACES.md).
