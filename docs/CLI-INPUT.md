# CLI input layer

What the interactive TUI does with your keystrokes: the configurable keymap,
paste collapse for long pastes, and the prompt queue that holds a message
while a turn is still running.

Everything here is optional. With no config file, the CLI behaves exactly as
it did before this document existed.

## Shell escape (`!` mode)

A prompt line that starts with `!` runs that command in a PTY instead of
sending it to the model — `!git status` prints the output in the transcript.
The command goes through the same PTY plan as `dirgha shell`
(`src/cli/pty.ts`), is recorded in the shell history like a `dirgha shell -c`
run, and prints `(exit N)` when it fails.

## Terminal pane (`/terminal`)

`/terminal` (alias `/term`) opens a small terminal pane inside the TUI: type a
command and press Enter, and the output appears below the prompt line; Esc
closes the pane. It runs through the same `runBangCommand` path as `!` mode, so
commands land in the shell history too. The pane is rendered by
`src/tui/ink/components/TerminalPane.tsx`.

## Configurable keymap

Shortcuts live under the top-level `keymap` field in `~/.dirgha/config.json`
(or `.dirgha/config.json` in a project):

```json
{
  "keymap": {
    "leader": "ctrl+x",
    "bindings": [
      { "command": "prompt.yolo", "key": "ctrl+j" },
      { "command": "overlay.help", "key": "leader h" },
      { "command": "prompt.steer", "disabled": true }
    ]
  }
}
```

- `leader` is the key that starts a two-step chord. `"leader h"` and
  `"leader+h"` mean the same thing: press the leader, then `h`.
- `bindings[].command` must be one of the commands in the table below.
- `bindings[].key` is a modifier-prefixed key (`ctrl+e`, `alt+up`, `shift+tab`,
  a single character such as `?`) or a leader chord.
- `bindings[].mode` narrows a replacement to one mode. Leave it out to
  replace the command everywhere.
- `bindings[].disabled: true` removes the command's bindings instead of
  rebinding them. Repeating the press does nothing afterwards.

A `key` replacement takes the command's old key away, so a command never
answers two keys at once. If the new key was already used by a *different*
command in the same mode, the CLI prints a warning on startup and the last
entry wins.

A binding that does not parse — an unknown modifier (`hyper+q`), an unknown
key name, an unknown command, an unknown mode, or a leader chord with no
`leader` configured — is rejected with a `[dirgha] warn: keymap: …` line on
stderr. The affected command keeps its built-in key; a bad entry never stops
the TUI from starting.

### Modes

| Mode | When it applies |
| --- | --- |
| `global` | Always |
| `insert` | No turn is streaming and the input (or its completion list) has focus |
| `busy` | A turn is streaming |

While a turn streams, `busy` bindings take precedence over `insert` ones for
the same key and `global` bindings still apply. That is why Up edits the
prompt queue during a turn and walks your prompt history when idle.

### Commands and default keys

| Command | Default | Mode | Effect |
| --- | --- | --- | --- |
| `prompt.yolo` | `ctrl+y` | global | Toggle YOLO (auto-approve) mode |
| `prompt.steer` | `ctrl+t` | global | Queue the next draft as a mid-turn steer |
| `prompt.upgrade` | `ctrl+u` | insert | Run the self-upgrade |
| `overlay.models` | `ctrl+m` | insert | Open the model picker |
| `overlay.help` | `ctrl+h` | insert | Open the help overlay |
| `paste.toggle` | `ctrl+e` | insert | Expand or collapse a pasted block |
| `queue.editLast` | `up` | busy | Pull the last queued message back into the input |
| `queue.reorderUp` | `alt+up` | busy | Move the last queued message one slot earlier |
| `queue.reorderDown` | `alt+down` | busy | Move the last queued message one slot later |
| `history.prev` | `up` | insert | Recall the previous submitted prompt |
| `history.next` | `down` | insert | Walk forward through prompt history |

These keys are fixed and cannot be rebound: `Ctrl+C` (clears the buffer, then
a second press within 1.5 s exits), `Enter`, `Esc` and the vim motions while
`vimMode` is on, and `?` on an empty buffer (opens help).

## Paste collapse

When one keystroke tick grows the buffer by more than a threshold, the CLI
treats the jump as a paste and hides the block behind `[Pasted N lines]`.
`Enter` still submits the full text and `Backspace` deletes the whole block;
`Ctrl+E` (or whatever `paste.toggle` is bound to) shows it expanded.

The thresholds are configurable:

```json
{ "input": { "pasteCollapse": { "charThreshold": 50, "lineThreshold": 2 } } }
```

A tick that adds at least `charThreshold` characters **or** at least
`lineThreshold` lines counts as a paste. Defaults are 50 characters and 2
lines. Values are clamped to 1..100000 characters and 1..1000 lines, so a
hand-edited `0` cannot collapse every keystroke and an enormous value cannot
silently turn the feature off.

## Prompt queue

Submissions made while a turn is running are queued rather than dropped or
interleaved. The queue drains first-in-first-out when the turn ends; items
marked as *steer* are delivered at the next step boundary of the running
turn instead.

- Up on an empty input while busy pulls the last message back for editing.
- Alt+Up / Alt+Down move the last message within the queue.
- `/queue` lists pending messages; `/queue rm <n>` cancels one without
  disturbing the order of the others; `/queue clear` cancels them all;
  `/queue up|down <n>` reorders; `/queue steer|queue <n>` changes how an
  item is delivered; `/queue edit <n>` pulls it back into the input.

Queue ordering, cancellation and steer delivery are pure functions in
`src/tui/prompt-queue.ts` and are covered by `src/tui/__tests__/prompt-queue.test.ts`.
