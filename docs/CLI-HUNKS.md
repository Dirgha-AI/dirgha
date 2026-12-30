# CLI Hunk Review (`dirgha hunks` / `/hunks`)

<!-- evidence: src/cli/slash/__tests__/hunks.test.ts src/cli/subcommands/__tests__/hunks.test.ts -->

`hunks` reviews a unified diff hunk by hunk and applies only the accepted
subset. It works from the `dirgha hunks` subcommand (keyboard review in a
terminal) and from the `/hunks` slash command inside the REPL / Ink TUI
(non-interactive: list or explicit selections).

Every hunk is addressed by a stable id, `${index}:${hash}`, where `index` is
the 1-based hunk position within its file and `hash` is a 12-hex content hash
of the file path, hunk index, header and body. Re-parsing the same patch always
produces the same ids, so selections and tests are deterministic.

## Usage

```text
dirgha hunks [patch-file] [options]

  <patch-file>        unified diff file ("-" reads stdin)
  --working           git diff (working tree)          [default]
  --staged            git diff --cached
  --base <ref>        git diff <ref>

  --list              list hunks with stable ids and exit
  --accept <sel>      accept hunks (repeatable)
  --reject <sel>      reject hunks (repeatable)
  --accept-all        accept every hunk
  --reject-all        reject every hunk
  --keys <names>      scripted review keys (down,accept,apply)
  --dry-run           print the plan, write nothing
  --json              machine-readable output
```

Selectors are 1-based patch ordinals: `1`, `1,3-5`, `all`, or an exact hunk id
such as `2:ab12cd34ef56`.

Examples:

```text
dirgha hunks                          # keyboard review of the working tree
dirgha hunks --list                   # ids + headers, no writes
dirgha hunks changes.patch --accept 1  # apply only hunk 1
dirgha hunks changes.patch --accept 1,3 --reject 2
dirgha hunks changes.patch --accept-all --dry-run --json
dirgha hunks --staged --keys accept,down,reject,apply
/hunks --list                         # from the REPL / TUI
/hunks changes.patch --accept 1,3
```

## Accept / reject semantics

Each hunk is state-detected against the file on disk:

| Action | Effect |
|---|---|
| `accept` | Ensure the hunk's **new** lines are present (apply if the old side is on disk, no-op if already applied). |
| `reject` | Ensure the hunk's **old** lines are present (revert if the new side is on disk, no-op for an unapplied proposal). |

So for a pending patch (`patch-file`, `--staged`) accept applies and reject
leaves the file alone. For a working-tree diff (already applied) accept is a
no-op and reject reverts that hunk. Both directions are idempotent: running the
same decision twice reports `already-applied` / `unchanged` and writes nothing.

## Keyboard review

```text
j / ↓      next hunk          a    accept          A    accept all
k / ↑      previous hunk      r    reject          R    reject all
g / G      first / last      u    reset           enter apply      q quit
```

`--keys` accepts the same actions by name (`up`, `down`, `accept`, `reject`,
`accept-all`, `reject-all`, `reset`, `apply`, `quit`) for scripted reviews and
tests. `q`/EOF cancels without writing.

## Safety

- **All-or-nothing.** The patch is parsed and every hunk is located in memory
  before anything is written. One conflicting hunk refuses the whole decision
  set; no file is half-patched.
- **No guessing.** A hunk that matches neither side, or matches ambiguously,
  is refused with the file, hunk id and reason.
- **Strict parsing.** Hunk bodies must match their `@@` counts; truncated or
  corrupted patches are refused.
- **Confined paths.** Absolute paths and `..` traversal are refused; writes
  are confined to the working directory; symlinks are never written through.
- **Atomic writes.** Temp file + rename in the same directory, original mode
  preserved. A failed write cleans up its temp files.
- **Creation/deletion guards.** A creation hunk will not insert into an
  existing file with different content; accepting an already-deleted file is
  a no-op, rejecting it is refused instead of guessing.

Unsupported and refused: binary patches, rename patches (regenerate with
`--no-renames`), and duplicate file entries for one path.

## Exit codes

| Code | Meaning |
|---|---|
| 0 | Success, no changes, or cancelled review. |
| 1 | Refused: malformed patch, conflict, unsafe path, I/O error. |
| 2 | Usage error: unknown option, bad selector, mutually exclusive flags. |

## Tests

```text
npx vitest run --config vitest.offline.config.ts \
  src/diff/hunks/__tests__ \
  src/cli/subcommands/__tests__/hunks.test.ts \
  src/cli/slash/__tests__/hunks.test.ts
```

Covers single-hunk accept, reject leaves the file untouched, exact partial
subsets, conflicting-patch refusal (with byte-identical file assertions),
idempotency, determinism under decision reordering, scripted key review,
malformed patches, path traversal, symlinks, dry-run and the git working-tree
round trip.
