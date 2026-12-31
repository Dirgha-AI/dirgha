# Long-running shell commands

<!-- evidence: src/agents/__tests__/commands.test.ts -->

The `shell` tool has a `timeoutMs` parameter (default 600s, ten minutes).
An explicit `timeoutMs` is honoured as given — it is not clamped down to the
default. Commands that exceed the timeout are killed (SIGTERM → SIGKILL) and
the result names the timeout (`(timeout after Nms)`). The agent loop's own
tool timeout defaults to 600s and adds a 10s grace over an explicit tool
`timeoutMs`. A tool that declares no timeout of its own is cut off by the
executor after a 120s default and returns a timeout error naming the tool
and the deadline (`Tool "<name>" timed out after 120000ms.`, or
`Tool "<name>" did not settle after its 120000ms timeout.` when the tool
ignores the abort).
There is no built-in background-job queue or resume mechanism.

## Exit codes

Non-zero exits are errors except for the POSIX search/diff/test utilities
whose exit 1 means "no match" or "differences found": `grep`, `rg`, `find`,
`diff`, `test` and `[`. For those, exit 1 is a normal result and exit 2 or
higher is an error, evaluated on the final pipeline segment. Package and test
runner exits always fail on non-zero, so a failing `npm test` or `vitest`
run stays loud.

## Pattern: background + poll

For work expected to run longer than `timeoutMs`:

1. Launch in the background with `nohup` and redirect output to a known temp file keyed by session ID.

```bash
nohup npm test > /tmp/dirgha-{sessionId}.out 2>&1 &
```

2. On the next turn, sleep a reasonable interval then read the output.

```bash
sleep 30 && cat /tmp/dirgha-{sessionId}.out
```

3. If the output is incomplete, loop: sleep and read again.
4. If the process is no longer running (`jobs -l` or `ps -p $PID`), read the final output.

## When to use sub-agents instead

For work that can be parallelised (e.g. "lint, test, typecheck all at once"),
delegate each slice to a sub-agent via the `task` tool with `maxTurns=1`.
Each sub-agent gets its own shell with its own timeout budget.

## Important

- All commands share the same filesystem — use unique temp-file paths per command.
- The temp directory `/tmp` is not cleaned up automatically — the agent should clean up after itself.
- Background processes run as the current user (`shell` uses `/bin/sh -c`).
- A disconnected session kills all processes that share the parent process tree.
  If you must survive disconnect, use `setsid`:

```bash
setsid sh -c 'nohup npm test > /tmp/dirgha-{sessionId}.out 2>&1 &'
```
