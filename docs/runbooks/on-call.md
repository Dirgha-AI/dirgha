# Runbook: on call

<!-- evidence: src/cli/subcommands/__tests__/monitor.test.ts src/triage/__tests__/analyze.test.ts -->

On call is a triage role: make the system honest, contain the blast radius,
and leave a written record. You are not expected to fix everything in one
shift.

## First fifteen minutes

1. **Write down the time and the symptom.** What broke, for whom, since when,
   and which surface (CLI, desktop, control plane, CI, release).
2. **Establish the boundary.** Is it a failing build/release, a policy
   refusal, a data or store problem, or a provider/network problem? One of
   those four usually explains it.
3. **Do not restart or rewrite anything yet.** Capture the evidence first
   (logs, receipt files, failing command output). A restart can erase the
   reason.
4. **Check what changed.** Recent merges, a new release tag, a rotated key, a
   rotated provider credential, a store migration.

## Route the symptom

| Symptom | First move |
| --- | --- |
| CI failure | `dirgha triage ci <log>` diagnoses the log and can stage a fixup in an isolated worktree for approval — see [CI-TRIAGE.md](../CI-TRIAGE.md). It never pushes or merges. |
| Production/alert logs | `dirgha monitor triage --file <log> --json` redacts PII and secrets before printing, groups the root cause and dedupes bursts — see [ONCALL-MONITOR.md](../ONCALL-MONITOR.md). `propose`/`approve`/`apply` stage a fix in a worktree behind an explicit approval; `monitor push` is refused by design. |
| Every tool call is refused | Check the deterministic gate: `dirgha guard explain` on the call. A missing or broken gate fails closed on purpose — fix the gate, never disable it (see [GUARD.md](../GUARD.md) and ADR 0004). |
| A receipt does not verify | Verify offline first: `dirgha receipt verify --in <file>` with the pinned public key. Check the receipt's `key_id` matches the key you verified with, and that the payload digest and signature are intact. A rotated key explains a new `key_id`, not a bad signature. |
| Release workflow failed | Read the failing job from the jobs API (`gh api repos/Dirgha-AI/dirgha/actions/runs/<id>/jobs`) — logs can truncate. Never move a published tag; fix forward with a patch release. |
| Store problems (locked database, corruption) | The store is single-writer SQLite at `~/.dirgha/dirgha.db` (see ADR 0001). Stop other writers, take a copy of the file first, then open it. Never share a database file across hosts over a network filesystem. |
| Suspected credential leak | Stop using the key, rotate it per [rotate-a-key.md](rotate-a-key.md), and record which artefacts were signed with it. |

## Rules that do not bend

- **Never turn the gate off or make it fail open.** If the gate is blocking
  you, the gate is telling you something.
- **Never edit a signed receipt or delete an evidence ledger** to make a check
  pass. Fix the cause and emit a new receipt.
- **Never move or re-tag a published release.** Cut the next patch.
- **Never paste secrets into a ticket, chat or commit.** Refer to a key by its
  name or `key_id` only.
- **Never roll a fix straight to production.** Tests, an independent review
  and a green gate first; that applies to hotfixes too.

## Escalate when

- The fix needs a credential, budget or access you do not have, or a decision
  that changes public behaviour or contracts.
- Data may be lost or corrupted, or a secret may have leaked.
- Two attempts at the same failure have not moved it — hand off with what you
  tried and what you saw.

## Before you go offline

Write a short handover with: the timeline (times, symptoms, actions), what is
still broken, what you tried, what you left running, who owns the next step,
and any receipt files you produced. Evidence lives in files with a path and a
date; if it is only in your head, it did not happen.
