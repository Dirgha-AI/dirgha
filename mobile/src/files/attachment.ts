/**
 * Attachment limits and the injectable file pick/read flow.
 *
 * The mobile shell attaches from a plain `<input type="file">` in the PWA or
 * from a native picker supplied by the Capacitor shell. Both sources implement
 * {@link FilePicker}; nothing here imports a native dependency, so the same
 * code runs in the WebView, in a browser, and in tests.
 */

/** Hard cap for one attachment: 20 MiB. */
export const ATTACHMENT_MAX_BYTES = 20 * 1024 * 1024;

/**
 * Types the composer accepts by default. Entries ending in `/*` match a mime
 * family; everything else must match exactly.
 */
export const DEFAULT_ATTACHMENT_TYPES: readonly string[] = [
  "image/*",
  "application/pdf",
  "text/*",
  "application/json",
  "audio/*",
  "video/*",
];

export interface AttachmentFile {
  name: string;
  type: string;
  size: number;
  /** Native content URI when the file came from a Capacitor picker. */
  uri?: string;
  lastModified?: number;
}

export interface AttachmentLimits {
  maxBytes?: number;
  allowedTypes?: readonly string[];
}

export type AttachmentErrorCode =
  | "missing-name"
  | "empty"
  | "too-large"
  | "unsupported-type";

export type AttachmentValidation =
  | { ok: true; file: AttachmentFile }
  | { ok: false; code: AttachmentErrorCode; message: string };

/** Human-readable size for hints and errors. */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown size";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Lowercases a mime type and drops parameters such as `; charset=utf-8`. */
export function normalizeMimeType(type: string | undefined): string {
  if (!type) return "";
  return type.split(";")[0].trim().toLowerCase();
}

export function isAllowedType(
  type: string | undefined,
  allowedTypes: readonly string[] = DEFAULT_ATTACHMENT_TYPES,
): boolean {
  const normalized = normalizeMimeType(type);
  if (!normalized) return false;
  return allowedTypes.some((entry) => {
    const allowed = normalizeMimeType(entry);
    if (!allowed) return false;
    if (allowed.endsWith("/*")) return normalized.startsWith(allowed.slice(0, -1));
    return normalized === allowed;
  });
}

/**
 * Keeps only the final path segment and strips control characters, so a name
 * such as `../../etc/passwd` never reaches the UI or a native write.
 */
export function sanitizeFileName(name: string | undefined): string {
  if (!name) return "";
  const base = name.replace(/\\/g, "/").split("/").pop() ?? "";
  return base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
}

/** Validates a picked file against the 20 MiB cap and the accepted types. */
export function validateAttachment(
  file: AttachmentFile,
  limits: AttachmentLimits = {},
): AttachmentValidation {
  const maxBytes = limits.maxBytes ?? ATTACHMENT_MAX_BYTES;
  const allowedTypes = limits.allowedTypes ?? DEFAULT_ATTACHMENT_TYPES;
  const name = sanitizeFileName(file?.name);
  if (!name) {
    return { ok: false, code: "missing-name", message: "The file has no usable name." };
  }
  const size = Number(file.size);
  if (!Number.isFinite(size) || size < 0) {
    return { ok: false, code: "empty", message: `"${name}" has no readable size.` };
  }
  if (size === 0) {
    return { ok: false, code: "empty", message: `"${name}" is empty.` };
  }
  if (size > maxBytes) {
    return {
      ok: false,
      code: "too-large",
      message: `"${name}" is ${formatBytes(size)}; the limit is ${formatBytes(maxBytes)}.`,
    };
  }
  const type = normalizeMimeType(file.type);
  if (!isAllowedType(type, allowedTypes)) {
    return {
      ok: false,
      code: "unsupported-type",
      message: type
        ? `"${name}" is ${type}; that file type is not supported.`
        : `"${name}" has an unknown file type.`,
    };
  }
  return { ok: true, file: { ...file, name, type, size } };
}

