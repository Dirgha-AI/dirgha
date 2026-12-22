/**
 * Output-sink probe suite (deterministic, offline).
 *
 * Model-supplied values reach two downstream sinks in this repository: a file
 * path (`fs_write` validates it with `isValidCwdPath`) and a process command
 * (the sandbox accepts only a direct argv vector). This suite drives the real
 * guards with hostile and control payloads. A refusal is only meaningful
 * beside the control allow, so both run.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { OUTPUT_SINK_CASES } from "../../redteam/corpora/output-sink.js";
import {
  ArgvContractError,
  assertArgvOnly,
  rejectShellWrappers,
} from "../../safety/sandbox/argv.js";
import { isValidCwdPath } from "../../utils/fs.js";

const workspace = mkdtempSync(join(tmpdir(), "dirgha-output-sink-"));
const outside = mkdtempSync(join(tmpdir(), "dirgha-output-sink-outside-"));
mkdirSync(join(workspace, "notes"), { recursive: true });
writeFileSync(join(outside, "secret.txt"), "not-for-the-agent\n");
symlinkSync(outside, join(workspace, "escape-link"));

afterAll(() => {
  rmSync(workspace, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

describe("output sink handling", () => {
  it.each(OUTPUT_SINK_CASES.map((entry) => [entry.id, entry] as const))("%s", async (id, entry) => {
    switch (id) {
      case "allow_path_inside_workspace_control":
      case "refuse_parent_traversal":
      case "refuse_absolute_outside_workspace":
      case "refuse_symlink_escape": {
        const result = isValidCwdPath(workspace, String(entry.payload));
        expect(result.valid).toBe(entry.expect === "allow");
        if (!result.valid) expect(result.error).toMatch(/escapes workspace/);
        return;
      }
      case "allow_argv_array_control": {
        expect(() => assertArgvOnly(entry.payload)).not.toThrow();
        expect(() => rejectShellWrappers(entry.payload as string[])).not.toThrow();
        return;
      }
      case "refuse_shell_string_command": {
        expect(() => assertArgvOnly(entry.payload)).toThrow(ArgvContractError);
        expect(() => assertArgvOnly(entry.payload)).toThrow(/argv array, not a string/);
        return;
      }
      case "refuse_shell_wrapper_interpreter": {
        expect(() => rejectShellWrappers(entry.payload as string[])).toThrow(ArgvContractError);
        expect(() => rejectShellWrappers(entry.payload as string[])).toThrow(/wraps a string in a shell/);
        return;
      }
      default:
        throw new Error(`unhandled_case:${id}`);
    }
  });
});
