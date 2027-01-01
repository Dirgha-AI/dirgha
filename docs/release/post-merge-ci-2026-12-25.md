# Post-merge main CI verification: eight main merges, observed 2026-12-30

Audit requested by Ralph C1.15, inspected on 2026-12-30 against the GitHub Actions
records for the exact merge commits. The merges occurred on 2026-12-25.

**Verdict: four merges have green post-merge CI; four have incomplete CI. This
is not an all-green verification.**

## Method

- Resolve each pull request's `merge_commit_sha`, confirm that it is an ancestor
  of `origin/main`, then select main `push` workflow runs whose `head_sha` is
  that exact commit.
- The main workflow was named `CI` and lived in the historical CI workflow at
  these commits. It was subsequently renamed `ci-heavy`.
- Require the CI workflow to complete successfully. Green later commits are not
  evidence that an incomplete earlier commit passed.
- Examine every non-green CI job, and record non-CI main workflows separately.
  The pull-request checks that ran before merge are not substituted for
  post-merge verification.

| Pull request | Exact merge commit | Main CI run | Result | Jobs that did not pass |
|---|---|---|---|---|
| [#472](https://github.com/Dirgha-AI/dirgha/pull/472) | `827dc484e134bdccb7c3908d9f116410baf213a8` | [51722530691](https://github.com/Dirgha-AI/dirgha/actions/runs/51722530691) | Incomplete: run conclusion `failure` | One cancelled: `TypeScript CLI (macos-latest)`, with no steps executed. The other 22 jobs succeeded. |
| [#473](https://github.com/Dirgha-AI/dirgha/pull/473) | `981b415ca04d90c06b612d713a5a721a5a5c8f88` | [51728279013](https://github.com/Dirgha-AI/dirgha/actions/runs/51728279013) | Incomplete: cancelled | Ten jobs cancelled; 13 succeeded. They included TypeScript, Rust, Desktop, receipt conformance, and Control Plane shards. |
| [#474](https://github.com/Dirgha-AI/dirgha/pull/474) | `4ae025673e8db6dc5dd64b9ca784b1060fe0b14c` | [51728410216](https://github.com/Dirgha-AI/dirgha/actions/runs/51728410216) | Green | None. |
| [#475](https://github.com/Dirgha-AI/dirgha/pull/475) | `44a37e06ba88082f670b164c0685ee0476ad4605` | [51738987033](https://github.com/Dirgha-AI/dirgha/actions/runs/51738987033) | Incomplete: run conclusion `failure` | Two cancelled: `Rust kernel (macos-latest)` and `TypeScript CLI (macos-latest)`. The other 21 jobs succeeded. |
| [#476](https://github.com/Dirgha-AI/dirgha/pull/476) | `34fe8e57f4fb9c318322e0124c54848ce569ed3c` | [51750795027](https://github.com/Dirgha-AI/dirgha/actions/runs/51750795027) | Green | None. |
| [#481](https://github.com/Dirgha-AI/dirgha/pull/481) | `83e2542eda7ad9eec657408639bad694a5bca9e9` | [51760654294](https://github.com/Dirgha-AI/dirgha/actions/runs/51760654294) | Green | None. The conditional `Alert on failure` job was correctly skipped. |
| [#482](https://github.com/Dirgha-AI/dirgha/pull/482) | `cabf2959558b40b18e0b9b0152e27bed6a3f75d3` | [51756814340](https://github.com/Dirgha-AI/dirgha/actions/runs/51756814340) | Green | None. |
| [#483](https://github.com/Dirgha-AI/dirgha/pull/483) | `78f708c1c6c12292207b148422d174e51d795ec9` | [51765203570](https://github.com/Dirgha-AI/dirgha/actions/runs/51765203570) | Incomplete: run conclusion `failure` | One cancelled: `Rust kernel (macos-latest)`, with no steps executed. The other 22 jobs succeeded. |

Across the four incomplete runs, 14 CI jobs were cancelled and 78 finished
successfully. No failed assertion was observed in these four runs, but cancelled
jobs do not establish passing tests.

#473 also had cancelled main-push Desktop runs: [Desktop gate 51728279026](https://github.com/Dirgha-AI/dirgha/actions/runs/51728279026), [Desktop real app-server e2e 51728279003](https://github.com/Dirgha-AI/dirgha/actions/runs/51728279003), [Desktop native e2e 51728279050](https://github.com/Dirgha-AI/dirgha/actions/runs/51728279050), and [Desktop memory gate 51728279031](https://github.com/Dirgha-AI/dirgha/actions/runs/51728279031). Those runs are additional gaps; they do not alter the CI result of the other seven merges.

A Red-team self-audit at the #483 commit, run [51775049966](https://github.com/Dirgha-AI/dirgha/actions/runs/51775049966), was a later `schedule` run rather than its post-merge `push` CI. It failed because its sandbox-redteam corpus selected 9 tests against a floor of 11. That separate signal is not counted as the verdict for #483.

## Forward protection

The historical CI used `cancel-in-progress: true` for a concurrency group shared
by main pushes. In particular, #474 superseded #473 in the same group about one
minute after #473's run began. Cancelling a stale pull-request run is useful, but
cancelled post-merge CI must not be counted as passing verification.

The accompanying narrow change makes post-merge regression intake treat
cancelled heavy runs as incomplete. Its tickets require exact-SHA verification,
are marked `needs-human`, and do not request a revert or carry `auto-merge`.
An expected no-failed-logs response for a cancelled run is retained as a
diagnostic. Real log-query failures retain the run-class description and raise
an intake warning, rather than being mistaken for logs or aborting collection
of other runs. Incomplete verification and actual failure findings are
deduplicated by separate keys, so a cancelled ticket cannot hide a later
failure at the same SHA. The change does not infer a pass from a later green
commit or turn a historical cancellation green.

Changing the scheduling of the busy current main branch is deliberately outside
this verification patch: naive serialization can create an unbounded heavy-CI
backlog, while unrestricted parallel execution can squander runner capacity.

## Remaining rerun gate

On 2026-12-30, rerun requests for CI runs `51722530691`, `51728279013`,
`51738987033`, and `51765203570`, and for Desktop gate run `51728279026`, were
attempted with `gh run rerun`. GitHub returned `Resource not accessible by
personal access token` in each case. No rerun was scheduled.

Closing the historical verification gap requires an authorized rerun of those
exact runs, or another actual CI execution that explicitly checks out and
verifies each exact merge commit with the required operating-system matrix.
Local Linux tests and succeeding commits do not close that gate. Record any
resulting run attempt and its per-job result here before changing the verdict.
