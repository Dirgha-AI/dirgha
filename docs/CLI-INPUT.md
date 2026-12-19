# CLI Input Layer: Keymap, Paste, Prompt Queue & External Editor

This document describes the configurable input layer for the Ink TUI
(`src/tui/ink/input/`). Everything is opt-in or backward compatible: the
default keymap keeps existing shortcuts, mouse reporting is off, and large
pastes collapse only above the configured byte threshold.

## Keymap

Configured under the top-level `keymap` field in `~/.dirgha/config.json`:

```json
{
  "keymap": {
    "leader": "ctrl+x",
    "bindings": [
      { "command": "prompt.editor", "key": "ctrl+o", "mode": "insert" },
      { "command": "prompt.paste.toggle", "key": "leader e", "mode": "insert" },
      { "command": "prompt.queue.recall", "key": "alt+up", "mode": "busy" },
      { "command": "app.quit", "key": "ctrl+q", "mode": "global" }
    ]
  }
}
```

### Binding model

| Field | Values | Default | Meaning |
| --- | --- | --- | --- |
| `command` | string | required | Stable command id (e.g. `prompt.editor`). |
| `key` | key or chord | required | `"ctrl+e"`, `"alt+enter"`, `"leader n"`, `"leader+u"`, or an array like `["leader", "q"]`. |
| `mode` | `global`, `insert`, `normal`, `busy`, `overlay` | `global` | Mode-specific bindings win over `global` for the same chord. |
| `preventDefault` | boolean | `true` | Consume the key before widget defaults. |
| `fallthrough` | boolean | `false` | Let the event continue to lower layers after the command fires. |
| `event` | `press`, `release` | `press` | Match key press or release events. |
| `disabled` | boolean | `false` | Remove this command's bindings, including defaults. |

A user entry for a command replaces that command's default bindings; multiple
entries for the same command are kept (useful for aliases). Invalid entries
are ignored at runtime rather than crashing the TUI. `validateKeymap()` and
`detectKeymapConflicts()` report duplicate chords and global/mode overlaps.

### Default bindings

Leader: `ctrl+x`.

| Command | Key | Mode |
| --- | --- | --- |
| `prompt.editor` | `ctrl+g` | `insert` |
| `prompt.paste.toggle` | `ctrl+e` | `insert` |
| `prompt.clear` | `ctrl+c` | `insert` |
| `prompt.submit` | `enter` | `insert` |
| `prompt.newline` | `shift+enter` | `insert` |
| `prompt.history.prev` / `.next` | `up` / `down` | `insert` |
| `prompt.queue.followup` | `enter` | `busy` |
| `prompt.queue.steer` | `alt+enter` | `busy` |
| `prompt.queue.recall` | `alt+up`, `leader u` | `busy` |
| `prompt.queue.remove` | `alt+backspace` | `busy` |
| `overlay.models` | `ctrl+m` | `global` |
| `overlay.help` | `ctrl+h` | `global` |
| `app.quit` | `leader q` | `global` |

Chords use a 1000 ms timeout; a pending leader prefix is consumed while
waiting, and an expired/failed chord falls back to matching the current key
on its own.

### Config round-trip

`saveUserConfig(partial)` / `updateUserConfig(fn)` in `src/cli/config.ts`
merge into `~/.dirgha/config.json` (0600) without dropping unknown fields.
`loadConfig()` resolves defaults, and `exportKeymapConfig(resolveKeymap(cfg))`
produces a canonical config that round-trips through save/load.

## Mouse & scroll tuning

Mouse reporting is **off by default**. Enable it explicitly:

```json
{
  "input": {
    "mouse": {
      "enabled": true,
      "scrollSpeed": 3,
      "scrollAcceleration": 1.5
    },
    "pasteThresholdBytes": 8192,
    "bracketedPaste": true,
    "externalEditor": "code --wait"
  }
}
```

- `mouse.enabled` (default `false`): emits mouse press/release + SGR
  reporting sequences on TUI start and the matching disable sequence on exit.
- `scrollSpeed` (1..50, default `3`): lines per wheel tick.
- `scrollAcceleration` (1..10, default `1` = off): multiplier per consecutive
  tick; the exponent caps at 5.
- `pasteThresholdBytes` (default `8192` = 8 KB): pastes strictly larger than
  this collapse to a placeholder.
- `bracketedPaste` (default `true`): advertise bracketed-paste mode
  (`\x1b[?2004h` / `\x1b[?2004l`) while the TUI runs.
- `externalEditor`: optional command override; otherwise `$VISUAL` then
  `$EDITOR` is used.

## Paste handling

The paste pipeline lives in `src/tui/ink/input/paste.ts`:

1. **Bracketed paste** — `BracketedPasteExtractor` incrementally parses
   `\x1b[200~` … `\x1b[201~` and tolerates start/end markers split across
   chunks (including single-byte splits) and multiple pastes per stream.
2. **Paste-burst detector** — for terminals without bracketed paste,
   `PasteBurstDetector` observes consecutive buffer snapshots, detects
   paste-sized deltas, merges multi-tick chunks inside a 100 ms window, and
   marks bursts larger than `pasteThresholdBytes` as collapsed.
3. **Compact placeholder** — `PastePlaceholderStore` keeps the full text and
   returns a short token such as `[Pasted #1 · 100.0 KB · 2 lines]`;
   `expand(id)` / `expandPlaceholders()` restore the original text. In the
   prompt, `Ctrl+E` toggles preview/collapse and backspace deletes the whole
   pasted block.

The existing `detectPaste()` helper in `PasteCollapse.tsx` remains for small
multi-line pastes and is covered by the original paste-collapse tests.

## Prompt queue

While a turn is running, submissions are queued instead of dropped:

- `enter` in `busy` mode enqueues a **follow-up**.
- `alt+enter` in `busy` mode enqueues a **steer**.
- `alt+up` / `leader u` / `up` on an empty busy input recalls the last queued
  item into the editor.
- `alt+backspace` removes the last queued item.
- Queue drain order is deterministic: all steers in FIFO order, then all
  follow-ups in FIFO order.

The queue API (`PromptQueue` and pure helpers in
`src/tui/ink/input/prompt-queue.ts`) supports `enqueue`, `recallLast`,
`recallAt`, `editAt`, `removeAt`, `dequeue`, `drain`, and `clear`. The
readline interactive path also queues lines submitted during an active turn.

## External editor

`editTextInExternalEditor(initial, opts)` writes the draft to a private temp
file, launches the resolved editor (`opts.editor` → `$VISUAL` → `$EDITOR`)
with `shell: false`, then reads the file back and removes the temp directory.
The command string is tokenized with quote/backslash handling and no shell
expansion or command substitution, so shell metacharacters are passed as
literal argv and never executed. `Ctrl+G` invokes it from the prompt and
replaces the buffer with the edited text.

## Tests

Targeted suites:

```bash
npx vitest run src/tui/__tests__/input-paste.test.ts \
  src/tui/__tests__/input-keymap.test.ts \
  src/tui/__tests__/input-config-mouse.test.ts \
  src/tui/__tests__/input-queue-editor.test.ts \
  src/__tests__/paste-collapse.test.ts
npx tsc --noEmit -p tsconfig.json
```
