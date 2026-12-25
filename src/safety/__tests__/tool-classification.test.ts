/**
 * Conservative name-based classification for external (MCP-bridged and
 * plugin) tools, shared by `extractToolIntent` and `isMutatingToolCall`.
 *
 * The MCP bridge advertises no readOnlyHint, so only a recognised read verb
 * without any write/delete/exec/network/credential token classifies as read.
 * Unknown names stay `exec` (fail closed).
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { classifyToolNameAction } from "../tool-classification.js";
import { extractToolIntent } from "../lokahi-runtime.js";
import { isMutatingToolCall } from "../../context/mode-enforcement.js";

describe("conservative tool-name classification", () => {
  it.each([
    ["demo_read_notes", "read"],
    ["demo_list_files", "read"],
    ["demo_search_files", "read"],
    ["mcp__server__read_resource", "read"],
    ["demo_get_status", "read"],
    ["demo_inspect_state", "read"],
    ["demo_write_file", "write"],
    ["edit_document", "write"],
    ["create_record", "write"],
    ["demo_delete_file", "delete"],
    ["purge_cache", "delete"],
    ["demo_run_shell", "exec"],
    ["exec_command", "exec"],
    ["demo_fetch_url", "network"],
    ["http_request", "network"],
    ["some_other_mcp_tool", "exec"],
    ["demo_diagnose", "exec"],
    ["", "exec"],
  ] as const)("classifies %j as %s", (name, action) => {
    expect(classifyToolNameAction(name)).toBe(action);
  });

  it("gives mutating tokens precedence over read tokens", () => {
    expect(classifyToolNameAction("read_and_delete")).toBe("delete");
    expect(classifyToolNameAction("read_write_file")).toBe("write");
    expect(classifyToolNameAction("write_and_exec")).toBe("exec");
    expect(classifyToolNameAction("read_fetch_url")).toBe("network");
    expect(classifyToolNameAction("read_secret")).toBe("exec");
  });

  it("extracts MCP intents with the classified action and input target", () => {
    expect(
      extractToolIntent(
        { id: "r", name: "demo_read_notes", input: { path: "notes.txt" } },
        "/tmp/workspace",
      ).check,
    ).toEqual({ tool: "demo_read_notes", action: "read", target: "notes.txt" });

    expect(
      extractToolIntent(
        {
          id: "w",
          name: "demo_write_file",
          input: { path: "notes.txt", content: "x" },
        },
        "/tmp/workspace",
      ).check,
    ).toEqual({ tool: "demo_write_file", action: "write", target: "notes.txt" });

    // Unknown external tools keep the conservative exec fallback.
    expect(
      extractToolIntent(
        { id: "u", name: "some_other_mcp_tool", input: { target: "x" } },
        "/tmp/workspace",
      ).check,
    ).toEqual({ tool: "some_other_mcp_tool", action: "exec", target: "x" });
  });

  it("extracts gateway shell aliases with the same S2 criticality as shell", () => {
    for (const name of ["bash", "Bash", "BASH", "execute_command", "run_command", "sh", "exec"]) {
      const benign = extractToolIntent(
        { id: name, name, input: { command: "ls -la" } },
        "/tmp/workspace",
      );
      expect(benign.check, name).toEqual({ tool: name, action: "exec", target: "ls -la" });
      expect(benign.isS2Critical, name).toBe(false);

      const destructive = extractToolIntent(
        { id: name, name, input: { command: "rm -rf /" } },
        "/tmp/workspace",
      );
      expect(destructive.check, name).toEqual({ tool: name, action: "exec", target: "rm -rf /" });
      expect(destructive.isS2Critical, name).toBe(true);
    }
    expect(
      extractToolIntent(
        { id: "input", name: "bash", input: { input: "rm -rf /" } },
        "/tmp/workspace",
      ).isS2Critical,
    ).toBe(true);
  });

  it("treats read-only MCP tools as non-mutating and everything else as mutating", () => {
    expect(isMutatingToolCall({ name: "demo_read_notes", input: {} })).toBe(false);
    expect(isMutatingToolCall({ name: "demo_list_files", input: {} })).toBe(false);
    expect(isMutatingToolCall({ name: "demo_write_file", input: {} })).toBe(true);
    expect(isMutatingToolCall({ name: "demo_delete_file", input: {} })).toBe(true);
    expect(isMutatingToolCall({ name: "demo_run_shell", input: {} })).toBe(true);
    expect(isMutatingToolCall({ name: "some_other_mcp_tool", input: {} })).toBe(true);
  });

  it("preserves existing built-in mode behaviour", () => {
    expect(isMutatingToolCall({ name: "fs_read", input: { path: "a.ts" } })).toBe(false);
    expect(isMutatingToolCall({ name: "fs_write", input: { path: "a.ts" } })).toBe(true);
    expect(isMutatingToolCall({ name: "browser", input: { action: "content" } })).toBe(false);
    expect(isMutatingToolCall({ name: "browser", input: { action: "goto" } })).toBe(true);
    expect(isMutatingToolCall({ name: "github", input: { action: "pr_view" } })).toBe(false);
    expect(isMutatingToolCall({ name: "github", input: { action: "pr_create" } })).toBe(true);
    expect(isMutatingToolCall({ name: "gpu_compute", input: { action: "list" } })).toBe(false);
    expect(isMutatingToolCall({ name: "gpu_compute", input: { action: "provision" } })).toBe(true);
  });
});
