import { describe, expect, it } from "vitest";
import {
  ATTACHMENT_MAX_BYTES,
  attachFile,
  createBrowserFilePicker,
  createPluginFilePicker,
  isAllowedType,
  sanitizeFileName,
  validateAttachment,
  type AttachmentData,
  type AttachmentFile,
  type AttachmentReadContext,
  type FilePicker,
  type FilePickerPluginLike,
} from "./attachment";

const MB = 1024 * 1024;

const pdf = (size: number, name = "notes.pdf"): AttachmentFile => ({
  name,
  type: "application/pdf",
  size,
});

class FakePicker implements FilePicker {
  pickCalls = 0;
  readCalls = 0;
  picked: AttachmentFile | null;
  readImpl: (
    file: AttachmentFile,
    context: AttachmentReadContext,
  ) => Promise<AttachmentData>;

  constructor(
    picked: AttachmentFile | null,
    readImpl: (
      file: AttachmentFile,
      context: AttachmentReadContext,
    ) => Promise<AttachmentData> = async () => "data",
  ) {
    this.picked = picked;
    this.readImpl = readImpl;
  }

  async pick(): Promise<AttachmentFile | null> {
    this.pickCalls += 1;
    return this.picked;
  }

  async read(
    file: AttachmentFile,
    context: AttachmentReadContext,
  ): Promise<AttachmentData> {
    this.readCalls += 1;
    return this.readImpl(file, context);
  }
}

function abortError(): Error {
  const error = new Error("aborted");
  error.name = "AbortError";
  return error;
}

describe("validateAttachment", () => {
  it("accepts a file exactly at the 20 MiB cap", () => {
    const result = validateAttachment(pdf(ATTACHMENT_MAX_BYTES));
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.file.size).toBe(20 * MB);
  });

  it("rejects one byte over the cap", () => {
    const result = validateAttachment(pdf(ATTACHMENT_MAX_BYTES + 1));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("too-large");
      expect(result.message).toContain("20.0 MB");
    }
  });

  it("rejects unsupported and unknown types", () => {
    const exe = validateAttachment({ name: "run.exe", type: "application/x-msdownload", size: 10 });
    expect(exe.ok).toBe(false);
    if (!exe.ok) expect(exe.code).toBe("unsupported-type");
    const unknown = validateAttachment({ name: "blob", type: "", size: 10 });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe("unsupported-type");
  });

  it("rejects empty files and files without a usable name", () => {
    const empty = validateAttachment(pdf(0));
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.code).toBe("empty");
    const nameless = validateAttachment({ name: "   ", type: "application/pdf", size: 1 });
    expect(nameless.ok).toBe(false);
    if (!nameless.ok) expect(nameless.code).toBe("missing-name");
  });

  it("normalises mime parameters and keeps only the basename", () => {
    const result = validateAttachment({
      name: "../../etc/passwd",
      type: "text/plain; charset=utf-8",
      size: 12,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.file.name).toBe("passwd");
      expect(result.file.type).toBe("text/plain");
    }
  });

  it("matches mime families and exact types", () => {
    expect(isAllowedType("image/png")).toBe(true);
    expect(isAllowedType("video/mp4")).toBe(true);
    expect(isAllowedType("application/x-msdownload")).toBe(false);
    expect(isAllowedType("application/pdf", ["application/pdf"])).toBe(true);
    expect(isAllowedType("image/png", ["application/pdf"])).toBe(false);
  });

  it("sanitises control characters from names", () => {
    expect(sanitizeFileName("a\u0000b\nc.txt")).toBe("abc.txt");
    expect(sanitizeFileName("C:\\Users\\me\\shot.png")).toBe("shot.png");
  });
});

