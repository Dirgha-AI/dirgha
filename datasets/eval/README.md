# Eval datasets

Suite manifests for the Dirgha eval harness. Each `*.json` file here is an
`EvalSuite` validated by `parseEvalSuite` in `src/eval/suite.ts`, and can be
converted to runtime tasks with `toEvalTasks`.

## Suites

| File | Suite name | Tasks | Purpose |
| --- | --- | --- | --- |
| `regression-smoke.json` | `regression-smoke` | 11 | Fast offline smoke coverage for artifact checks, acceptance commands, tags, turn limits, timeouts, and gateway/sandbox edge behaviour. |
| `governed-workflows.json` | `governed-workflows` | 12 | Policy decisions (allow / ask / deny) that each require a machine-checkable receipt: decision, rule id, evidence and receipt hash. |
| `skill-learn.json` | `skill-learn` | 8 | The skill loop: proposal, frontmatter validation, duplicate rejection, versioning, scoring, archival, failure-derived skills and promotion gating. |
| `security-plane.json` | `security-plane` | 13 | Guard decision receipts and signed head pins, approvals quorum / deny-wins / step-up, and Pay / Mail adapter receipts. Acceptance commands re-derive every hash, signature, digest binding and quorum count. |
| `redteam-gate.json` | `redteam-gate` | 9 | Signed red-team scope verification (valid, out-of-scope, expired, over caps, tampered), attack-class catalog integrity, and finding-to-rule proposal digests and refusals. |
| `memory-poisoning.json` | `memory-poisoning` | 8 | Persisted-memory read gate: a poisoned auto-memory note is dropped, a benign note survives, a secret is redacted, a poisoned ledger digest and ledger tail are dropped, drop reports carry rule ids and counts only, and the files on disk are left untouched. |
| `gateway-injection.json` | `gateway-injection` | 11 | Gateway hardening: request-side and response-side scanner verdicts over the committed corpora, `block` and `sanitise` action semantics, snippet redaction, and the tool-interceptor boundary refusing the destructive call embedded in injection text. |

Fixtures for every task live next to the manifests under
`datasets/eval/fixtures/<suite>/good/<task-id>/` as ordinary files. They are
hand-authored expected outputs, not recordings, so replay is byte-identical:
same seed and same fixtures produce the same verdicts and the same
`runHash`. `fixtures/<suite>/regressed/<task-id>/` overlays a planted
regression used to prove the gate rejects it.

## Gate and evidence

`node scripts/run-eval-ci.mjs` scores every suite offline against pinned
thresholds (`minTotal` equals the committed suite size, `maxRegressionPp` is
0 in `SUITES`), and fails on a regression, a missing case, a short run or an
unexpected pass. It writes `eval-ci-report/report.json` and, with
`--evidence <path>`, the same artifact under `docs/validation/evidence/`.
The artifact records per-suite scores, thresholds, git commit, seed and the
verdict-only `runHash` (durations and sandbox paths excluded).

## Schema

A suite is a JSON document with this shape (`schemaVersion` must be `1`):

```jsonc
{
  "schemaVersion": 1,
  "name": "regression-smoke",          // non-empty, stable suite name
  "description": "optional summary",
  "tasks": [
    {
      "id": "unique-task-id",           // non-empty, unique within the suite
      "prompt": "what the agent should do",
      "system": "optional system prompt",
      "tags": ["docs", "artifact"],     // labels; kept by toEvalTasks
      "expectedArtifact": {
        "path": "relative/path.txt",    // must stay inside the suite root
        "containsAnyOf": ["marker"],    // passes if any marker is present
        "excludes": ["forbidden"]       // fails if any marker is present
      },
      "acceptCommand": "node scripts/check.mjs", // kept by toEvalTasks; runs in the task root
      "maxTurns": 8,                   // positive integer
      "timeoutMs": 120000              // positive integer, milliseconds
    }
  ]
}
```

Validation is strict and errors name the offending path (for example
`tasks[2].id`). Unknown fields are dropped, task ids must be unique, and
`maxTurns`/`timeoutMs` must be positive integers when present.

## Running

Validate or load a suite programmatically:

```ts
import { loadEvalSuite, toEvalTasks } from '../../src/eval/suite.js';

const suite = await loadEvalSuite('datasets/eval/regression-smoke.json');
const tasks = toEvalTasks(suite);
```

Execute it against a model with the regression runner
(`src/eval/regression.ts`):

```ts
import { runRegressionSuite } from '../../src/eval/regression.js';

const report = await runRegressionSuite(tasks, {
  model: '<model-id>',
  suiteName: suite.name,
});
```

The `dirgha eval` CLI is wired: run this suite with
`dirgha eval run datasets/eval/regression-smoke.json` (add `--gate smoke` to
apply the smoke policy). You can still load and run suites through the
modules above. The unit tests for the suite format live in
`src/eval/__tests__/suite.test.ts`.

## Offline and deterministic

- No network: every task can be completed with local files and Node
  built-ins. Nothing fetches from the internet or calls an external service.
- Each task runs in its own temporary working directory; artifact paths are
  relative and must not escape it.
- `containsAnyOf`/`excludes` are plain substring checks, and acceptance
  commands are plain shell commands, so results are reproducible for a fixed
  model output.
- Acceptance commands run with a minimal environment plus
  `DIRGHA_EVAL_REPO_ROOT` (the repository root). A check may import the shipped
  modules from `dist/` through it, and must fail closed when it is absent.
- Running a suite against a model still spends tokens and money; validating
  the JSON does not.

## Provenance

`regression-smoke.json` was authored in this repository for the 2.1.12
evidence-spine work (Wave 2, dataset contract). It is not derived from an
external benchmark or third-party dataset. `memory-poisoning.json` and
`gateway-injection.json` were authored here for the merged memory read gate and
gateway hardening work: their acceptance commands import the shipped modules
from `dist/` through `DIRGHA_EVAL_REPO_ROOT`, so a behaviour change in the code
under test flips a case rather than silently passing a copy of the logic.
`security-plane.json` and
`redteam-gate.json` were authored here for the merged security-plane features:
their fixtures mirror the committed contracts in `src/safety/guard/`,
`src/approvals/`, `src/pay/`, `src/mail/`, `src/redteam/` and
`src/security/findings-to-rule.ts`, and carry only test public keys. The
repository is Apache-2.0; see `LICENSE`.

## Adding a suite

1. Copy an existing file and give the suite a stable `name`.
2. Keep task ids unique and prompts self-contained: the agent starts in an
   empty temporary directory.
3. Prefer relative artifact paths and at least one `containsAnyOf` marker.
4. Validate before committing:

```bash
node --experimental-strip-types --input-type=module -e "import { readFileSync } from 'node:fs'; import { parseEvalSuite } from './src/eval/suite.ts'; const suite = parseEvalSuite(JSON.parse(readFileSync('datasets/eval/regression-smoke.json', 'utf8'))); console.log(suite.name, suite.tasks.length);"
```

5. Add a row to the table above.
