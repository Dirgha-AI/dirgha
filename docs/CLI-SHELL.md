# CLI PTY shell mode

<!-- evidence: src/cli/__tests__/pty.test.ts src/cli/__tests__/shell-history.test.ts -->

`dirgha shell` gives the CLI a real pseudo-terminal: programs that check
`isatty` (colour output, progress bars, pagers, full-screen editors) and
interactive job control behave the way they do in a normal terminal.

## Usage

```
dirgha shell                      # interactive shell in a PTY
dirgha shell -c "<command>"       # run one command in a PTY, print its output
dirgha shell -c "<command>" --json
dirgha shell --json               # interactive; prints the plan as JSON on start
dirgha shell history [--limit n]  # recent -c commands, newest first
```

Alias: `pty`. Exit code is the child's exit code.

## Command history

Every `dirgha shell -c` run appends one record to
`~/.dirgha/shell-history.jsonl` (mode 0600, `DIRGHA_SHELL_HISTORY_FILE`
overrides the path): timestamp, cwd, command, exit code, duration and whether
the run had a PTY. `dirgha shell history [--limit <n>] [--json]` reads them
back newest first and skips malformed lines. `DIRGHA_SHELL_HISTORY=off`
turns recording off; a failed history write never fails the command.

## How the PTY is allocated

Node has no portable PTY API, so the verb delegates to the platform utility
that already owns one (`planPty` in `src/cli/pty.ts`):

| Platform | Spawn plan | `pty` |
| --- | --- | --- |
| Linux | `script -qefc "<command>" /dev/null` | `true` |
| macOS | `script -q /dev/null /bin/sh -c "<command>"` | `true` |
| Windows | `cmd.exe /d /s /c "<command>"` | `false` (`no_pty_on_windows`) |
| POSIX, no `script` on `PATH` | `/bin/sh -c "<command>"` | `false` (`script_not_found`) |

When `pty` is `false` the command still runs; `dirgha shell` prints a one-line
note to stderr, and `--json` carries the `reason` in the envelope.

## Scope of this slice

- `dirgha shell` (interactive) and `dirgha shell -c` (one command) with the
  same PTY plan.
- Honest fallback metadata for hosts that cannot allocate a PTY.
- `-c` command history and `dirgha shell history`.
- No persistent session store, no multiplexing, no scrollback capture, no
  Windows ConPTY, and the agent's `shell` tool still runs without a PTY.

## Tests

`src/cli/__tests__/pty.test.ts` covers the four plan shapes, a real `isatty`
probe through `runPty` (`-t 1` prints `TTY`), exit-code propagation, the
`--json` envelope and argument rejection. `src/cli/__tests__/shell-history.test.ts`
covers recording, newest-first listing, the `--limit`/`--json` flags, the
`DIRGHA_SHELL_HISTORY=off` switch and malformed-line tolerance.
