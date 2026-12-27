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

In a terminal, `doctor` prints a short readable summary:

```text
Dirgha doctor

  STATUS     READY
  DIAGNOSIS  TypeScript CLI is built and ready and the portable WASM gate passes; the optional native Rust kernel is not built, so native-only verbs refuse to run. Run: npm run build:native (requires Rust: https://rustup.rs)

  CHECKS
    PASS      coding_cli        dist/cli/main.js is built
    PASS      lokahi_wasm_gate  50/50 red-team PASS, C ABI verified
    OPTIONAL  rust_native_host  optional, not built; native-only verbs refuse to run
                                fix: Run: npm run build:native (requires Rust: https://rustup.rs)

  NEXT STEPS
    1. Run the offline proof with no build step: dirgha demo
    2. Add a provider key, then start a session: dirgha keys set OPENROUTER_API_KEY <key> && dirgha

  Machine-readable report: dirgha doctor --json
```

`status` is `HEALTHY` (CLI, gate and native kernel), `READY` (CLI and gate; the
native kernel is optional) or `DEGRADED`, and the `diagnosis` line says which
core check decided it. Read `checks` when anything is wrong: each entry has an
`id`, a `status` (`PASS`, `FAIL`, or `OPTIONAL` for the native kernel), a
`detail`, and a `remediation` naming the exact command that fixes it — shown as
`fix:` and omitted when there is nothing to fix. `next_steps` carries the same
advice as a short list. `DEGRADED` exits `1`; `READY` and `HEALTHY` exit `0`.

Scripts, CI and agents get the JSON report instead: `dirgha doctor --json` wraps
it in `{ok,data}`, and any piped stdout (no TTY) prints the same report as plain
JSON with no flags. The human summary is only for a person at a terminal.

`dirgha doctor --v1` (the extended diagnostic suite) and `dirgha doctor --strict`
in a stack directory run the TypeScript doctor, which prints the same four
sections — `STATUS`, `DIAGNOSIS`, `CHECKS` with `fix:` lines, `NEXT STEPS` —
with one line per environment check (`node`, `git`, provider auth, stores,
stack checks). There each check has a `name` (`id` in the launcher report), a
status of `PASS`, `WARN` or `FAIL`, and a `detail`; `--json` there keeps its
envelope unchanged (`checks[]` of `{name,status,detail}`) and gains no fields.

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

In the interactive session, type `/help` for slash commands.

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
