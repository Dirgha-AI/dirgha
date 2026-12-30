# GitHub Action: `dirgha-issue-to-pr`

Composite action that drafts an issue-to-PR branch and PR body with
`dirgha pr from-issue`. It is **dry-run by default**: it validates inputs,
writes a JSON delivery receipt, and prints the command without touching the
repository. Set `dry-run: false` to run `dirgha pr from-issue --apply`.

## Usage

```yaml
permissions:
  contents: write
  issues: read
  pull-requests: write
jobs:
  draft:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: ./.github/actions/dirgha-issue-to-pr
        with:
          issue-number: ${{ github.event.issue.number }}
          base: main
          dry-run: "true"
```

## Inputs

| Input | Required | Default | Notes |
|---|---|---|---|
| `issue-number` | yes | — | Positive integer only. |
| `repo` | no | `GITHUB_REPOSITORY` | `owner/name`. |
| `base` | no | `main` | Safe branch name; a `base/head` mismatch refuses. |
| `dry-run` | no | `true` | `false` requires `GITHUB_TOKEN`. |
| `delivery-id` | no | `GITHUB_RUN_ID` | Repeated ids are skipped idempotently. |
| `dirgha-version` | no | `2.2.9` | Pinned `@dirgha/code` version when applying. |
| `issue-title` / `issue-body` | no | — | Size- and control-character-checked. |
| `issue-state` | no | `open` | `closed` is refused as stale. |

## Refusals and idempotency

The validator refuses malformed issue numbers, repo names and branch names,
control characters or oversized issue text, closed issues, fork pull requests,
missing `GITHUB_TOKEN` when `dry-run` is `false`, and `base`/`head` mismatches.
The delivery id is recorded in `.dirgha-action/deliveries.json` under the
workspace; a repeated delivery writes a `skipped` receipt and does not apply.

## Permissions and rollout

Least privilege for `dry-run: false`: `contents: write` (branch push),
`issues: read`, `pull-requests: write`. The action never commits secrets,
never interpolates issue text into a shell command (values arrive through
`env`), and never enables auto-merge. Pin the action by full commit SHA in
callers, review the requested scopes, and enable it on a repository only with
an explicit admin decision.

## Tests

`node --test scripts/__tests__/issue-to-pr-action.test.mjs`

<!-- evidence: scripts/__tests__/issue-to-pr-action.test.mjs -->
