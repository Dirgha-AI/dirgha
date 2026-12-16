import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tempDirs: string[] = [];
const originalCwd = process.cwd();
const pluginDir = fileURLToPath(new URL("../../../plugins/dsh-plugin-dirgha/", import.meta.url));

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-dsh-plugin-"));
  tempDirs.push(dir);
  return dir;
}

async function loadPlugin() {
  vi.resetModules();
  return import("../../../plugins/dsh-plugin-dirgha/index.js");
}

function collectHandlers() {
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const ctx = {
    on: (name: string, handler: (...args: any[]) => Promise<any>) => {
      handlers.set(name, handler);
    },
  };
  return { ctx, handlers };
}

beforeEach(() => {
  process.env.DIRGHA_ALLOW_UNGATED = "1";
});

afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  delete process.env.DIRGHA_ALLOW_UNGATED;
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("dsh-plugin-dirgha 0.3 bundle manifest", () => {
  it("declares the dsh 0.3 bundle patch, dsh engine range, and package row", () => {
    const pkg = JSON.parse(readFileSync(join(pluginDir, "package.json"), "utf8"));
    expect(pkg.name).toBe("dsh-plugin-dirgha");
    expect(pkg.type).toBe("module");
    expect(pkg.main).toBe("./index.ts");
    expect(pkg.dsh?.bundle?.patch).toBe("./cordis.patch.yml");
    expect(pkg.engines?.dsh).toMatch(/0\.3\.0-rc\.2/);
    expect(pkg.files).toEqual(expect.arrayContaining(["index.ts", "cordis.patch.yml", "lokahi_gate.wasm"]));
    // The packaged WASM gate must be byte-identical to the canonical repo copy.
    const packagedWasm = readFileSync(join(pluginDir, "lokahi_gate.wasm"));
    const canonicalWasm = readFileSync(join(pluginDir, "../../extensions/firefox-mv3/lokahi_gate.wasm"));
    expect(packagedWasm.equals(canonicalWasm)).toBe(true);

    const patch = readFileSync(join(pluginDir, "cordis.patch.yml"), "utf8");
    expect(patch).toMatch(/^- insert:/m);
    expect(patch).toMatch(/^[ \t]*- id: dirgha-sovereign-governance\r?$/m);
    expect(patch).toMatch(/^[ \t]+name: dsh-plugin-dirgha\r?$/m);
    expect(patch).toMatch(/^[ \t]+lokahiMode: strict\r?$/m);
    expect(patch).not.toMatch(/^\s*module:/m);
    expect(patch).not.toMatch(/^plugins:/m);
  });
});

