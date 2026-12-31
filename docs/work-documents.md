# Work documents: specs, PRDs, notes and decisions

`dirgha work doc` is Dirgha's local-first document layer for work workspaces.
It covers the Dirgha-relevant documents slice: typed documents, nested pages,
file-based sharing, and agent/Markdown import. It works without credentials or
network access and follows the existing native `dirgha work` tracker.

These documents are **not** the auto-derived static repository wiki in
[`repo-wiki.md`](repo-wiki.md). They are a separate local store from plain
Markdown work item files; this slice does not migrate or rewrite them. Native
documents are saved as versioned JSON records in `.dirgha/work/documents.json`.

## Create, read and update

Kinds are `spec`, `prd`, `note` and `decision`; the default is `note`.
Every document has a stable `DOC-n` external ID, an internal `doc-n` ID,
Markdown body, creation/update timestamps, revision and local-source metadata.
An optional project or local work item relation makes agent hand-offs explicit:
references must exist in the same `.dirgha/work/` store. Priority is `0..4`
and labels may be comma-separated.

```sh
dirgha work project create --name Search
dirgha work new --title "Implement offline search"
dirgha work doc create \
  --title "Search product requirements" --kind prd \
  --project Search --item local-1 --labels research,accepted \
  --body "$(cat docs/search-prd.md)"
dirgha work doc create --title "Storage contract" --kind spec \
  --parent DOC-1 --body-file docs/storage-spec.md
dirgha work doc list --kind spec --query offline --json
dirgha work doc show DOC-2
dirgha work doc tree
dirgha work doc update DOC-2 --title "SQLite storage contract" --kind decision
```

Use `--stdin` instead of `--body` or `--body-file` to pipe a new or updated
body. Specifying more than one body source is an error. `--title` is required
for `create`; `--kind`, `--parent`, `--priority`, `--project`, `--item` and
`--labels` work across the relevant create/update/import operations. `new` and
`add` alias `create`, `edit` aliases `update`, `get` aliases `show`, and
`document` / `docs` / `documents` alias `doc`.

Pages form a tree. `--parent DOC-n` takes either a `DOC-n` or `doc-n` reference.
An update cannot choose itself or a descendant as its parent. Detach a page
with `doc update DOC-n --parent none` (or `--root`). Clear optional fields with
`--project none`, `--item none`, and `--priority none`. A no-op update does
not increment the revision.

`doc list` returns a flat, deterministic list. `--query` matches title, ID,
body, labels, project, linked work item and agent provenance using case-
insensitive AND tokens. Filters include `--kind`, `--project`, `--parent`,
and `--root`; sort by `id`, `title`, `updated`, or `created` with
`--order asc|desc` and `--limit <n>`. `doc tree [DOC-n]` returns complete
nested objects. `doc show --json` returns `{ document, ancestry, children }`.
All create, read, mutate, share and import operations support `--json`.

## Sharing: explicit local export, then import

Sharing exports the selected page and its recursive descendants into one
versioned `dirgha.work-documents.v1` JSON bundle. This is a portable artifact
the user can copy, inspect, store or send through a channel of their choosing:

```sh
dirgha work doc share DOC-1 --out ./search-documents.json
```

The command prints the **real** artifact path and document count. It does not
publish a URL, authenticate a user, expose a permission model, or claim
remote synchronization. Remote sharing, permissions and collaborative editing
remain outside the local implementation. Output files use owner-only (`0600`)
permissions on supporting platforms. Sharing never replaces an existing file:
choose a new path, even for a page previously exported.

In another repository or workspace, import the bundle explicitly:

```sh
dirgha work doc import ./search-documents.json --json
```

Bundle import retains document IDs, revisions, bodies, type, labels and the
subtree. Project and work-item IDs are workspace-local: even an equal ID in
the recipient may refer to a different object. Re-bind shared references
explicitly with `--project`/`--item`, or detach them with the value `none`;
imports never trust a colliding recipient ID automatically. An exported root
retains its original parent only in the export itself; because that parent is
outside the subtree, the imported root is detached unless `--parent <DOC-id>`
is supplied. Every other nested relation must remain inside the bundle.
`--kind`, `--labels` and `--priority` replace metadata on every imported page;
`--priority none` clears shared priorities. `--agent <name>` records the
importing session in the resulting local source metadata. No original source
path is followed on import.

Import is atomic: malformed JSON/schema values, duplicate or missing IDs,
cycles, sideways branches, unknown links, and ID collisions are rejected
before the document store is written. Duplicate bundles never overwrite or
merge existing revisions. After an imported high `DOC-n`, the next local ID
is allocated above it. No document- or item-deletion command is part of this
slice.

## Agent import: Markdown file, stdin or directory

Agents can hand authored pages to Dirgha without a network service:

```sh
printf '# Decision\nUse the local tracker.\n' |
  dirgha work doc import --stdin --title "Tracker decision" --kind decision \
    --agent session/abc123
dirgha work doc import ./agent-drafts --agent session/abc123 --kind spec
```

For file and directory imports, the first real Markdown `# Heading` outside a
fenced code block becomes the title and only that heading line is removed from
the body; whitespace and all other content are retained verbatim. With an
explicit `--title`, the entire original file stays in the body. With no usable
heading, the filename without its extension supplies the title, with runs of
`-` or `_` replaced by spaces. Inline stdin retains its text as the body and
therefore requires an explicit `--title`. Do not use `--title` for directory
imports: each file keeps its own name.

A directory import recursively includes `.md` and `.markdown` files, sorted by
path. Relative folders become empty `note` container pages so nesting is
preserved. `node_modules` and `.git` are always excluded, non-Markdown files
and nested symlinks are not followed, an empty directory writes nothing, and
traversal stops at 1,000 Markdown files or 10,000 visited directory entries.
`--kind` overrides the type of imported file pages; generated directory
containers remain notes.
`--parent` attaches the roots of the imported hierarchy. `--project`, `--item`
and `--priority` apply to imported Markdown pages and generated folder pages.
Original directory structure is not exposed as a remote path: `source.path`
records a relative origin hint only.

To import a bundle through stdin instead of Markdown, use `--bundle`,
`--format bundle` or `--format json`. `--markdown`, `--format markdown` and
`--format md` explicitly select Markdown; explicit Markdown input must be one
file, not a directory. Markdown is otherwise the default except for paths
ending in `.json`. `--title` does not apply to bundle import. `--from <path>`
is an alternative to the positional source. Concurrent document mutations
are serialized with a bounded local lock; if an interrupted command leaves a
stale lock, stop document commands and remove only that lock before retrying.
Import parses file contents as inert data: no Markdown link, embedded command
or agent field causes execution.

## Provider boundary and storage upgrades

`work doc` always uses `.dirgha/work/documents.json` for the selected working
directory. A non-local `--provider` is rejected rather than silently mixing
local documents with a remote tracker. `.dirgha/work/items.json`, projects,
linear bridge sessions, the static wiki, and markdown work item files are not
rewritten. Store and bundle formats are versioned; unknown formats fail
closed without altering existing state.

## Validation

Offline contract and CLI coverage:

```sh
npx vitest run --dir src --config vitest.offline.config.ts \
  src/work/__tests__/documents.test.ts \
  src/cli/subcommands/__tests__/work-documents.test.ts \
  src/work/__tests__/linear-like.test.ts \
  src/cli/subcommands/__tests__/work.test.ts \
  src/cli/__tests__/flags.test.ts
```

Test installation through the packed launcher before release. This document's
examples and boundary are backed by those tests and by the built CLI dry run;
local file sharing is deliberately not presented as hosted sharing.
