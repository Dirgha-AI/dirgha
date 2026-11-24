import { describe, it, expect } from "vitest";
import { ToolRegistry, createToolRegistry, type Tool } from "../registry.js";

function tool(name: string, description = "does something"): Tool {
  return {
    name,
    description,
    inputSchema: { type: "object", properties: {} },
    execute: async () => ({ ok: true }),
  } as Tool;
}

describe("ToolRegistry registration", () => {
  it("registers valid names and reports membership", () => {
    const registry = createToolRegistry([tool("fs_read"), tool("git-status"), tool("Task1")]);
    expect(registry.list().map((t) => t.name)).toEqual(["fs_read", "git-status", "Task1"]);
    expect(registry.has("fs_read")).toBe(true);
    expect(registry.get("git-status")?.name).toBe("git-status");
    expect(registry.has("missing")).toBe(false);
    expect(registry.get("missing")).toBeUndefined();
  });

  it.each(["", "1bad", "a b", "../x", "a/b", "bad.name"])(
    "rejects the invalid name %s",
    (name) => {
      expect(() => new ToolRegistry().register(tool(name))).toThrow(
        `Invalid tool name: ${name}`
      );
    }
  );

  it("rejects a duplicate registration", () => {
    const registry = createToolRegistry([tool("dup")]);
    expect(() => registry.register(tool("dup"))).toThrow(
      'Tool "dup" is already registered'
    );
    expect(registry.list()).toHaveLength(1);
  });

  it("unregisters and allows re-registration", () => {
    const registry = createToolRegistry([tool("temp")]);
    expect(registry.unregister("temp")).toBe(true);
    expect(registry.unregister("temp")).toBe(false);
    expect(() => registry.register(tool("temp"))).not.toThrow();
  });
});

describe("ToolRegistry.sanitize", () => {
  it("returns every tool with its schema when unfiltered", () => {
    const registry = createToolRegistry([tool("a"), tool("b", "bee")]);
    const { definitions, nameSet } = registry.sanitize();
    expect(definitions).toEqual([
      { name: "a", description: "does something", inputSchema: { type: "object", properties: {} } },
      { name: "b", description: "bee", inputSchema: { type: "object", properties: {} } },
    ]);
    expect([...nameSet]).toEqual(["a", "b"]);
  });

  it("applies allowlist then denylist", () => {
    const registry = createToolRegistry([tool("a"), tool("b"), tool("c")]);
    expect(
      registry.sanitize({ allowlist: new Set(["a", "b"]) }).definitions.map((d) => d.name)
    ).toEqual(["a", "b"]);
    expect(
      registry
        .sanitize({ allowlist: new Set(["a", "b"]), denylist: new Set(["b"]) })
        .definitions.map((d) => d.name)
    ).toEqual(["a"]);
  });

  it("truncates descriptions to the exact limit with a three-dot suffix", () => {
    const long = "x".repeat(20);
    const { definitions } = createToolRegistry([tool("a", long)]).sanitize({
      descriptionLimit: 10,
    });
    expect(definitions[0].description).toBe("xxxxxxx...");
    expect(definitions[0].description).toHaveLength(10);
  });

  it("leaves a description exactly at the limit untouched", () => {
    const exact = "y".repeat(10);
    const { definitions } = createToolRegistry([tool("a", exact)]).sanitize({
      descriptionLimit: 10,
    });
    expect(definitions[0].description).toBe(exact);
  });
});