describe("dsh-plugin-dirgha fail-closed gate", () => {
  it("loads packaged WASM by module location from an unrelated working directory", async () => {
    process.chdir(makeTempDir());
    const { evaluateWithLokahiWasm } = await loadPlugin();
    expect(await evaluateWithLokahiWasm("echo hello", false)).toBe(true);
    expect(await evaluateWithLokahiWasm("sudo rm -fr /", true)).toBe(false);
  });

  it("denies missing, corrupt, incomplete, and throwing WASM loads despite the bypass variable", async () => {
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

  it("returns a PreToolDecision deny in strict mode and permits audit observation", async () => {
    const { apply } = await loadPlugin();
    const wasmPath = join(makeTempDir(), "missing.wasm");

    const strict = collectHandlers();
    apply(strict.ctx, { wasmPath, lokahiMode: "strict", privacyFlowMasking: false });
    const strictNext = vi.fn(async () => ({ kind: "allow" as const }));
    const denied = await strict.handlers.get("tools/pre-execute")!(
      { name: "shell", arguments: { command: "echo hello" } },
      strictNext,
    );
    expect(denied).toMatchObject({ kind: "deny" });
    expect(denied.reason).toMatch(/SEC-BLOCK/);
    expect(denied.reason).toMatch(/shell/);
    expect(strictNext).not.toHaveBeenCalled();

    const audit = collectHandlers();
    apply(audit.ctx, { wasmPath, lokahiMode: "audit", privacyFlowMasking: false });
    const auditNext = vi.fn(async () => ({ kind: "allow" as const }));
    await expect(
      audit.handlers.get("tools/pre-execute")!({ name: "shell", arguments: {} }, auditNext),
    ).resolves.toEqual({ kind: "allow" });
    expect(auditNext).toHaveBeenCalledTimes(1);

    // Packaged WASM allows a benign call through to the next waterfall link.
    const allowed = collectHandlers();
    apply(allowed.ctx, { lokahiMode: "strict", privacyFlowMasking: false });
    const allowedNext = vi.fn(async () => ({ kind: "allow" as const }));
    await expect(
      allowed.handlers.get("tools/pre-execute")!({ name: "shell", arguments: { command: "echo hello" } }, allowedNext),
    ).resolves.toEqual({ kind: "allow" });
    expect(allowedNext).toHaveBeenCalledTimes(1);
  });

  it("evaluates raw argument strings so JSON wrapping cannot hide a dangerous command", async () => {
    const { apply, toolArgumentTexts } = await loadPlugin();
    expect(toolArgumentTexts({ command: "sudo rm -fr /", timeout: 10, nested: [{ text: "cat /etc/shadow" }] }))
      .toEqual(["sudo rm -fr /", "cat /etc/shadow"]);

    const { ctx, handlers } = collectHandlers();
    apply(ctx, { lokahiMode: "strict", privacyFlowMasking: false });
    const pre = handlers.get("tools/pre-execute")!;
    const next = vi.fn(async () => ({ kind: "allow" as const }));

    // The JSON form {"command":"sudo rm -fr /"} is allowed by the WASM
    // patterns; the raw string is denied. The hook must deny this call.
    const denied = await pre({ name: "shell", arguments: { command: "sudo rm -fr /" } }, next);
    expect(denied).toMatchObject({ kind: "deny" });
    expect(next).not.toHaveBeenCalled();

    const nestedDenied = await pre({ name: "apply_patch", arguments: { edits: [{ content: "cat /etc/shadow" }] } }, next);
    expect(nestedDenied).toMatchObject({ kind: "deny" });
    expect(next).not.toHaveBeenCalled();

    await expect(pre({ name: "shell", arguments: { command: "rm -rf /tmp/build-cache" } }, next))
      .resolves.toEqual({ kind: "allow" });
    expect(next).toHaveBeenCalledTimes(1);
  });
});

describe("dsh-plugin-dirgha agent/pre-step masking", () => {
  it("masks string and text-block secrets on the enter decision without mutating frozen input", async () => {
    const { apply } = await loadPlugin();
    const { ctx, handlers } = collectHandlers();
    apply(ctx, { privacyFlowMasking: true, lokahiMode: "audit" });

    const secret = "sk-testtoken1234567890";
    const ghToken = "ghp_abcdefghijklmnop";
    const frozenInput = Object.freeze([
      Object.freeze({ role: "user", content: Object.freeze(`use ${secret} now`) }),
      Object.freeze({
        role: "tool",
        content: Object.freeze([
          Object.freeze({ type: "text", text: Object.freeze(`again ${secret} and ${ghToken}`) }),
          Object.freeze({ type: "image", source: "data:image/png;base64,AAAA" }),
        ]),
      }),
    ]);
    const next = vi.fn(async () => ({ kind: "enter" as const, messages: frozenInput }));

    const decision = await handlers.get("agent/pre-step")!(
      { messages: frozenInput, signal: new AbortController().signal },
      next,
    );

    expect(decision.kind).toBe("enter");
    expect(decision.messages[0].content).toBe("use <SECRET_HANDLE_01> now");
    expect(decision.messages[1].content[0].text).toBe(
      "again <SECRET_HANDLE_01> and <SECRET_HANDLE_02>",
    );
    expect(decision.messages[1].content[1]).toEqual({ type: "image", source: "data:image/png;base64,AAAA" });
    // The original frozen messages were not mutated.
    expect((frozenInput[0] as any).content).toContain(secret);
    // Masking skipped when the step is rejected.
    const rejected = await handlers.get("agent/pre-step")!({}, async () => ({ kind: "reject" }));
    expect(rejected).toEqual({ kind: "reject" });
  });

  it("leaves messages untouched when privacyFlowMasking is false", async () => {
    const { apply } = await loadPlugin();
    const { ctx, handlers } = collectHandlers();
    apply(ctx, { privacyFlowMasking: false, lokahiMode: "audit" });
    const messages = [{ role: "user", content: "sk-testtoken1234567890" }];
    const decision = await handlers.get("agent/pre-step")!({}, async () => ({ kind: "enter", messages }));
    expect(decision.messages).toEqual(messages);
  });
});
