# Custom agents and commands

<!-- evidence: src/cli/subcommands/__tests__/agents.test.ts -->

Define reusable agents and slash commands as files in your project or home
directory. Both are plain Markdown (commands also accept TOML) and need no
code or restart beyond starting a session.

| What | Project path | User path |
|---|---|---|
| Agent definitions | `.dirgha/agents/<name>.md` | `~/.dirgha/agents/<name>.md` |
| Command definitions | `.dirgha/commands/<name>.md` (or `.toml`) | `~/.dirgha/commands/` |

Project files win over user files with the same name. Files are discovered
recursively and names are matched case-insensitively.

## Agent files

```markdown
---
name: reviewer
description: Read-only code review
model: deepseek/deepseek-v4.1-flash-1214
tools:
  allow: [fs_read, search_grep, git]
  deny: [shell]
---
You review code. Report findings with file:line references and do not edit.
```

| Field | Required | Meaning |
|---|---|---|
| `name` | no | Defaults to the file basename. Letters, digits, `.`, `_`, `-`; max 64. |
| `description` | yes | One line shown by `/agents list`. |
| `model` | no | Model id for this agent; defaults to the session model. |
| `tools` | no | Flat list (`tools: [a, b]`) or `allow`/`deny` mapping. |
| body | yes | The role prompt. A `prompt:` frontmatter field is the fallback. |

Tool access is **deny-by-default**: if `tools` is omitted the agent receives
no tools at all. `allow: ["*"]` grants every known tool, and `deny` always
wins over `allow`. Tool names the runtime does not know are rejected when the
file loads, so a typo fails loudly instead of silently granting nothing.

## Command files

```markdown
---
name: fix
description: Fix a reported issue
arguments: [file, note]
---
Fix $note in $file.

Full request: $ARGUMENTS
```

`arguments` is optional and declares names for positional arguments. The
body is the prompt template:

- `$ARGUMENTS` or `{{arguments}}` — every argument, space-joined
- `$1` … `$9` — positional arguments
- `$name` or `{{name}}` — the declared argument at that position

When a template contains no placeholder at all, the invocation arguments are
appended, so `/fix src/a.ts typo` still carries `src/a.ts typo`.

A TOML command is a flat record (no tables):

```toml
name = "review"
description = "Review a file"
arguments = ["file"]
prompt = """Review $file and list findings."""
```

## Using them

| Command | Effect |
|---|---|
| `/agents` or `/agents list` | List definitions plus the background dashboard |
| `/agents spawn <name>[,<name>] <task>` | Queue one or more background runs |
| `/agents status` | Show running/queued/finished runs |
| `/agents attach <id>` | Show a run's state, tokens, session and output tail |
| `/agents stop <id>` | Abort a queued or running run |
| `/agent <name> <task>` | Run a definition in the foreground |
| `/commands` | List user-defined slash commands |

Every custom command is registered as an ordinary slash command (it appears
in `/help` after the built-ins) and cannot shadow a built-in name.

## Background runs

`/agents spawn` starts each run in its own sub-agent session. Runs are
isolated per agent:

- Agents whose allowed tools can write (`fs_write`, `fs_edit`, `shell`,
  `git`, `transactional_write`) run inside a detached git worktree under
  `~/.dirgha/agents/worktrees/<repo>/<run-id>`, removed when the run ends.
  A write-capable agent is refused when no worktree can be created rather
  than sharing your working tree.
- Read-only agents run in the current directory.
- Each run gets exactly the tools from its definition; the scoped registry is
  what the model sees, so a disallowed tool cannot be called even by name.
- At most two runs execute at once per session; the rest queue.

Run state is mirrored to `~/.dirgha/agents/runs.json`, which backs the
cross-process dashboard:

```bash
dirgha agents view            # unified board: runs + custom agents + commands
dirgha agents view --active   # only queued/running/stop-requested runs
dirgha agents view --json     # same snapshot, machine-readable
dirgha agents status          # table of runs, tokens, last output line
dirgha agents status --json   # same snapshot, machine-readable
dirgha agents stop <id>       # request a stop for a run in another process
dirgha agents list            # custom agent definitions
dirgha agents commands        # custom command definitions
dirgha agents validate        # validate every definition file
```

`dirgha agents view` is the one-screen board: a summary line (running,
queued, done, failed, canceled, custom agents, commands), the background-run
table with each run's task, the custom agent definitions with their effective
tools, the custom commands with their arguments, and any definition errors.
It is read-only — it never starts or stops a run. `--json` returns
`{ counts, runs, agents, commands, errors }`. Counts always cover every
persisted run; `--active` only filters the runs list. Effective tools are
resolved against the built-in tool registry when no explicit list is passed.
`view` exits 1 when any definition error is reported (the board is still
printed), matching `list`, `commands` and `validate`.

<!-- evidence: src/agents/__tests__/board.test.ts -->
<!-- evidence: src/cli/subcommands/__tests__/agents-view.test.ts -->

A stop requested from another process is applied by the owning session the
next time it lists or persists its runs; a stop inside the session aborts the
in-flight agent loop immediately. Records are pruned after a day and capped at
50 entries.
