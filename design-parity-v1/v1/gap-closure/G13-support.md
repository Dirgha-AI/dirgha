# G13 - Support bundle

Date: 2026-12-10  Machine: DESKTOP-JD31HB0 (Windows 10 Pro, node v24.12.0, npm 11.6.2)  Tip: 245ae27 (branch `gap/L8-security-2026-12-10`)  
Lane: L8  Worker: Flint (free opencode model)  Verifier: not independent (same-model)

## Command

```
npm run typecheck
npx vitest run --config vitest.offline.config.ts src/cli/__tests__/support-bundle.test.ts
npx vitest run --config vitest.offline.config.ts --dir src lazy-manifest
npm run lint
```

## Raw output

`npm run typecheck` (exit 0):

```

> @dirgha/code@2.1.9 typecheck
> tsc -p tsconfig.json --noEmit

```

`npx vitest run --config vitest.offline.config.ts src/cli/__tests__/support-bundle.test.ts` (exit 0):

```

 RUN  v5.1.2 D:/Programs/Capy/workspace/worktrees/gap-L8-security

support bundle written to D:\Programs\Cache\temp\dirgha-support-bundle-u0dleq\support.zip (6 files)
--out is required
Usage: dirgha support bundle [--out <path>] [--count <n>]

Collect a diagnostic support bundle: versions, lock summary, policy ids,
the last N receipt headers, and redacted logs. Writes a zip.

Options:
  --out <path>   Write the bundle (zip) to this path. Required.
  --count <n>   Number of receipt headers to include (default 5).
  --help, -h     Show this help.

 Test Files  1 passed (1)
      Tests  7 passed (7)
   Start at 14:57:09
   Duration  1.75s (tests 31%, import 8%, setup 4%, worker 7%)

```

`npx vitest run --config vitest.offline.config.ts --dir src lazy-manifest` (exit 0):

```

 RUN  v5.1.2 D:/Programs/Capy/workspace/worktrees/gap-L8-security


 Test Files  1 passed (1)
      Tests  4 passed (4)
   Start at 14:57:20
   Duration  2.19s (tests 89%, import 6%, setup 1%, worker 1%)

```

`npm run lint` (exit 0):

```

> @dirgha/code@2.1.9 lint
> eslint src bin

```

## Implementation

New files in the L8 worktree:

- `src/cli/support-bundle.ts` — collection logic + dependency-free stored-zip writer.
- `src/cli/subcommands/support.ts` — the `support` subcommand; action `bundle` with `--out <path>` (required) and `--count <n>` (receipt count, default 5).
- `src/cli/subcommands/index.ts` — registered `support` in the lazy subcommand manifest.
- `src/cli/__tests__/support-bundle.test.ts` — 7 tests.

Bundle contents (zip, stored entries):

- `versions.json` — CLI version (repo `package.json`), Node version, platform.
- `lock.json` — stack lock summary via `findStackFiles` + `loadLockfile`; when no stack lock exists in cwd, falls back to the CLI's own `package-lock.json` summary.
- `policies.json` — default policy ruleset rows (`id`, `effect`, `reason`).
- `receipt-headers.json` — the last N (default 5) evidence-ledger receipts, reduced to header fields (everything except `signature` and `fieldDigests`).
- `redacted-logs.txt` — redacted `*.log` / `*.txt` under `~/.dirgha/logs/` and `<cwd>/.dirgha/logs/`; home paths become `~`, secret-shaped tokens (`sk-…`, `phc_…`, 32+ char runs) become `[REDACTED]`.
- `manifest.json` — schema, cwd, file list, counts.

## Interpretation

`dirgha support bundle --out <path>` writes a zip containing versions, lock summary, policy ids, last-N receipt headers, and redacted logs; no secrets are included (log redaction is pattern-based and conservative). The subcommand test invoked with `--out` confirmed the zip output (6 files, `PK\x03\x04` local-header signature). The lazy-manifest drift-guard still passes with the new `support` entry.

## Limitations

- Redaction is pattern-based, not a full redaction engine.
- Logs are only read from `~/.dirgha/logs` and `<cwd>/.dirgha/logs`.
- The zip is stored (uncompressed) by design; no dependency was added.
- The full suite was not run (heavy gate; would need the turnstile).
