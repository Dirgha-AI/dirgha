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
    coverage: {
      provider: "v8",
      reporter: ["text-summary"],
      include: ["src/safety/**", "src/auth/**", "src/providers/**", "src/security/**"],
      exclude: ["**/__tests__/**"],
      thresholds: {
        "src/auth/**": { statements: 73, branches: 82, functions: 93, lines: 73 },
        "src/providers/**": { statements: 72, branches: 76, functions: 55, lines: 72 },
        "src/safety/**": { statements: 75, branches: 71, functions: 62, lines: 75 },
        "src/security/**": { statements: 88, branches: 72, functions: 94, lines: 88 },
      },
    },
  },
});
