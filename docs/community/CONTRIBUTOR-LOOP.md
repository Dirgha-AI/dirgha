# Contributor loop

This document describes how a contribution moves from discovery to release
credit, and how maintainers keep that loop predictable and kind.

## The loop

1. **Discover.** Pick an open issue labelled `good first issue` or
   `help wanted`, or one of the seeds in
   [`GOOD-FIRST-ISSUES.md`](GOOD-FIRST-ISSUES.md) once a maintainer has opened
   it as an issue.
2. **Claim.** Comment on the issue to say you are working on it. A maintainer
   will confirm scope within 2 working days. If you stop working on it, leave a
   note so someone else can pick it up.
3. **Build.** Follow [`CONTRIBUTING.md`](../../CONTRIBUTING.md). Run the gates:

   ```bash
   npm run lint
   npm run typecheck
   npm run build
   npm test
   npm run test:pack
   ```

   Sign off every commit (`git commit -s`). Keep the pull request to one
   logical change.
4. **Review.** Keep review to one conversation on the pull request. A
   maintainer targets a first response within 2 working days. Address review
   comments by pushing commits or replying in the thread; do not open a second
   pull request for the same change.
5. **Merge.** A maintainer merges once CI and review pass.
6. **Release credit.** Your contribution is credited in release notes and in
   [`CONTRIBUTORS.md`](../../CONTRIBUTORS.md) (see Recognition below).

## Labels

| Label | Meaning | Who applies it |
|---|---|---|
| `good first issue` | Small, well-scoped task with clear files and acceptance criteria | Maintainers |
| `help wanted` | Scoped task open to any contributor, not necessarily a first contribution | Maintainers |
| `needs repro` | Report is missing a minimal reproduction or required environment details | Maintainers or triage |
| `docs` | Documentation-only change | Anyone; maintainers confirm |
| `security` | Security-sensitive work; details may stay private until coordinated disclosure | Maintainers only |

## Triage rules

- Reproduce a bug before labelling it `good first issue` or `help wanted`.
- If a report lacks version, OS, `dirgha doctor --json` output or a minimal
  reproduction, apply `needs repro` and point to [`SUPPORT.md`](../../SUPPORT.md).
- Security reports are never discussed in public issues. Move them to
  `hello@dirgha.ai` per [`SECURITY.md`](../../SECURITY.md) and keep details
  private until coordinated disclosure.
- A `good first issue` must name the files to start with, concrete acceptance
  criteria and the gates to run.
- Close stale claims politely; reopen the label for someone else.

## Review etiquette for maintainers

- Respond within 2 working days when possible, even if only to say when a full
  review will come.
- Say what is needed and why, in order of importance; distinguish blocking
  comments from optional suggestions.
- Point to docs or an existing pattern instead of asking for a rewrite.
- If a contribution is out of scope, explain why and suggest a smaller change
  or an issue.
- Do not weaken existing rules or gates to accept a change. Thank first-time
  contributors explicitly.

## Recognition

- Release notes credit contributors by name or handle.
- [`CONTRIBUTORS.md`](../../CONTRIBUTORS.md) lists contributors; add yourself in
  a pull request or ask a maintainer to add you.
- The website `/community` page may recognise contributors.
- **No swag or money is promised** - there is no such programme today. If one is
  created, it will be documented before anything is promised.

## Star and watch asks

If Dirgha is useful, star the repository and watch releases so other developers
find it. Stars and watches are signals that help a small project attract
contributors and reviewers.

Ethical rules for these asks:

- Never buy, sell, trade or incentivise stars.
- Never gate downloads, features or releases on a star.
- Never use misleading pop-ups or hidden asks in the product UI.
- Ask honestly, in the README and release notes only.

## Metrics to watch

- **First response time** on issues and pull requests (target: 2 working days).
- **External merged pull requests per month**.
- **Good first issue completion rate** (issues labelled `good first issue` that
  end in a merged pull request or a documented decision).
