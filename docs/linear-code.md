# Per-repository coding environments

<!-- evidence: src/cli/subcommands/__tests__/linear-code.test.ts src/integrations/__tests__/linear-code.test.ts -->

`dirgha linear-code` investigates, implements, and tests a Linear issue in a
repository-specific checkout. It **runs locally**; it is not a Linear-hosted
environment controller and does not provision cloud infrastructure. Issue
assignment is based on the key prefix supplied on the command line, not a
Linear API lookup. Use the existing [`linear-agent`](linear-agent.md) receiver
for webhooks; enabling `linear-code` does not change the receiver's command
execution or workspace.

## Configure repositories

Create `~/.dirgha/linear-code.json`, outside the repositories being edited. The
configuration is for the local operator, not an untrusted issue field.

```json
{
  "version": 1,
  "environments": [
    {
      "id": "service-api",
      "repository": "/absolute/path/to/service-api",
      "issues": ["ENG"],
      "ref": "main",
      "prepareEnv": ["NPM_TOKEN"],
      "prepare": [["npm", "ci", "--ignore-scripts"]],
      "env": { "CI": "true" },
      "guidance": "Do not change public interfaces without a migration.",
      "commands": {
        "test": ["npm", "test", "--", "--run"]
      }
    },
    {
      "id": "worker",
      "repository": "/absolute/path/to/worker",
      "issues": ["OPS"],
      "commands": {
        "investigate": ["./scripts/investigate", "{{issue}}", "{{prompt}}"],
        "implement": ["./scripts/implement", "--issue", "{{issue}}", "{{prompt}}"],
        "test": ["./scripts/test"]
      }
    }
  ]
}
```

- `repository` must be an existing local Git repository root. Relative paths
  resolve from the configuration file. One repository cannot have two profiles;
  symlink aliases are checked too.
- Active profiles assign one or more exact, case-insensitive `issues` prefixes:
  `ENG` selects `ENG-123`, not `ENGADGET-123`. An explicit
  `--issue ENG-123` still does not run until exactly one profile matches. A
  single active profile can also be used without an issue. More than one
  requires an issue or `--environment`. When both are supplied, they must
  agree: `ENG-123` cannot be redirected to an `OPS` environment. An allocated
  session is bound to its normalized issue identifier (and issue id when a
  receiver supplies one). Resuming with a different issue fails, including
  another issue with the same prefix. Omitting `--issue` on an explicitly named
  session restores the bound identifier and title for prompts, placeholders,
  and `LINEAR_CODE_ISSUE`; it does not create a new issue selection.
- `ref` is a Git ref resolved at first allocation (default `HEAD`). A full
  commit is resolved before creating a **detached worktree**. It neither
  advances nor reuses an existing branch and never removes uncommitted changes
  from the source checkout.
- `env` contains ordinary, non-secret variables passed to each external
  command. Literal secret-looking names (`*_TOKEN`, `*_PASSWORD`, etc.) are
  rejected. `prepareEnv` names variables read from the invoker's process
  environment and added only to preparation subprocesses; other external
  commands use the shared sensitive-variable filter. Inherited Git controls
  and interpreter/loader startup controls (including `GIT_CONFIG_*`,
  `NODE_OPTIONS`, `PYTHONPATH`, `PYTHONSTARTUP`, and dynamic-loader overrides)
  are removed from external commands. A local operator can deliberately
  restore a non-secret setting by naming it in the profile's `env`, or pass a
  preparation-only value through `prepareEnv`. Do not include secrets in the
  profile file or commands.
- `prepare` and `commands.*` are arrays of executable and separate arguments,
  **not shell commands**. Shell pipelines, expansions, and redirections are not
  enabled. Placeholders `{{prompt}}`, `{{issue}}`, `{{title}}`, and
  `{{guidance}}` each expand within one argument. The prompt is appended as a
  separate final argument if no `{{prompt}}` placeholder is used. Test commands
  never receive an implicit prompt argument; use an explicit placeholder only
  when needed. On Windows, `npm` / `npm.cmd` is launched through Node's
  `node_modules/npm/bin/npm-cli.js` beside `process.execPath`, without a
  command interpreter. Other `.cmd` / `.bat` commands are rejected: configure
  their direct executable or JavaScript entrypoint instead.
- Commands execute with the session checkout as cwd, bounded output capture,
  and a timeout. On POSIX, timeouts also kill the command's spawned process
  group. On Windows, `taskkill /T /F` targets the process tree. Failure settles
  within a bounded grace period even if inherited output pipes remain open;
  deliberately detached daemons still require explicit supervision. Test
  stdout/stderr can communicate exactly which tests ran; Dirgha does not infer
  a passing test from an agent saying so.
