/**
 * Source-level wiring checks for the main CLI governed-module activation.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const mainSource = readFileSync(
  fileURLToPath(new URL("../main.ts", import.meta.url)),
  "utf8",
);

describe("main CLI governed-module wiring", () => {
  it("lazily creates the runtime with CLI cwd, session and package version", () => {
    expect(mainSource).toContain('await import("../modules/runtime.js")');
    expect(mainSource).toMatch(
      /createCliModuleHost\(\{\s*cwd: cwd\(\),\s*sessionId,\s*agentVersion: PKG_VERSION,\s*\}\)/,
    );
  });

  it("passes both governance fields to the executor only when a host exists", () => {
    expect(mainSource).toMatch(
      /\.\.\.\(governedModules\s*\? \{\s*moduleHost: governedModules\.host,\s*actionContextBuilder: governedModules\.actionContextBuilder,\s*\}\s*: \{\}\)/,
    );
  });

  it("flushes evidence and shuts down on success and thrown agent failures while default-off keeps its original await", () => {
    expect(mainSource).toContain("const agentRun = runAgentLoop({");
    expect(mainSource).toContain("await flushEvidenceWrites();");
    expect(mainSource).toMatch(
      /const activeGovernance = governedModules;\s*const result = activeGovernance\s*\? await agentRun\.finally\(async \(\) => \{\s*await flushEvidenceWrites\(\);\s*await activeGovernance\.shutdown\(\);\s*\}\)\s*: await agentRun;/,
    );
  });
});
