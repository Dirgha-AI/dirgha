import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { lspSubcommand, writeLspEnabled } from "../lsp.js";

const FIXTURE = fileURLToPath(
  new URL("../../../lsp/__tests__/fixtures/fake-lsp-server.mjs", import.meta.url),
);

async function capture(run: () => Promise<number>): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const outChunks: string[] = [];
  const errChunks: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      outChunks.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      errChunks.push(String(chunk));
      return true;
    });
  try {
    const code = await run();
    return { code, out: outChunks.join(""), err: errChunks.join("") };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

describe("dirgha lsp", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("status --json reports disabled by default with TS and Python servers", async () => {
    const { code, out } = await capture(() =>
      lspSubcommand.run(["status", "--json"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    const envelope = JSON.parse(out.trim());
    expect(envelope.ok).toBe(true);
    expect(envelope.data.enabled).toBe(false);
    const ids = envelope.data.servers.map((s: { id: string }) => s.id);
    expect(ids).toContain("typescript");
    expect(ids).toContain("python");
  });

  it("enable/disable persists lsp.enabled while preserving other config keys", async () => {
    const cfgPath = join(homedir(), ".dirgha", "config.json");
    await mkdir(join(homedir(), ".dirgha"), { recursive: true });
    await writeFile(cfgPath, JSON.stringify({ model: "keep-me" }), "utf8");
    writeLspEnabled(true);
    let parsed = JSON.parse(await readFile(cfgPath, "utf8"));
    expect(parsed.model).toBe("keep-me");
    expect(parsed.lsp.enabled).toBe(true);
    writeLspEnabled(false);
    parsed = JSON.parse(await readFile(cfgPath, "utf8"));
    expect(parsed.model).toBe("keep-me");
    expect(parsed.lsp.enabled).toBe(false);
  });

  it("diagnostics --json surfaces fixture diagnostics via configured server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-lsp-cli-"));
    const cfgPath = join(homedir(), ".dirgha", "config.json");
    await mkdir(join(homedir(), ".dirgha"), { recursive: true });
    await writeFile(
      cfgPath,
      JSON.stringify({
        lsp: {
          enabled: true,
          servers: {
            typescript: {
              command: process.execPath,
              args: [FIXTURE],
              env: { FAKE_LSP_MODE: "normal", FAKE_LSP_LABEL: "ts" },
            },
          },
        },
      }),
      "utf8",
    );
    await writeFile(join(dir, "sample.ts"), "const BUG = 1;\n", "utf8");
    try {
      const { code, out, err } = await capture(() =>
        lspSubcommand.run(["diagnostics", "sample.ts", "--json"], { cwd: dir }),
      );
      expect(code).toBe(0);
      expect(err).toBe("");
      const envelope = JSON.parse(out.trim());
      expect(envelope.ok).toBe(true);
      expect(envelope.data.available).toBe(true);
      expect(envelope.data.text).toContain("sample.ts:1:error:BUG marker (typescript)");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 15000);
});