describe("attachFile", () => {
  it("attaches a 20 MiB file and reports monotonic progress", async () => {
    const progress: number[] = [];
    const picker = new FakePicker(pdf(ATTACHMENT_MAX_BYTES), async (_file, context) => {
      context.onProgress(5 * MB);
      context.onProgress(2 * MB); // out of order: must not move backwards
      context.onProgress(15 * MB);
      return "payload";
    });

    const result = await attachFile({
      picker,
      onProgress: (event) => progress.push(event.fraction),
    });

    expect(result).toMatchObject({ status: "attached", data: "payload" });
    expect(progress[0]).toBe(0);
    expect(progress).toContain(5 / 20);
    expect(progress[progress.length - 1]).toBe(1);
    for (let index = 1; index < progress.length; index += 1) {
      expect(progress[index]).toBeGreaterThanOrEqual(progress[index - 1]);
    }
  });

  it("cancels a 20 MiB read through the abort signal", async () => {
    const controller = new AbortController();
    const progress: number[] = [];
    const seen: { context: AttachmentReadContext | null } = { context: null };
    let markStarted: () => void = () => {};
    const readStarted = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const picker = new FakePicker(pdf(ATTACHMENT_MAX_BYTES), (_file, ctx) => {
      seen.context = ctx;
      ctx.onProgress(1 * MB);
      markStarted();
      return new Promise<AttachmentData>((_resolve, reject) => {
        ctx.signal.addEventListener("abort", () => reject(abortError()));
      });
    });

    const pending = attachFile({
      picker,
      signal: controller.signal,
      onProgress: (event) => progress.push(event.fraction),
    });
    await readStarted;
    controller.abort();
    const result = await pending;

    expect(result).toEqual({ status: "cancelled" });
    const length = progress.length;
    seen.context?.onProgress(19 * MB);
    expect(progress.length).toBe(length);
    expect(progress[progress.length - 1]).toBe(1 / 20);
  });

  it("does not pick when the signal is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const picker = new FakePicker(pdf(100));
    const result = await attachFile({ picker, signal: controller.signal });
    expect(result).toEqual({ status: "cancelled" });
    expect(picker.pickCalls).toBe(0);
    expect(picker.readCalls).toBe(0);
  });

  it("rejects an oversized file before reading it", async () => {
    const picker = new FakePicker(pdf(ATTACHMENT_MAX_BYTES + 1));
    const result = await attachFile({ picker });
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") expect(result.code).toBe("too-large");
    expect(picker.readCalls).toBe(0);
  });

  it("returns empty when the picker is dismissed", async () => {
    const picker = new FakePicker(null);
    expect(await attachFile({ picker })).toEqual({ status: "empty" });
    expect(picker.readCalls).toBe(0);
  });

  it("reports a read failure without claiming success", async () => {
    const picker = new FakePicker(pdf(10), async () => {
      throw new Error("disk gone");
    });
    const result = await attachFile({ picker });
    expect(result).toEqual({ status: "failed", message: "disk gone" });
  });
});

describe("browser and plugin pickers", () => {
  function fakeInput() {
    const listeners = new Map<string, Set<() => void>>();
    const input = {
      type: "",
      accept: "",
      multiple: true,
      files: null as ArrayLike<AttachmentFile> | null,
      clicks: 0,
      click() {
        input.clicks += 1;
      },
      addEventListener(type: string, listener: () => void) {
        if (!listeners.has(type)) listeners.set(type, new Set());
        listeners.get(type)?.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
      dispatch(type: string) {
        for (const listener of [...(listeners.get(type) ?? [])]) listener();
      },
      listenerCount(type: string) {
        return listeners.get(type)?.size ?? 0;
      },
    };
    return input;
  }

  it("reads the selected file from an input and cleans up listeners", async () => {
    const input = fakeInput();
    const documentLike = {
      createElement: () => input,
    } as unknown as Pick<Document, "createElement">;
    const picker = createBrowserFilePicker({
      document: documentLike,
      read: async () => "browser-data",
    });

    const pending = picker.pick({ accept: "image/*" });
    expect(input.type).toBe("file");
    expect(input.accept).toBe("image/*");
    expect(input.multiple).toBe(false);
    expect(input.clicks).toBe(1);
    const selected = pdf(50, "photo.pdf");
    input.files = [selected];
    input.dispatch("change");

    expect(await pending).toEqual(selected);
    expect(input.listenerCount("change")).toBe(0);
    expect(input.listenerCount("cancel")).toBe(0);
  });

  it("returns null when the input is cancelled or aborted", async () => {
    const input = fakeInput();
    const documentLike = {
      createElement: () => input,
    } as unknown as Pick<Document, "createElement">;
    const picker = createBrowserFilePicker({ document: documentLike });

    const cancelled = picker.pick({});
    input.dispatch("cancel");
    expect(await cancelled).toBeNull();

    const controller = new AbortController();
    const aborted = picker.pick({ signal: controller.signal });
    controller.abort();
    expect(await aborted).toBeNull();
  });

  it("maps the native plugin shape and forwards read progress", async () => {
    const progress: number[] = [];
    const plugin: FilePickerPluginLike = {
      async pickFile(options) {
        expect(options.accept).toBe("application/pdf");
        return { name: "doc.pdf", type: "application/pdf", size: 42, uri: "content://doc" };
      },
      async readFile({ uri, onProgress }) {
        expect(uri).toBe("content://doc");
        onProgress?.({ loaded: 21, total: 42 });
        return { data: "native-data" };
      },
    };
    const picker = createPluginFilePicker(plugin);
    const file = await picker.pick({ accept: "application/pdf" });
    expect(file).toMatchObject({ name: "doc.pdf", size: 42 });
    const context = {
      signal: new AbortController().signal,
      onProgress: (loaded: number) => progress.push(loaded),
    };
    expect(await picker.read(file as AttachmentFile, context)).toBe("native-data");
    expect(progress).toEqual([21]);
  });

  it("fails a native read without a content URI", async () => {
    const picker = createPluginFilePicker({
      async pickFile() {
        return { name: "doc.pdf", type: "application/pdf", size: 1 };
      },
      async readFile() {
        return { data: "unused" };
      },
    });
    const file = await picker.pick({});
    await expect(
      picker.read(file as AttachmentFile, {
        signal: new AbortController().signal,
        onProgress: () => {},
      }),
    ).rejects.toThrow(/content URI/);
  });
});
