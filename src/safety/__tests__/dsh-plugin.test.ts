import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tempDirs: string[] = [];
const originalCwd = process.cwd();
const originalBypass = process.env.DIRGHA_ALLOW_UNGATED;

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-dsh-plugin-"));
  tempDirs.push(dir);
  return dir;
}

async function loadPlugin() {
  vi.resetModules();
  return import("../../../plugins/dsh-plugin-dirgha/index.js");
}

beforeEach(() => {
  process.env.DIRGHA_ALLOW_UNGATED = "1";
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  if (originalBypass === undefined) delete process.env.DIRGHA_ALLOW_UNGATED;
  else process.env.DIRGHA_ALLOW_UNGATED = originalBypass;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dsh-plugin-dirgha fail-closed gate", () => {
  it("loads packaged WASM by module location from an unrelated working directory", async () => {
    process.chdir(makeTempDir());
    const { evaluateWithLokahiWasm } = await loadPlugin();
    expect(await evaluateWithLokahiWasm("echo hello", false)).toBe(true);
    expect(await evaluateWithLokahiWasm("sudo rm -fr /", true)).toBe(false);
  });

  it("denies missing, corrupt, incomplete, and throwing WASM loads despite the legacy bypass variable", async () => {
    const dir = makeTempDir();
    const missing = join(dir, "missing.wasm");
    const corrupt = join(dir, "corrupt.wasm");
    const incomplete = join(dir, "incomplete.wasm");
    writeFileSync(corrupt, "not wasm");
    writeFileSync(incomplete, Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]));

    for (const wasmPath of [missing, corrupt, incomplete]) {
      const { evaluateWithLokahiWasm } = await loadPlugin();
      expect(await evaluateWithLokahiWasm("echo hello", false, wasmPath)).toBe(false);
    }

    vi.spyOn(WebAssembly, "instantiate").mockRejectedValueOnce(new Error("loader failed"));
    const { evaluateWithLokahiWasm } = await loadPlugin();
    expect(await evaluateWithLokahiWasm("echo hello", false, incomplete)).toBe(false);
  });

  it("blocks strict tool execution when the gate is unavailable but permits audit observation", async () => {
    const { apply } = await loadPlugin();
    const handlers = new Map<string, (...args: any[]) => Promise<any>>();
    const wasmPath = join(makeTempDir(), "missing.wasm");
    const next = vi.fn(async () => "executed");
    apply({ on: (name: string, handler: (...args: any[]) => Promise<any>) => handlers.set(name, handler) }, {
      nativeHostBin: "unused",
      wasmPath,
      lokahiMode: "strict",
      privacyFlowMasking: false,
      xirynSlidingWindowMaxImages: 4,
      xirynSlidingWindowMaxTools: 20,
    });

    const strict = handlers.get("tools/pre-execute")!;
    await expect(strict({ name: "shell", arguments: { command: "echo hello" } }, next))
      .rejects.toThrow(/SEC-BLOCK/);
    expect(next).not.toHaveBeenCalled();

    const auditHandlers = new Map<string, (...args: any[]) => Promise<any>>();
    apply({ on: (name: string, handler: (...args: any[]) => Promise<any>) => auditHandlers.set(name, handler) }, {
      nativeHostBin: "unused",
      wasmPath,
      lokahiMode: "audit",
      privacyFlowMasking: false,
      xirynSlidingWindowMaxImages: 4,
      xirynSlidingWindowMaxTools: 20,
    });
    await expect(auditHandlers.get("tools/pre-execute")!({ name: "shell", arguments: {} }, next))
      .resolves.toBe("executed");
  });
});