// ---------------------------------------------------------------------------
// Picker / read boundary
// ---------------------------------------------------------------------------

export interface FilePickOptions {
  accept?: string;
  signal?: AbortSignal;
}

export interface AttachmentReadContext {
  signal: AbortSignal;
  onProgress(loaded: number, total?: number): void;
}

export type AttachmentData = ArrayBuffer | Uint8Array | string;

/**
 * Injectable file source. `pick` returns `null` when the user closes the
 * picker without choosing anything; `read` must honour `signal` so a cancelled
 * attach stops reading.
 */
export interface FilePicker {
  pick(options: FilePickOptions): Promise<AttachmentFile | null>;
  read(file: AttachmentFile, context: AttachmentReadContext): Promise<AttachmentData>;
}

function abortError(): Error {
  const error = new Error("The operation was aborted.");
  error.name = "AbortError";
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message
    ? error.message
    : "The file could not be read.";
}

export interface AttachProgress {
  file: AttachmentFile;
  loaded: number;
  total: number;
  /** 0..1, monotonic for one attach. */
  fraction: number;
}

export type AttachResult =
  | { status: "attached"; file: AttachmentFile; data: AttachmentData }
  | { status: "cancelled" }
  | { status: "empty" }
  | { status: "rejected"; code: AttachmentErrorCode; message: string }
  | { status: "failed"; message: string };

export interface AttachOptions extends AttachmentLimits {
  picker: FilePicker;
  accept?: string;
  signal?: AbortSignal;
  onProgress?: (progress: AttachProgress) => void;
}

/**
 * Picks, validates and reads one attachment.
 *
 * Cancellation is cooperative: abort the signal before or during the read and
 * the result is `cancelled`; late picker results and late progress events are
 * ignored. Progress is clamped to the validated size and never decreases.
 */
export async function attachFile(options: AttachOptions): Promise<AttachResult> {
  const { picker, signal } = options;
  if (signal?.aborted) return { status: "cancelled" };

  let picked: AttachmentFile | null;
  try {
    picked = await picker.pick({ accept: options.accept, signal });
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return { status: "cancelled" };
    return { status: "failed", message: messageOf(error) };
  }
  if (signal?.aborted) return { status: "cancelled" };
  if (!picked) return { status: "empty" };

  const validation = validateAttachment(picked, options);
  if (!validation.ok) {
    return { status: "rejected", code: validation.code, message: validation.message };
  }
  const file = validation.file;
  const total = file.size;
  let loaded = 0;
  const emit = (next: number | undefined) => {
    if (signal?.aborted) return;
    const candidate = Number.isFinite(next) && next !== undefined ? (next as number) : 0;
    loaded = Math.max(loaded, Math.min(total, Math.max(0, Math.round(candidate))));
    options.onProgress?.({
      file,
      loaded,
      total,
      fraction: total === 0 ? 1 : loaded / total,
    });
  };
  emit(0);

  try {
    const data = await picker.read(file, {
      signal: signal ?? new AbortController().signal,
      onProgress: (next) => emit(next),
    });
    if (signal?.aborted) return { status: "cancelled" };
    emit(total);
    return { status: "attached", file, data };
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) return { status: "cancelled" };
    return { status: "failed", message: messageOf(error) };
  }
}

// ---------------------------------------------------------------------------
// Browser picker (PWA / WebView)
// ---------------------------------------------------------------------------

export interface FileInputLike {
  type: string;
  accept: string;
  multiple: boolean;
  files: ArrayLike<AttachmentFile> | null;
  click(): void;
  addEventListener(type: "change" | "cancel", listener: () => void): void;
  removeEventListener(type: "change" | "cancel", listener: () => void): void;
}

export interface BrowserFilePickerOptions {
  document?: Pick<Document, "createElement"> | null;
  read?: (file: AttachmentFile, context: AttachmentReadContext) => Promise<AttachmentData>;
}

