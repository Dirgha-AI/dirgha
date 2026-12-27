# CLI Checkpoints, Resume, Fork & Clone

<!-- evidence: src/context/__tests__/workspace-checkpoints.test.ts -->

Dirgha CLI keeps every session as an append-only JSONL log under
`~/.dirgha/sessions/<id>.jsonl` and pairs each interactive turn with a
workspace checkpoint under `~/.dirgha/checkpoints/workspace/<id>/`.

## Turn checkpoints and `/rewind`

Before each interactive turn the CLI snapshots the current workspace:

- files, directories, symlinks, file modes and mtimes are recorded;
- heavy or VCS directories (`.git`, `node_modules`, `.dirgha`) are excluded
  by default and are never deleted on restore;
- a `checkpoint` entry (`checkpointId`, `turn`, `cwd`, optional `label`) is
  appended to the session JSONL.

Slash commands:

```
/rewind                 list turn checkpoints for the active session
/rewind <turn>          restore the workspace and transcript to that turn
/rewind <checkpoint-id> restore by checkpoint id (prefix match supported)
```

Rewinding restores file bytes, permissions, symlink targets and mtimes,
removes files/directories that did not exist at the checkpoint, and truncates
the session log back to the checkpoint boundary. The pre-rewind log is copied
to `<session>.jsonl.rewind.bak`.

## Resume picker and session naming

```
dirgha resume                     # picker: updated time, name, id, message count
dirgha resume --json              # machine-readable session summaries
dirgha resume <session-id>        # inspect a saved session
dirgha resume <session-id> "..."  # continue it with a new prompt
```

Inside the REPL:

```
/resume [session-id]   picker without an id; loads/switches with an id
/rename <title>        name the active session
/session rename <id> <title>  name any session
/session list          list recent sessions
```

Titles are stored as `title` entries in the session JSONL and mirrored to
`~/.dirgha/state-index.json` on a best-effort basis.

## `/fork` and `/clone`

```
/fork [name]    copy the transcript into a child session linked to the parent
/clone [name]   copy the transcript into a new independent session
```

Both commands only read the parent log, so the parent file stays
byte-identical. Forks append a `branch` entry with `parentId` and a default
name (`fork-of-<parent prefix>`), then switch the REPL to the child.

## Crash-safe session log

Every append is a single write followed by `fsync`. If a previous process was
killed mid-write and left a truncated final line without a newline:

- replay ignores the unparseable line and keeps all earlier entries;
- the next append emits a leading newline first, so new entries start on a
  clean line and are not glued to the fragment;
- `dirgha resume`, `/resume`, and `SessionStore.messages()` all read the
  repaired log cleanly.

Rewinds and forks rewrite a session log atomically (temp file + `fsync` +
rename).
