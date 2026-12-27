# Recommended workflow prompt and verify acceptance evidence

Two small contracts align the model's stopping condition with the acceptance
gate and give `dirgha verify` a machine-verifiable record instead of console
output alone.

## Recommended Workflow prompt

`src/context/workflow-prompt.ts` exports `RECOMMENDED_WORKFLOW`, a concise
nine-step engineering workflow: analyse the codebase, reproduce the issue,
edit the source, verify the fix, locate up to three acceptance tests, run
those test files explicitly, treat failing tests as blocking and never edit a
test to make it pass, run the affected package suite once, and test edge
cases (reporting the conservative measured number when the task states a
threshold).

- `composeSystemPrompt` appends the section after the git/environment
  snapshot and before caller-supplied `--system` text, so it is the last
  guidance the model reads before the task.
- `dirgha verify` appends the same section to its system prompt.
- Default on. `DIRGHA_DISABLE_WORKFLOW_PROMPT=1` omits the section;
  `composeSystemPrompt({ workflowPrompt: false })` omits it for one caller.
- The text is guidance, not a security claim. The acceptance gate and signed
  receipts decide whether work is verified.

## Verify acceptance evidence

`src/verify/evidence.ts` defines two schemas:

- `dirgha.verify-attempt/1` — one attempt: 1-based attempt index, session id,
  agent stop reason and `agentOk`, the acceptance command, `acceptExit`
  (null when the command could not run), `ran`, `timedOut`, `durationMs`,
  `stdoutDigest`/`stderrDigest` (`sha256:<hex>`), bounded stdout/stderr
  excerpts (400 characters, head and tail kept), `passed`, `verdict`
  (`passed | failed | not_run`), and an optional spawn `error`.
- `dirgha.verify-evidence/1` — the run: goal, acceptance command, cwd, every
  attempt, `outcome` (`passed | failed`), `verified`, `verifiedBy` (attempt,
  exit code 0, duration) and, when not verified, a `reason`
  (`no_attempts`, `acceptance_command_did_not_run`,
  `acceptance_command_timed_out`, `acceptance_command_failed`).

`verified` is true only when an acceptance attempt actually ran to
completion and exited 0. A clean agent stop, a command that could not spawn,
or a timed-out command is never verified — "no finding" is never "verified".

### Receipt and audit

- Receipt kind `verify.attempt` is registered in `src/receipts/kinds.ts` and
  its Rust mirror `crates/dirgha-core/src/receipt_kind.rs`; the payload
  marker is `source_schema: "dirgha.verify-evidence/1"`, and the shared
  kind-binding corpus carries a vector for it.
- When a local Dirgha ID signing key exists (`loadGuardSigner`), `dirgha
  verify` signs the evidence as a canonical `dirgha.receipt/v1` receipt and
  includes it in the JSON result as `receipt`. Without a key the evidence is
  still recorded and `receipt` is omitted; a signing failure is reported as
  `receiptError` rather than silently dropped.
- Every attempt appends an audit entry (`kind: "verify_attempt"`) with the
  command, exit, run/timeout state, duration, verdict and output digests; the
  final outcome appends `kind: "verify_evidence"` with the evidence verdict
  and receipt when signed.
- The acceptance command runs in its own process group on POSIX so a timeout
  stops the whole command tree; the corrective turn fed back to the model
  includes the exact command, exit code and bounded stdout/stderr.

## Honest limits

- The evidence records what the acceptance command did; it does not judge
  whether the command is a sufficient test of the goal. That is the
  independent audit work.
- The acceptance command remains developer-supplied and runs under the
  headless policy and workspace scope of the verify command.
