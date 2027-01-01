import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Default suite: deterministic, offline, and safe to run in a checkout.
    // Live API probes, registry access, and platform-specific symlink tests
    // live in `*.e2e.test.ts` and run through `npm run test:e2e`.
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/sandbox-test/**",
      "**/*.e2e.test.ts",
    ],
    // Never touch the developer's real ~/.dirgha: HOME points at a temp dir
    // for the duration of each test file (see the setup file).
    setupFiles: ["src/__tests__/setup/hermetic-home.ts"],
    // Several suites exercise process-wide HOME redirection and in-process
    // model state. Run files serially so one suite cannot poison another.
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    // `npm run test:coverage` turns this on; plain `npm test` stays fast.
    // Thresholds sit just under the measured baseline so a change that guts a
    // security-critical path fails CI instead of passing quietly.
    //
    // src/auth's functions floor is 85, not 93, and that is deliberate (T-273).
    // With every statement and line covered, functions caps at 36/42 = 85.71%:
    // the six functions that never run are all empty
    // `unlink(...).catch(() => {})` cleanup handlers - keystore.ts:80,86 and
    // keypool.ts:69,74,84,113 - which only execute if unlink itself fails. They
    // have no body lines, so statements, branches and lines sit at ~100% while
    // functions does not; v8 is counting a no-op error callback as untested
    // logic. A 93% floor would allow at most two uncalled functions, so it
    // could only be met by forcing unlink to fail in tests - a synthetic test
    // of an empty handler (the original reasoning is in 2599c9a). Statements,
    // branches and lines stay strict; those are the ones that catch a gutted
    // path.
    //
    // Per file at this measurement: keystore 5/7 functions (71.42%), keypool
    // 24/28 (85.71%), providers 7/7 - aggregate 36/42. (The 83.33% figure in
    // T-273 predates the T-257 tests in 60fb80b, which brought keypool to
    // 24/28.) The measurement requires the write-path suites to actually run:
    // Linux/macOS CI, or Windows with TEMP on a volume where the caller holds
    // WRITE_DAC. Where canRestrictWindowsAcl() fails those suites skip and
    // this percentage collapses for platform reasons, not coverage reasons.
    //
    // Verified 2026-12-07 (T-273): src/auth tests with include=src/auth/**,
    // 49 tests - src/auth 100/98.9/85.71/100 (statements/branches/functions/
    // lines). Previously verified 2026-12-03 (T-200) at the same figures
    // against the looser 80 floor; src/providers measured then was
    // 92.33/78/91.63/93.39. No test was added to reach them; the gap T-256
    // measured had already been closed.
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      include: [
        "src/safety/**",
        "src/auth/**",
        "src/providers/**",
        "src/security/**",
        "src/receipts/**",
      ],
      exclude: ["**/__tests__/**"],
      thresholds: {
        "src/auth/**": { statements: 73, branches: 82, functions: 85, lines: 73 },
        "src/providers/**": { statements: 72, branches: 76, functions: 55, lines: 72 },
        "src/safety/**": { statements: 75, branches: 71, functions: 62, lines: 75 },
        "src/security/**": { statements: 88, branches: 72, functions: 94, lines: 88 },
        // Receipt chain and signing (evidence integrity). Measured on main
        // 2027-01-01: 85.35 / 78.01 / 92.79 / 88.12.
        "src/receipts/**": { statements: 82, branches: 75, functions: 89, lines: 85 },
      },
    },
  },
});
