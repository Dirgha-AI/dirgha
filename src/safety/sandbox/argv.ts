/**
 * Argv-only contract for sandboxed command execution.
 *
 * Every adapter in this directory receives `command: string[]` and must hand
 * it to the OS as an argv vector — never as a single string interpreted by a
 * shell. That is the property that makes a sandbox meaningful: if a command
 * reaches `/bin/sh -c "<user text>"`, the text can chain `&&`, redirect, or
 * expand `$(...)` *inside* the sandbox and the containment profile was the
 * only thing standing between the operator and arbitrary execution.
 *
 * This module is the one place that contract is validated. Adapters call
 * `assertArgvOnly()` before spawning; the container adapter additionally uses
 * `rejectShellWrappers()` because wrapping a command in `sh -c` reintroduces
 * the quoting problem a container is otherwise immune to.
 *
 * The checks are intentionally narrow: they reject the shapes that can only be
 * a shell round-trip, and leave ordinary argv alone. A non-empty string
 * argument is always legal even if it contains spaces — `grep "a b"` is argv,
 * not a shell string.
 */

/** Raised when a command violates the argv-only contract. */
export class ArgvContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ArgvContractError";
  }
}

/** Shell interpreters whose `-c`/`/c`/`-Command` mode re-enables shell parsing. */
const SHELL_BINARIES = new Set([
  "sh",
  "bash",
  "dash",
  "zsh",
  "ksh",
  "fish",
  "csh",
  "tcsh",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
]);

/** Flags that put a shell into "execute this string" mode. */
const SHELL_EXEC_FLAGS = new Set(["-c", "/c", "-command", "-encodedcommand", "-e"]);

function basenameLower(command: string): string {
  const slash = Math.max(command.lastIndexOf("/"), command.lastIndexOf("\\"));
  return (slash >= 0 ? command.slice(slash + 1) : command).toLowerCase();
}

/**
 * Validate that `command` is a non-empty argv vector suitable for a direct
 * `spawn(command[0], command.slice(1))`. Throws `ArgvContractError` otherwise.
 *
 * Rules (each one is a real way a caller could accidentally re-enter a shell):
 *   - must be an array, not a string — a bare string is "run this in a shell";
 *   - must be non-empty with a non-empty program at index 0;
 *   - every element must be a string without a NUL byte (spawn rejects NUL and
 *     a truncated argument is a silent behaviour change).
 */
export function assertArgvOnly(command: unknown): asserts command is string[] {
  if (typeof command === "string") {
    throw new ArgvContractError(
      `Command must be an argv array, not a string (got "${truncate(command)}"). ` +
        `Passing a string implies shell interpretation; pass ["program", ...args].`,
    );
  }
  if (!Array.isArray(command)) {
    throw new ArgvContractError(
      `Command must be a string[] argv vector (got ${typeof command}).`,
    );
  }
  if (command.length === 0) {
    throw new ArgvContractError("Command must contain at least a program name.");
  }
  for (let i = 0; i < command.length; i += 1) {
    const part = command[i];
    if (typeof part !== "string") {
      throw new ArgvContractError(
        `Command element ${i} must be a string (got ${typeof part}).`,
      );
    }
    if (part.includes("\u0000")) {
      throw new ArgvContractError(`Command element ${i} contains a NUL byte.`);
    }
  }
  if ((command[0] ?? "") === "") {
    throw new ArgvContractError("Command program name (index 0) must not be empty.");
  }
}

/**
 * Reject commands that deliberately re-enter a shell via an interpreter flag.
 *
 * Only the shapes that actually execute a string are rejected: `sh -c "..."`,
 * `cmd /c ...`, `powershell -Command ...`. A shell launched with no `-c`
 * (for example `bash script.sh` where the script path is an argv element) is
 * allowed — the file is data, not an interpolated string.
 */
export function rejectShellWrappers(command: readonly string[]): void {
  assertArgvOnly(command);
  const program = basenameLower(command[0] ?? "");
  if (!SHELL_BINARIES.has(program)) return;
  for (let i = 1; i < command.length; i += 1) {
    const flag = (command[i] ?? "").toLowerCase();
    if (SHELL_EXEC_FLAGS.has(flag)) {
      throw new ArgvContractError(
        `Command wraps a string in a shell (${program} ${command[i]} ...). ` +
          `Shell wrappers defeat the sandbox's argv-only guarantee; pass the ` +
          `program and its arguments directly.`,
      );
    }
  }
}

function truncate(value: string, max = 80): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}
