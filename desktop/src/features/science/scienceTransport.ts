/**
 * Science run inspector transport (dirgha-M37).
 *
 * The panel reads a user-picked runs folder through three Tauri commands
 * (`science_runs_list`, `science_runs_detail`, `science_cli`). Those commands
 * own the confinement: every path resolves under the picked root, the detail
 * read opens only `manifest.json` / `receipt.json` / `events.jsonl`, and the
 * process runner accepts only `science verify <absolute run>` and
 * `science problems list` (see `desktop/src-tauri/src/science_runs.rs`).
 *
 * This module is the only seam the panel sees. It shape-checks every answer
 * and turns bridge errors into named values rather than empty lists: a failed
 * read must never look like "no runs here". Tests inject an invoke function,
 * exactly like `confirmAction.test.ts` mocks `@tauri-apps/api/core`.
 *
 * Integrate-first (POLICY.md): no new dependency. Tauri, React and the
 * science-kit CLI are already pinned in this tree; the argv path is built
 * here as one array element per token, never a shell string.
 */

/** Per-run row produced by `science_runs_list`. */
export interface ScienceRunEntry {
  task: string;
  run: string;
  scheme: string | null;
  head: string | null;
  /** A named `SCIENCE_*` code when this row could not be read. */
  error: string | null;
}

export interface ScienceEvent {
  seq: number;
  type: string;
  payload: unknown;
}

export interface ScienceRunDetail {
  manifest: Record<string, unknown>;
  receipt: Record<string, unknown>;
  events: ScienceEvent[];
}

/** The verdict `science verify` prints, plus the process exit code. */
export interface ScienceVerifyResult {
  ok: boolean;
  errors: string[];
  headHash: string | null;
}

export interface ScienceCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** The panel's whole backend surface. Everything else is presentation. */
export interface ScienceTransport {
  listRuns(root: string): Promise<ScienceRunEntry[]>;
  readRun(root: string, task: string, run: string): Promise<ScienceRunDetail>;
  verifyRun(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceVerifyResult>;
}

/**
 * A refusal from the Rust bridge or from this transport. `code` is the named
 * value the panel renders verbatim (for example `SCIENCE_PATH_ESCAPE`).
 */
export class ScienceBridgeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly data: unknown = undefined,
  ) {
    super(message);
    this.name = "ScienceBridgeError";
  }
}

/** The command answered, but not in the shape the contract requires. */
export class ScienceMalformedOutputError extends Error {
  readonly code = "SCIENCE_MALFORMED_OUTPUT";
  constructor(readonly detail: string) {
    super(`the science bridge answer could not be read: ${detail}`);
    this.name = "ScienceMalformedOutputError";
  }
}

/** `dirgha science verify` ran but printed no usable report. */
export class ScienceCliExitedError extends Error {
  readonly code = "SCIENCE_CLI_EXITED";
  constructor(
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(
      stderr
        ? `science verify exited ${exitCode}: ${stderr}`
        : `science verify exited ${exitCode} with no message`,
    );
    this.name = "ScienceCliExitedError";
  }
}