- `archived: true` hides a profile from normal selection and listing. Profiles
  need `issues` unless archived.
- The internal agent runs with the existing provider, lifecycle hooks, headless
  permission engine, guard decision log, session persistence, and a workspace
  rooted at the checkout. Preparation/setup is **not** a command or OS security
  sandbox. Review repository hooks and configuration before enabling them.
  Internal agents use the normal process/provider configuration; the external
  subprocess environment filter is not an OS credential boundary.

## Run an issue

```sh
# Inspect profiles without provider credentials, updates, extensions,
# telemetry, Git operations, or command execution. Options may precede `list`.
dirgha linear-code list --config ~/.dirgha/linear-code.json

# An explicit --config overrides LINEAR_CODE_CONFIG, including before the verb.
# Supply it only once. list accepts just --config, --json, and help controls.
dirgha linear-code --json --config ~/.dirgha/linear-code.json list
dirgha --config ~/.dirgha/linear-code.json --json linear-code list
dirgha --config=$HOME/.dirgha/linear-code.json --json linear-code list

# Read-only investigation. Same-session resume does not run preparation again.
dirgha linear-code investigate --issue ENG-123 --session-id eng-123 \
  --config ~/.dirgha/linear-code.json "Trace the failing checkout path"

# Internal agent implementation in act mode, followed by the actual test command.
dirgha linear-code implement --issue ENG-123 --session-id eng-123 \
  --config ~/.dirgha/linear-code.json "Implement the fix and add focused tests"

# Explicit rerun of the configured test command in the same checkout.
dirgha linear-code test --issue ENG-123 --session-id eng-123 \
  --config ~/.dirgha/linear-code.json --json
```

Without `commands.investigate` or `commands.implement`, Dirgha's own agent is
used. Explicit `--model` and `-m` values use the normal alias, exact-id, and
ambiguous-id resolver; ambiguous selections fail before allocation.
`--max-turns` bounds the internal agent. Configured MCP servers are loaded only
with `--mcp`. A configured `commands.test` is required for `test`
and runs automatically after `implement`; `investigate` never runs it.
Implementation can succeed with `testExecuted: false` if no test is configured:
that is not a claimed test pass. Every internal-agent invocation is a fresh
headless run, not a replay of earlier messages; only the retained checkout and
its issue/session identifier are shared across invocations. An internal agent
may itself start background tasks: this entrypoint does not supervise those
tasks or guarantee that they have drained. Do not treat completion as a
quiescence guarantee for background work; stop or supervise it in the agent's
own configuration before relying on a separately run test.

All Git operations use the configured local repository or allocated worktree,
not inherited Git repository selectors or inherited `GIT_*` configuration.
Explicit non-secret profile environment settings still apply to configured
external commands.

`--json` includes the environment, source repository, allocated worktree, base
commit, phase results, and `testExecuted` in addition to the session id. Without
it the human-readable summary prints those coordinates explicitly. Errors from
setup, an agent, or the test command produce a nonzero exit instead of a success
result. Shared timeouts default to 30 minutes; override with `--timeout-ms`, an
integer from 1 through 86,400,000 (24 hours). Values outside that range are
rejected before model resolution, allocation, or command execution.

The worktree and small metadata file are kept under
`~/.dirgha/linear-code/worktrees/<session-id>` (or `--worktree-root`). Metadata
contains the allocation and bounded command output tails, never its child
environment. A follow-up reuses the same commit/checkout, no matter where the
source repository's current branch now points. A symlinked worktree root is
canonicalized before allocation so its sessions resume at the same address. The
root must resolve outside
the selected repository. `--reprepare` explicitly reruns preparation for a
known `--session-id`; the session must already exist, and its existing worktree
is retained. A session lock rejects concurrent runs. A crashed process may leave a `.lock` file; inspect that file
and the retained session before manually clearing a confirmed stale lock.

Command stdout/stderr is diagnostic output, not a secret-storage boundary: a
setup command can print its own secrets. Do not print sensitive values from
preparation scripts if their output must not be retained. Metadata does not
serialize child environment variables.

A detached worktree is not a branch, commit, backup, pull request, or a secure
container. Review and commit changes with Git yourself after the run. Remove a
worktree only when you deliberately no longer need it; `linear-code` does not
discard source edits after completion or failure.

Exit codes are `0` for success, `2` for usage/selection errors, and `3` for
setup, agent, or test failure. Live model access is only needed for the
internal agent path; the focused test suite uses actual local repositories and
child processes plus mocked headless model execution, no network access.
