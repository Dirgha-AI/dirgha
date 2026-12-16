/**
 * Science run inspector transport (dirgha-M37; evidence viewer dirgha-M39).
 *
 * The panel reads a user-picked runs folder through four Tauri commands
 * (`science_runs_list`, `science_runs_detail`, `science_runs_evidence`,
 * `science_cli`). Those commands own the confinement: every path resolves
 * under the picked root, detail opens only `manifest.json` / `receipt.json` /
 * `events.jsonl`, evidence opens only the fixed five names under
 * `<run>/evidence/`, and the process runner accepts only
 * `science verify <absolute run>` and `science problems list` (see
 * `desktop/src-tauri/src/science_runs.rs`).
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

/** Presence of one fixed evidence file. Never colour-only in the UI. */
export type ScienceEvidenceStatus =
  | "present"
  | "absent"
  | "malformed"
  | "escaped";

/**
 * One fixed file under `<run>/evidence/`. `json` is the file exactly as
 * recorded; `error` names the `SCIENCE_*` refusal for `malformed`/`escaped`.
 */
export interface ScienceEvidenceFile {
  file: string;
  status: ScienceEvidenceStatus;
  json?: unknown;
  error?: string;
}

/**
 * `dirStatus` separates "no evidence folder" from "folder present, file
 * missing". `escaped` means the evidence path resolved outside the run dir.
 */
export interface ScienceEvidence {
  dirStatus: "present" | "absent" | "escaped";
  files: ScienceEvidenceFile[];
}

/** One assumption row from a VeriQ-style evidence pack. */
export interface EvidenceAssumption {
  name: string;
  value: string;
  source: string | null;
  sensitivity: string | null;
}

/** One claim plus the evidence sections it cites. */
export interface EvidenceClaim {
  text: string;
  refs: string[];
}

/**
 * The recognised subset of an external evidence pack. Only fields the
 * science-kit writer actually emits are lifted; everything else stays in the
 * labelled raw-JSON view rather than being guessed into a shape.
 */
export interface EvidencePackView {
  taskId: string | null;
  assumptions: EvidenceAssumption[];
  limitations: string[];
  claims: EvidenceClaim[];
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
  readEvidence(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceEvidence>;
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

/* ----------------------------- evidence parsing -------------------------- */

const EVIDENCE_STATUSES: readonly ScienceEvidenceStatus[] = [
  "present",
  "absent",
  "malformed",
  "escaped",
];

const EVIDENCE_DIR_STATUSES: readonly ScienceEvidence["dirStatus"][] = [
  "present",
  "absent",
  "escaped",
];

/**
 * Strict bridge-envelope parser (the shape our Rust command returns). The
 * *contents* of `json` stay `unknown`: an unrecognised pack is rendered as
 * labelled raw JSON by the panel, never rejected here.
 */
export function parseEvidence(value: unknown): ScienceEvidence {
  if (!isRecord(value)) malformed("the evidence answer", "must be an object");
  const dirStatus = value["dirStatus"];
  if (
    typeof dirStatus !== "string" ||
    !EVIDENCE_DIR_STATUSES.includes(dirStatus as ScienceEvidence["dirStatus"])
  ) {
    malformed(
      "evidence.dirStatus",
      "must be present, absent or escaped",
    );
  }
  const files = value["files"];
  if (!Array.isArray(files)) malformed("evidence.files", "must be an array");
  return {
    dirStatus: dirStatus as ScienceEvidence["dirStatus"],
    files: files.map((row, index) => {
      const path = `evidence.files[${index}]`;
      if (!isRecord(row)) malformed(path, "must be an object");
      const file = stringField(row, "file", `${path}.file`);
      const rawStatus = row["status"];
      if (
        typeof rawStatus !== "string" ||
        !EVIDENCE_STATUSES.includes(rawStatus as ScienceEvidenceStatus)
      ) {
        malformed(
          `${path}.status`,
          "must be present, absent, malformed or escaped",
        );
      }
      const status = rawStatus as ScienceEvidenceStatus;
      if (status === "present") {
        if (!("json" in row)) malformed(`${path}.json`, "is required");
        return { file, status, json: row["json"] };
      }
      if (status === "absent") {
        return { file, status };
      }
      const error = row["error"];
      if (typeof error !== "string" || error.length === 0) {
        malformed(`${path}.error`, "is required for a refused file");
      }
      return { file, status, error };
    }),
  };
}

function displayText(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  return null;
}

function rawText(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function rangeText(value: unknown): string | null {
  if (Array.isArray(value)) {
    const parts = value.map(displayText);
    if (parts.every((part): part is string => part !== null)) {
      return `[${parts.join(", ")}]`;
    }
  }
  return displayText(value);
}

/**
 * Recognise the external evidence pack the science-kit writes
 * (`science_kit/evidence.py`, `evidence.json`). Returns `null` when none of
 * `assumptions` / `limitations` / `claims` is an array, so the panel can show
 * the labelled raw JSON instead of fabricating a schema.
 */
export function parseEvidencePack(value: unknown): EvidencePackView | null {
  if (!isRecord(value)) return null;
  const fields = ["assumptions", "limitations", "claims"];
  if (!fields.some((field) => Array.isArray(value[field]))) return null;

  const assumptions = Array.isArray(value["assumptions"])
    ? value["assumptions"].map((item): EvidenceAssumption => {
        if (!isRecord(item)) {
          return {
            name: "(unreadable assumption)",
            value: rawText(item),
            source: null,
            sensitivity: null,
          };
        }
        return {
          name: displayText(item["name"]) ?? "(unnamed assumption)",
          value: displayText(item["value"]) ?? rawText(item["value"]),
          source: displayText(item["source"]),
          sensitivity: rangeText(item["sensitivity"]),
        };
      })
    : [];

  const limitations = Array.isArray(value["limitations"])
    ? value["limitations"].map((item) => displayText(item) ?? rawText(item))
    : [];

  const claims = Array.isArray(value["claims"])
    ? value["claims"].map((item): EvidenceClaim => {
        if (!isRecord(item)) {
          return { text: rawText(item), refs: [] };
        }
        const refsRaw = item["evidence_refs"];
        const refs = Array.isArray(refsRaw)
          ? refsRaw.map((ref) => displayText(ref) ?? rawText(ref))
          : [];
        return {
          text: displayText(item["text"]) ?? rawText(item["text"]),
          refs,
        };
      })
    : [];

  return {
    taskId: displayText(value["task_id"]),
    assumptions,
    limitations,
    claims,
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

  async readEvidence(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceEvidence> {
    return parseEvidence(
      await this.call("science_runs_evidence", {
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