/** One sentence for the panel: named code first, then the detail. */
export function scienceErrorText(error: unknown): string {
  if (error instanceof ScienceBridgeError) {
    return `${error.code}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

export function normalizeScienceError(error: unknown): ScienceBridgeError {
  if (error instanceof ScienceBridgeError) return error;
  if (typeof error === "object" && error !== null) {
    const candidate = error as {
      code?: unknown;
      message?: unknown;
      retryable?: unknown;
      data?: unknown;
    };
    if (
      typeof candidate.code === "string" &&
      typeof candidate.message === "string"
    ) {
      return new ScienceBridgeError(
        candidate.code,
        candidate.message,
        candidate.retryable === true,
        candidate.data,
      );
    }
    if (typeof candidate.message === "string") {
      return new ScienceBridgeError(
        "SCIENCE_BRIDGE_FAILED",
        candidate.message,
        candidate.retryable === true,
        candidate.data,
      );
    }
  }
  return new ScienceBridgeError(
    "SCIENCE_BRIDGE_FAILED",
    error instanceof Error ? error.message : String(error),
  );
}

/* ------------------------------ argv shapes ------------------------------ */

/** Join `<root>/<task>/<run>` without a platform path library. */
export function joinRunPath(root: string, task: string, run: string): string {
  const base = root.replace(/[\\/]+$/, "");
  return `${base}/${task}/${run}`;
}

/** The exact argv the verify runner is allowed to spawn. */
export function verifyArgv(root: string, task: string, run: string): string[] {
  return ["science", "verify", joinRunPath(root, task, run)];
}

/* --------------------------------- parsing ------------------------------- */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function malformed(path: string, expected: string): never {
  throw new ScienceMalformedOutputError(`${path} ${expected}`);
}

function stringField(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string {
  const value = record[key];
  if (typeof value !== "string") malformed(path, "must be a string");
  return value;
}

function nullableStringField(
  record: Record<string, unknown>,
  key: string,
  path: string,
): string | null {
  const value = record[key];
  if (value === null) return null;
  if (typeof value !== "string") malformed(path, "must be a string or null");
  return value;
}

function recordField(
  record: Record<string, unknown>,
  key: string,
  path: string,
): Record<string, unknown> {
  const value = record[key];
  if (!isRecord(value)) malformed(path, "must be an object");
  return value;
}

function finiteNumberField(
  record: Record<string, unknown>,
  key: string,
  path: string,
): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    malformed(path, "must be a finite number");
  }
  return value;
}

/** Strict list shape: every row carries all five fields. */
export function parseRunList(value: unknown): ScienceRunEntry[] {
  if (!Array.isArray(value)) malformed("the runs list", "must be an array");
  return value.map((entry, index) => {
    const path = `runs[${index}]`;
    if (!isRecord(entry)) malformed(path, "must be an object");
    return {
      task: stringField(entry, "task", `${path}.task`),
      run: stringField(entry, "run", `${path}.run`),
      scheme: nullableStringField(entry, "scheme", `${path}.scheme`),
      head: nullableStringField(entry, "head", `${path}.head`),
      error: nullableStringField(entry, "error", `${path}.error`),
    };
  });
}

export function parseRunDetail(value: unknown): ScienceRunDetail {
  if (!isRecord(value)) malformed("the run detail", "must be an object");
  const events = value["events"];
  if (!Array.isArray(events)) malformed("detail.events", "must be an array");
  return {
    manifest: recordField(value, "manifest", "detail.manifest"),
    receipt: recordField(value, "receipt", "detail.receipt"),
    events: events.map((event, index) => {
      const path = `detail.events[${index}]`;
      if (!isRecord(event)) malformed(path, "must be an object");
      const payload = event["payload"];
      if (payload === undefined) malformed(`${path}.payload`, "is required");
      return {
        seq: finiteNumberField(event, "seq", `${path}.seq`),
        type: stringField(event, "type", `${path}.type`),
        payload,
      };
    }),
  };
}

/** `science verify` prints `{ok, errors, head_hash}` on stdout. */
export function parseVerifyJson(text: string): ScienceVerifyResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ScienceMalformedOutputError(
      `verify output is not JSON (${error instanceof Error ? error.message : String(error)}); first bytes: ${JSON.stringify(text.slice(0, 80))}`,
    );
  }
  if (!isRecord(parsed)) malformed("verify output", "must be a JSON object");
  const ok = parsed["ok"];
  if (typeof ok !== "boolean") malformed("verify.ok", "must be a boolean");
  const errors = parsed["errors"];
  if (!Array.isArray(errors) || errors.some((item) => typeof item !== "string")) {
    malformed("verify.errors", "must be an array of strings");
  }
  // The CLI writes snake_case; accept camelCase too so a future bridge rename
  // does not silently hide the head.
  const head = parsed["head_hash"] ?? parsed["headHash"];
  if (head !== null && head !== undefined && typeof head !== "string") {
    malformed("verify.head_hash", "must be a string or null");
  }
  return {
    ok,
    errors: errors as string[],
    headHash: typeof head === "string" ? head : null,
  };
}

function parseCliResult(value: unknown): ScienceCliResult {
  if (!isRecord(value)) malformed("the CLI result", "must be an object");
  return {
    exitCode: finiteNumberField(value, "exitCode", "cli.exitCode"),
    stdout: stringField(value, "stdout", "cli.stdout"),
    stderr: stringField(value, "stderr", "cli.stderr"),
  };
}

function requireName(label: string, value: string): string {
  const name = String(value ?? "").trim();
  if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
    throw new ScienceBridgeError(
      "SCIENCE_INVALID_COMPONENT",
      `${label} must be a single run name; got ${JSON.stringify(value)}`,
    );
  }
  return name;
}

/* -------------------------------- transport ------------------------------ */

/** `(command, args) => invoke(command, args)` from `@tauri-apps/api/core`. */
export type ScienceInvoke = (
  command: string,
  args?: Record<string, unknown>,
) => Promise<unknown>;

export class InvokeScienceTransport implements ScienceTransport {
  constructor(private readonly invoke: ScienceInvoke) {}

  private async call(
    command: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    try {
      return await this.invoke(command, args);
    } catch (error) {
      throw normalizeScienceError(error);
    }
  }

  async listRuns(root: string): Promise<ScienceRunEntry[]> {
    return parseRunList(await this.call("science_runs_list", { root }));
  }

  async readRun(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceRunDetail> {
    return parseRunDetail(
      await this.call("science_runs_detail", {
        root,
        task: requireName("task", task),
        run: requireName("run", run),
      }),
    );
  }

  async verifyRun(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceVerifyResult> {
    const argv = verifyArgv(
      root,
      requireName("task", task),
      requireName("run", run),
    );
    const result = parseCliResult(await this.call("science_cli", { root, argv }));
    let report: ScienceVerifyResult | null = null;
    try {
      report = parseVerifyJson(result.stdout);
    } catch {
      report = null;
    }
    if (report) return report;
    if (result.exitCode !== 0) {
      throw new ScienceCliExitedError(result.exitCode, result.stderr.trim().slice(0, 500));
    }
    return parseVerifyJson(result.stdout);
  }
}

const hasTauriHost = (): boolean =>
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** The transport the desktop app uses when no fixture transport is injected. */
export function createDesktopScienceTransport(): ScienceTransport {
  return new InvokeScienceTransport(async (command, args) => {
    if (!hasTauriHost()) {
      throw new ScienceBridgeError(
        "SCIENCE_DESKTOP_ONLY",
        "the science inspector reads local run folders, which a browser page cannot open; open it in the desktop app",
      );
    }
    // Dynamic import: the web bundle still loads this module, and the Tauri
    // API is only touched on a desktop host.
    const { invoke } = await import("@tauri-apps/api/core");
    return invoke(command, args);
  });
}
