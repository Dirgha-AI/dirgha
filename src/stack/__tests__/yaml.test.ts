/**
 * Tests for the narrow YAML subset used by stack manifests and registries.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { parseStackYaml } from "../yaml.js";

describe("stack YAML parser", () => {
  it("parses nested mappings, sequences of mappings, inline arrays and comments", () => {
    const document = parseStackYaml(`
stack: dirgha/1
profile: team
modules:
  lokahi:
    version: 1.4.0
    api: 1
services:
  control-plane:
    command: [node, packages/control-plane/src/server.ts]
    env:
      PORT: "4100"
      URL: http://127.0.0.1:4100/api/health # comment
    health:
      type: http
      url: http://127.0.0.1:4100/api/health
registry:
  - name: lokahi
    version: 1.4.0
    capabilities: [policy.evaluate, evidence.decision]
  - name: arniko
    version: 0.3.0
`);
    expect(document).toEqual({
      stack: "dirgha/1",
      profile: "team",
      modules: { lokahi: { version: "1.4.0", api: 1 } },
      services: {
        "control-plane": {
          command: ["node", "packages/control-plane/src/server.ts"],
          env: { PORT: "4100", URL: "http://127.0.0.1:4100/api/health" },
          health: { type: "http", url: "http://127.0.0.1:4100/api/health" },
        },
      },
      registry: [
        { name: "lokahi", version: "1.4.0", capabilities: ["policy.evaluate", "evidence.decision"] },
        { name: "arniko", version: "0.3.0" },
      ],
    });
  });

  it("supports quoted scalars, nested arrays and null values", () => {
    expect(parseStackYaml(`
single: 'it''s fine'
double: "line\\nfeed"
matrix: [[1, 2], [3, 4]]
empty:
disabled: null
`)).toEqual({
      single: "it's fine",
      double: "line\nfeed",
      matrix: [[1, 2], [3, 4]],
      empty: null,
      disabled: null,
    });
  });

  it("rejects duplicate keys and unsupported YAML constructs", () => {
    expect(() => parseStackYaml("a: 1\na: 2\n")).toThrow(/duplicate key/);
    expect(() => parseStackYaml("a: &anchor value\n")).toThrow(/unsupported YAML/);
    expect(() => parseStackYaml("a: |\n  block\n")).toThrow(/unsupported YAML/);
    expect(() => parseStackYaml("a: {b: c}\n")).toThrow(/unsupported YAML/);
    expect(() => parseStackYaml("a: 1\n---\nb: 2\n")).toThrow(/multiple YAML documents/);
    expect(() => parseStackYaml("a:\n\tb: 1\n")).toThrow(/contains a tab/);
  });
});
