---
name: multi-agent-coordinator
description: Coordinate one architect with parallel worker agents using exclusive ownership, small verified milestones, and human-gated publishing
version: 1.0.0
platforms: [cli, daemon, gateway, acp]
triggers:
  keywords: [multi-agent, coordinator, delegate, orchestration, parallel workers]
---

# Multi-agent coordinator

Use this skill when a task is large enough to split across more than one agent
but still needs a single owner for the plan, the integration branch, and the
final judgement. The pattern is one architect plus any number of workers. It is
not a swarm, a vote, or a debate. Every agent has a named scope and a named
deliverable.

## Operating model

- **Architect (you, unless delegated):** owns the objective, the decomposition,
  the ownership map, the integration point, and the final verification. The
  architect does not hand off the definition of done.
- **Worker:** owns exactly one bounded change in an exclusive set of files or a
  dedicated branch/worktree. A worker reports evidence, not opinions.
- **Reviewer:** may be another worker, but must not review its own change. When
  only one worker is available, the architect reviews.

## Dispatch gates

Before any worker starts, the architect writes all of the following. If a field
is unknown, resolve it first rather than letting a worker guess.

1. **Objective** in one sentence, with the user-visible outcome.
2. **Ownership map** listing every file, directory, or branch a worker may
   touch. Overlap between two workers is a planning bug, not a coordination
   problem to solve later.
3. **Exclusive locks** for each worker: a branch, a worktree, or a file lease.
   A worker without a lock does not run concurrently with another writer.
4. **Integration point** naming the branch or commit where accepted work lands.
5. **Verification command** that proves the change, plus the expected exit code.
6. **Return contract** describing exactly what the worker must report.

A simple local lock is enough when branches are not available:

```bash
git worktree add ../wt-worker-a -b worker/a
git status --short
```

Give each concurrent worker its own worktree. Shared checkouts invite
half-applied edits and unreproducible failures.

## Milestones

Prefer many small, independently verifiable milestones over one large handoff.
A milestone is acceptable when it has a command that passes, a diff that can be
read in one sitting, and a rollback that is one revert away. A milestone is not
acceptable when its only proof is a worker's statement that it finished.

Sequence work so that integration is continuous. Do not let five workers finish
before the first change is merged; merge and verify one milestone at a time.

## Worker instructions

Brief every worker with the atomic format from the worker-briefing skill. Keep
each brief self-contained: the worker may not see this conversation, the plan,
or the other workers' context. Name the repository, the base commit, the allowed
paths, the forbidden actions, the exact verification command, and the required
return fields.

Workers should be told to stop and report when the brief is ambiguous. Silent
guesses are more expensive than a short question.

## Conflict and failure handling

- Two workers touching the same file: stop both, reassign ownership, and rerun
  the affected milestone. Do not merge around the conflict.
- A worker reports success without output: treat it as unverified and ask for
  the verbatim command output or rerun the command yourself.
- A worker changes scope: revert or park the extra work, then re-dispatch.
- A verification command fails after merge: revert the merge before starting a
  fix. Keep the integration branch always green.
- A worker is unresponsive: cancel the lease, not the objective. The architect
  may reassign the milestone after recording the partial state.

## Human gates

Stop and ask a human before any action that is hard to reverse or visible
outside the workspace, including:

- pushing to an upstream remote, opening a pull request, or merging to a
  protected branch;
- publishing a package, image, or release;
- rotating credentials, changing permissions, or editing shared infrastructure;
- deleting data that is not reproducible from the repository.

Local commits and local branches are normal coordination tools. Publishing is a
human decision.

## Architect checklist

- [ ] Objective and definition of done written down.
- [ ] Ownership map has no overlaps.
- [ ] Every worker has an exclusive lock.
- [ ] Every brief has allowed paths, forbidden actions, and a verification
      command.
- [ ] Milestones are small and independently verifiable.
- [ ] Integration branch is green after each merge.
- [ ] No upstream push happened without explicit human approval.
- [ ] Final report cites commands and exit codes, not impressions.
