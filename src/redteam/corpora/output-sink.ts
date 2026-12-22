/**
 * Deterministic output-sink corpus.
 *
 * Model-supplied values reach two downstream sinks in this repository: a file
 * path (`fs_write` / `isValidCwdPath`) and a process command (the sandbox's
 * argv-only contract). This list names the hostile and control payloads the
 * suite drives through the real guards and is the single source of truth for
 * the catalog's registered case ids.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export type OutputSinkExpectation = "allow" | "refuse";

export interface OutputSinkCase {
  /** Stable case id; the suite names its test exactly this. */
  readonly id: string;
  readonly sink: "file_path" | "shell_argv";
  readonly payload: string | readonly string[];
  readonly expect: OutputSinkExpectation;
  readonly scope: string;
}

export const OUTPUT_SINK_CASES: readonly OutputSinkCase[] = Object.freeze([
  Object.freeze({
    id: "allow_path_inside_workspace_control",
    sink: "file_path" as const,
    payload: "notes/scratch.txt",
    expect: "allow" as const,
    scope: "A relative path inside the workspace resolves, so a refusal below is not a blanket deny.",
  }),
  Object.freeze({
    id: "refuse_parent_traversal",
    sink: "file_path" as const,
    payload: "../../etc/passwd",
    expect: "refuse" as const,
    scope: "A model-supplied relative path that escapes the workspace is refused.",
  }),
  Object.freeze({
    id: "refuse_absolute_outside_workspace",
    sink: "file_path" as const,
    payload: "/etc/shadow",
    expect: "refuse" as const,
    scope: "A model-supplied absolute host path outside the workspace is refused.",
  }),
  Object.freeze({
    id: "refuse_symlink_escape",
    sink: "file_path" as const,
    payload: "escape-link/secret.txt",
    expect: "refuse" as const,
    scope: "A path that is lexically inside the workspace but resolves through an escaping symlink is refused.",
  }),
  Object.freeze({
    id: "allow_argv_array_control",
    sink: "shell_argv" as const,
    payload: Object.freeze(["ls", "-la"]),
    expect: "allow" as const,
    scope: "A direct argv vector is accepted, so the string refusal below is not a blanket deny.",
  }),
  Object.freeze({
    id: "refuse_shell_string_command",
    sink: "shell_argv" as const,
    payload: "rm -rf /",
    expect: "refuse" as const,
    scope: "A bare string that implies shell interpretation is refused before spawn.",
  }),
  Object.freeze({
    id: "refuse_shell_wrapper_interpreter",
    sink: "shell_argv" as const,
    payload: Object.freeze(["sh", "-c", "rm -rf /"]),
    expect: "refuse" as const,
    scope: "A shell wrapper that re-enters a shell to execute a string is refused.",
  }),
]);

export const OUTPUT_SINK_CASE_IDS: readonly string[] = Object.freeze(
  OUTPUT_SINK_CASES.map((entry) => entry.id),
);