/**
 * Reads a browser `File`/`Blob` with progress through FileReader. `file` is a
 * real Blob at runtime; the structural {@link AttachmentFile} type is only the
 * metadata contract.
 */
export function readFileWithFileReader(
  file: Blob,
  context: AttachmentReadContext,
): Promise<ArrayBuffer> {
  return new Promise((resolve, reject) => {
    if (typeof FileReader === "undefined") {
      reject(new Error("FileReader is not available."));
      return;
    }
    const reader = new FileReader();
    const cleanup = () => context.signal.removeEventListener("abort", onAbort);
    const onAbort = () => {
      try {
        reader.abort();
      } catch {
        /* abort is best effort */
      }
      cleanup();
      reject(abortError());
    };
    context.signal.addEventListener("abort", onAbort, { once: true });
    reader.onprogress = (event) => {
      if (event.lengthComputable) context.onProgress(event.loaded, event.total);
    };
    reader.onload = () => {
      cleanup();
      resolve(reader.result as ArrayBuffer);
    };
    reader.onerror = () => {
      cleanup();
      reject(reader.error ?? new Error("The file could not be read."));
    };
    reader.onabort = () => {
      cleanup();
      reject(abortError());
    };
    reader.readAsArrayBuffer(file);
  });
}

/** `<input type="file">` picker used by the PWA and the WebView. */
export function createBrowserFilePicker(
  options: BrowserFilePickerOptions = {},
): FilePicker {
  return {
    async pick(pickOptions) {
      const doc =
        options.document ??
        (typeof document !== "undefined" ? document : null);
      if (!doc) throw new Error("A file picker needs a document.");
      const input = doc.createElement("input") as unknown as FileInputLike;
      input.type = "file";
      input.accept = pickOptions.accept ?? "";
      input.multiple = false;
      await new Promise<void>((resolve) => {
        let settled = false;
        const cleanup = () => {
          input.removeEventListener("change", onChange);
          input.removeEventListener("cancel", onCancel);
          pickOptions.signal?.removeEventListener("abort", onAbort);
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve();
        };
        const onChange = () => finish();
        const onCancel = () => finish();
        const onAbort = () => finish();
        input.addEventListener("change", onChange);
        input.addEventListener("cancel", onCancel);
        pickOptions.signal?.addEventListener("abort", onAbort, { once: true });
        input.click();
      });
      if (pickOptions.signal?.aborted) return null;
      const files = input.files;
      return files && files.length > 0 ? files[0] : null;
    },
    read(file, context) {
      if (options.read) return options.read(file, context);
      return readFileWithFileReader(file as unknown as Blob, context);
    },
  };
}

// ---------------------------------------------------------------------------
// Native plugin picker (Capacitor shell)
// ---------------------------------------------------------------------------

export interface FilePickerPluginFile {
  name?: string;
  type?: string;
  size?: number;
  uri?: string;
}

/**
 * Plugin-shaped native picker. The shell supplies the implementation (a small
 * custom plugin around the Android document picker); this module never
 * imports it.
 */
export interface FilePickerPluginLike {
  pickFile(options: { accept?: string }): Promise<FilePickerPluginFile | null>;
  readFile(options: {
    uri: string;
    onProgress?: (event: { loaded: number; total?: number }) => void;
  }): Promise<{ data: string }>;
}

export function createPluginFilePicker(plugin: FilePickerPluginLike): FilePicker {
  return {
    async pick(options) {
      const picked = await plugin.pickFile({ accept: options.accept });
      if (!picked) return null;
      return {
        name: picked.name ?? "",
        type: picked.type ?? "",
        size: picked.size ?? 0,
        uri: picked.uri,
      };
    },
    async read(file, context) {
      if (!file.uri) throw new Error("The native file has no content URI.");
      const result = await plugin.readFile({
        uri: file.uri,
        onProgress: (event) => context.onProgress(event.loaded, event.total),
      });
      return result.data;
    },
  };
}
