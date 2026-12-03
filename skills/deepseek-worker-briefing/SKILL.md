---
name: deepseek-worker-briefing
description: Write atomic task briefs that let fast open-weight worker models complete one bounded change with verifiable evidence
version: 1.0.0
platforms: [cli, daemon, gateway, acp]
triggers:
  keywords: [worker brief, delegate task, atomic brief, fleet, orchestra, subagent]
---

# DeepSeek worker briefing

Fast open-weight worker models are capable but literal. They perform well when
the task is atomic, the boundaries are explicit, and success is a command that
returns an exit code. They perform poorly when the brief assumes context,
leaves scope open, or accepts prose as proof.

Use this format for work dispatched through `dirgha fleet`, `dirgha orchestra`,
OpenCode subagents, or any similar runner.

## The five required sections

Every brief contains these sections, in this order. A missing section means the
brief is not ready to send.

### 1. Context and objective

State the repository, the base commit or branch, and the single outcome the
worker must produce. One objective per brief. If two outcomes are independent,
write two briefs. Include only the context needed to start; link to files and
commands instead of pasting large excerpts.

### 2. Allowed paths

List every file or directory the worker may modify. Use repository-relative
paths with globs where appropriate. State explicitly that reads are wider than
writes: the worker may inspect anything but may only modify the listed paths.

### 3. Forbidden actions

List the actions that are out of scope even if they seem helpful. At minimum:
no commits or pushes unless requested, no dependency upgrades, no formatting
sweeps, no edits outside the allowed paths, no network calls in tests, no
changes to generated files, and no touching another worker's branch.

### 4. Exact verification command

Give one or more commands the worker must run after its final edit, with the
expected exit code. The command must be copy-pasteable and must not depend on
shell state the worker cannot see. Prefer a narrow command that fails loudly
over a broad suite that is slow and ambiguous. If a command is known to be
flaky, say so and give the acceptable evidence.

### 5. Return contract

Define the exact fields the worker must return. A useful minimum:

- `status`: `done`, `blocked`, or `failed`
- `summary`: one paragraph, no marketing language
- `files_changed`: every path touched
- `commands`: command, exit code, and the relevant verbatim output
- `verification`: which acceptance criterion each command proves
- `risks`: anything the architect must check before merging
- `next_step`: the smallest sensible follow-up, or `none`

## Brief template

Copy this block and fill every field. Delete no section; write `none` when a
section does not apply so the omission is deliberate.

```text
CONTEXT
- Repo: <repo-root>
- Base: <branch or commit>
- Goal: <one sentence, user-visible outcome>
- Read first: <files or docs, at most five>

ALLOWED PATHS
- <path or glob>
- <path or glob>

FORBIDDEN ACTIONS
- No commits, pushes, tags, or releases.
- No edits outside ALLOWED PATHS.
- No dependency, lockfile, or generated-file changes.
- No network calls in tests; no secrets in fixtures.

EXACT VERIFICATION COMMAND
- <command>
- Expected: exit code 0 and <specific observable result>

RETURN CONTRACT
- status: done | blocked | failed
- summary: <one paragraph>
- files_changed: <paths>
- commands: <command + exit code + verbatim output>
- verification: <criterion -> evidence>
- risks: <items or none>
- next_step: <item or none>

STOP CONDITIONS
- Report blocked if the brief is ambiguous or an allowed path is insufficient.
- Do not expand scope to make a command pass.
```

## Writing rules

- **One objective.** Multi-goal briefs produce partial work and confident
  summaries that hide the missing half.
- **Prefer file references to descriptions.** "Read `src/x.ts` lines 40-90" is
  better than three paragraphs paraphrasing the file.
- **Make the happy path obvious.** State the expected shape of the change, the
  test to add, or the function to export. Ambiguity is not a virtue here.
- **Pin the verification.** A worker that chooses its own success command can
  choose a command that passes trivially.
- **Require verbatim evidence.** Summaries are not proof. Ask for the command,
  the exit code, and the tail of the output.
- **Bound the time.** If the task should fit in one sitting, say so. A worker
  that runs for hours has usually drifted in scope.
- **Escalate, do not guess.** When the brief is wrong, the correct output is
  `blocked` with the specific missing fact, not a creative interpretation.

## Reviewing a worker return

Check the return against the brief, not against the worker's confidence. Confirm
that every allowed path was respected, every forbidden action was avoided, the
verification command actually ran after the final edit, and the reported output
matches the command. If the evidence is missing, rerun the command yourself or
send the worker back for the evidence. Do not merge on a promise.
