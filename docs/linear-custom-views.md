<!--
  Licensed under the Apache License, Version 2.0.
  See LICENSE or https://www.apache.org/licenses/LICENSE-2.0.
-->

<!-- evidence: src/work/__tests__/linear-views.test.ts -->

# Linear custom views

Saved board/list/timeline views, filters, grouping, and custom workspace views
remain tracker-owned. Dirgha is not the system of record for what to build, and
this adapter does not create a local copy of those views.

## Read the selection, not the UI

[createLinearProvider](../src/work/linear-provider.ts) implements the narrow
integration needed by the issue-to-PR loop:

```sh
# References accessible to the current Linear account, as returned by Linear.
dirgha work views --provider linear --json

# Resolve an ID or slug and read the issues selected by its saved filter.
dirgha work list --provider linear --view <id-or-slug> --json

# Optional CLI filters narrow the selection; sorting and limiting happen locally.
dirgha work list --provider linear --view <id-or-slug> \
  --status in_progress --sort priority --limit 10
```

The existing authentication behavior is unchanged: `LINEAR_API_KEY` or
`DIRGHA_LINEAR_API_KEY`, or the host application's OAuth token, authenticates
normal Linear GraphQL requests. No credential appears in a view reference.

`work views` returns the saved view's stable ID, slug, name, description,
issue/project/initiative/update model, shared visibility, and effective
layout/grouping preferences when Linear supplies them. For issue views, its
opaque `filterData` is the saved issue filter. Linear uses model-specific fields
for other models; this adapter does not mislabel those filters as issue filters
or reproduce them locally. Only issue custom views can be resolved to the local
`WorkItem` model.
A project, initiative, or update view produces an explicit error when passed
to `work list --view`; its metadata remains available in `work views`.

For an issue view, the adapter calls `customView.issues`. Linear evaluates the
saved filter and applicable team/project scope. The adapter preserves
`filterData` as opaque GraphQL data instead of guessing at its always-growing
internal representation. It follows every continuation page and detects a
missing or repeated cursor rather than looping indefinitely.

The ordinary list flags are an additional local narrowing step. They run
before `--limit`, so filtering cannot discard matching issues merely because
they occur on a later page. Linear's returned order is retained unless `--sort`
is explicitly supplied; `--order` modifies that explicit sort. This is not a
claim to preserve a native manual/grouped ordering when reading the flat issue
connection. The output names the requested view; the JSON `system_of_record`
emitted by `work views` is `"linear"`.

## Explicit boundary

- Linear remains authoritative for saved filters, grouping, native ordering,
  layout, sharing, and edits. The CLI does not claim to reproduce a native
  board, timeline, grouping, or native ordering from these preferences.
  Unsorted CLI output retains the order of the issue connection; requesting
  `--sort` applies an explicit local order.
- A timeline or board is represented by references and issue material, not
  opened inside Dirgha's board or TUI. Those existing surfaces are unchanged.
- `shared` is Linear's existing personal/shared visibility. This feature
  creates no public link, share token, anonymous reader, workspace membership,
  or sharing mutation. UI rendering, the installation, and CI have no access
  token by virtue of this adapter.
- The singular `work view` CLI and local JSON saved-view store retain their
  existing contract. The plural `work views --provider linear` is read-only;
  no remote custom view is saved under `.dirgha/work/`.
- Linear's `customViews` discovery connection describes accessible personal
  and shared views, excluding project- and initiative-scoped views. This is
  an API discovery limitation, not a claim to enumerate every workspace view.
  A directly supplied ID or slug is resolved through `customView` instead.
- This implementation adds no dependency and no mutation GraphQL document.
  It does not fetch organization membership for display or sharing decisions.

The field contract was checked against the [published Linear SDK GraphQL
models](https://github.com/linear/linear-sdk) for `CustomView`, its issue
connection, filter data, and view preferences. Those models describe the API;
they are not evidence of a live workspace query.

## Verification

`src/work/__tests__/linear-views.test.ts` exercises the provider's real
GraphQL serialization and mapping through injected responses. It covers
opaque filter and layout/grouping preservation, discovery and issue
pagination, non-issue rejection, and repeated-cursor failure. The
`work-linear.test.ts` CLI regressions cover plural view discovery, extra
filters before limits, output selection, and preservation of local views.

All of those tests are offline. They do not establish a live Linear workspace
smoke test or permissions to edit/share views, neither of which is claimed.
The repository's offline and packaging gates cover the non-UI slices.
