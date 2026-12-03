import { defineConfig } from "vitest/config";

// Temporary T-200 verification config: same floors as vitest.offline.config.ts,
// restricted to the two directories under review so the run is fast.
export default defineConfig({
  test: {
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/sandbox-test/**",
      "**/*.e2e.test.ts",
    ],
    setupFiles: ["src/__tests__/setup/hermetic-home.ts"],
    fileParallelism: false,
    testTimeout: 20_000,
    hookTimeout: 20_000,
    include: ["src/auth/**/*.test.ts", "src/providers/**/*.test.ts"],
    coverage: {
      provider: "v8",
      reporter: ["text", "text-summary"],
      include: ["src/auth/**", "src/providers/**"],
      exclude: ["**/__tests__/**"],
      thresholds: {
        "src/auth/**": { statements: 73, branches: 82, functions: 80, lines: 73 },
        "src/providers/**": { statements: 72, branches: 76, functions: 55, lines: 72 },
      },
    },
  },
});
