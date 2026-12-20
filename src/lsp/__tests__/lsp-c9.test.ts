import { describe, it, expect, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  LanguageServerManager,
  configureLsp,
  createLspClient,
  formatDiagnosticsForContext,
  renderLspContext,
  resetLspManager,
  resolveLspConfig,
  spawnLspTransport,
  type Diagnostic,
  type LspConfig,
} from "../index.js";
import { composeSystemPrompt } from "../../context/primer.js";
import { modePreamble } from "../../context/mode.js";
import { lspDiagnosticsTool } from "../../tools/lsp-diagnostics.js";
import { lspCodeActionsTool } from "../../tools/lsp-code-actions.js";

const FIXTURE = fileURLToPath(
  new URL("./fixtures/fake-lsp-server.mjs", import.meta.url),
);

function fixtureServer(
  mode: string,
  label: string,
  extraEnv: Record<string, string> = {},
) {
  return {
    command: process.execPath,
    args: [FIXTURE],
    env: { FAKE_LSP_MODE: mode, FAKE_LSP_LABEL: label, ...extraEnv },
  };
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-lsp-c9-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe("LSP opt-in config", () => {
  it("defaults to disabled with TypeScript and Python servers", () => {
    const resolved = resolveLspConfig();
    expect(resolved.enabled).toBe(false);
    const ids = resolved.servers.map((s) => s.id);
    expect(ids).toContain("typescript");
    expect(ids).toContain("python");
    expect(resolved.startupTimeoutMs).toBeLessThan(1000);
  });

  it("merges user overrides and supports disabling a server", () => {
    const resolved = resolveLspConfig({
      enabled: true,
      requestTimeoutMs: 1234,
      servers: {
        typescript: { command: "custom-tsserver", args: ["--stdio", "--x"] },
        python: { enabled: false },
      },
    });
    expect(resolved.enabled).toBe(true);
    expect(resolved.requestTimeoutMs).toBe(1234);
    const ts = resolved.servers.find((s) => s.id === "typescript");
    expect(ts?.command).toBe("custom-tsserver");
    expect(ts?.args).toEqual(["--stdio", "--x"]);
    expect(ts?.extensions).toContain(".ts");
    expect(resolved.servers.find((s) => s.id === "python")).toBeUndefined();
  });
});

describe("LSP manager with fake stdio server", () => {
  it("surfaces TypeScript and Python fixture diagnostics in bounded context", async () => {
    await withTempDir(async (dir) => {
      const tsFile = join(dir, "sample.ts");
      const pyFile = join(dir, "sample.py");
      await writeFile(tsFile, "const BUG = 1;\n// WARN here\n", "utf8");
      await writeFile(pyFile, "BUG = 1\n", "utf8");
      const notices: string[] = [];
      const manager = new LanguageServerManager({
        config: {
          enabled: true,
          requestTimeoutMs: 2000,
          startupTimeoutMs: 1500,
          diagnosticsTimeoutMs: 1500,
          servers: {
            typescript: fixtureServer("normal", "ts"),
            python: fixtureServer("normal", "py"),
          },
        },
        onNotice: (m) => notices.push(m),
      });
      try {
        const result = await manager.collectContextDiagnostics([tsFile, pyFile], {
          relativeTo: dir,
        });
        expect(result.available).toBe(true);
        expect(result.text).toContain("sample.ts:1:error:BUG marker (typescript)");
        expect(result.text).toContain(
          "sample.ts:2:warning:WARN marker (typescript)",
        );
        expect(result.text).toContain("sample.py:1:error:BUG marker (python)");
        expect(result.total).toBe(3);
        expect(notices).toEqual([]);

        const defs = await manager.goToDefinition(tsFile, 1, 1);
        expect(defs).toHaveLength(1);
        expect(resolve(defs[0].uri)).toBe(resolve(tsFile));
        expect(defs[0].range.start.line).toBe(0);

        const refs = await manager.findReferences(tsFile, 1, 1);
        expect(refs).toHaveLength(2);

        const actions = await manager.codeActions(tsFile, 1, 1);
        expect(actions).toHaveLength(1);
        expect(actions[0].title).toBe("Fix BUG marker");
        expect(actions[0].isPreferred).toBe(true);

        const caps = await manager.capabilitiesForFile(tsFile);
        expect(caps?.definitionProvider).toBe(true);
        expect(caps?.codeActionProvider).toBe(true);

        // didChange: fix the file in-memory and confirm diagnostics clear.
        const afterFix = await manager.getDiagnosticsForFile(tsFile, {
          text: "const ok = 1;\n",
        });
        expect(afterFix.available).toBe(true);
        expect(afterFix.diagnostics).toEqual([]);
      } finally {
        await manager.shutdown();
      }
    });
  }, 15000);

  it("degrades in under 1s when the server binary is missing, without spam", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const x = 1;\n", "utf8");
      const notices: string[] = [];
      const manager = new LanguageServerManager({
        config: {
          enabled: true,
          servers: {
            typescript: {
              command: "dirgha-definitely-missing-lsp-binary-xyz",
              args: [],
            },
          },
        },
        onNotice: (m) => notices.push(m),
      });
      const stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(
        () => true,
      );
      try {
        const started = Date.now();
        const first = await manager.collectContextDiagnostics([file]);
        const elapsed = Date.now() - started;
        expect(elapsed).toBeLessThan(1000);
        expect(first.available).toBe(false);
        expect(first.text).toBe("");
        expect(first.reason).toMatch(/not found|ENOENT|not installed/i);

        const second = await manager.collectContextDiagnostics([file]);
        const third = await manager.getDiagnosticsForFile(file);
        expect(second.available).toBe(false);
        expect(third.available).toBe(false);
        expect(notices).toHaveLength(1);
        expect(stderrSpy).not.toHaveBeenCalled();
      } finally {
        stderrSpy.mockRestore();
        await manager.shutdown();
      }
    });
  }, 10000);

  it("bounds a hanging initialize and reports unavailable once", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const x = 1;\n", "utf8");
      const notices: string[] = [];
      const manager = new LanguageServerManager({
        config: {
          enabled: true,
          startupTimeoutMs: 200,
          maxRestarts: 0,
          servers: {
            typescript: fixtureServer("hang-init", "hang"),
          },
        },
        onNotice: (m) => notices.push(m),
      });
      try {
        const started = Date.now();
        const res = await manager.getDiagnosticsForFile(file);
        const elapsed = Date.now() - started;
        expect(elapsed).toBeLessThan(1000);
        expect(res.available).toBe(false);
        expect(res.reason).toMatch(/timed out|timeout/i);

        const started2 = Date.now();
        const again = await manager.getDiagnosticsForFile(file);
        expect(Date.now() - started2).toBeLessThan(200);
        expect(again.available).toBe(false);
        expect(notices).toHaveLength(1);
      } finally {
        await manager.shutdown();
      }
    });
  }, 10000);

  it("restarts after a crash and stops at the restart cap", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const x = 1;\n", "utf8");
      let launches = 0;
      const notices: string[] = [];
      const manager = new LanguageServerManager({
        config: {
          enabled: true,
          maxRestarts: 2,
          requestTimeoutMs: 1500,
          startupTimeoutMs: 1500,
          servers: {
            typescript: fixtureServer("crash-on-request", "crash"),
          },
        },
        launcher: (spec) => {
          launches += 1;
          return spawnLspTransport(spec);
        },
        onNotice: (m) => notices.push(m),
      });
      try {
        for (let i = 0; i < 3; i += 1) {
          await expect(manager.goToDefinition(file, 1, 1)).rejects.toThrow();
        }
        expect(launches).toBe(3);
        const res = await manager.getClientForFile(file);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.code).toBe("restart-limit");
        }
        expect(launches).toBe(3);
        expect(notices).toHaveLength(1);
        const res2 = await manager.getClientForFile(file);
        expect(res2.ok).toBe(false);
        expect(notices).toHaveLength(1);
      } finally {
        await manager.shutdown();
      }
    });
  }, 15000);

  it("recovers with one restart after a single crash", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "sample.ts");
      const marker = join(dir, "crashed.marker");
      await writeFile(file, "const x = 1;\n", "utf8");
      let launches = 0;
      const manager = new LanguageServerManager({
        config: {
          enabled: true,
          maxRestarts: 2,
          requestTimeoutMs: 1500,
          startupTimeoutMs: 1500,
          servers: {
            typescript: fixtureServer("crash-once", "once", {
              FAKE_LSP_MARKER: marker,
            }),
          },
        },
        launcher: (spec) => {
          launches += 1;
          return spawnLspTransport(spec);
        },
      });
      try {
        await expect(manager.goToDefinition(file, 1, 1)).rejects.toThrow();
        const defs = await manager.goToDefinition(file, 1, 1);
        expect(defs).toHaveLength(1);
        expect(launches).toBe(2);
      } finally {
        await manager.shutdown();
      }
    });
  }, 15000);
});

describe("LSP client timeouts", () => {
  it("rejects a hung request within the configured request timeout", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const x = 1;\n", "utf8");
      const client = await createLspClient(
        "typescript",
        process.execPath,
        [FIXTURE],
        dir,
        dir,
        {
          env: { FAKE_LSP_MODE: "hang-request" },
          requestTimeoutMs: 150,
          startupTimeoutMs: 1500,
          diagnosticsTimeoutMs: 100,
        },
      );
      try {
        const started = Date.now();
        await expect(
          client.goToDefinition({ line: 0, character: 0 }, file),
        ).rejects.toThrow(/timed out after 150ms/);
        expect(Date.now() - started).toBeLessThan(1000);
      } finally {
        const started = Date.now();
        await client.shutdown();
        expect(Date.now() - started).toBeLessThan(1500);
      }
    });
  }, 10000);

  it("fails fast on hung initialize and kills the process", async () => {
    await withTempDir(async (dir) => {
      const started = Date.now();
      await expect(
        createLspClient("typescript", process.execPath, [FIXTURE], dir, dir, {
          env: { FAKE_LSP_MODE: "hang-init" },
          requestTimeoutMs: 150,
          startupTimeoutMs: 150,
        }),
      ).rejects.toThrow(/timeout|failed to initialize/i);
      expect(Date.now() - started).toBeLessThan(1000);
    });
  }, 10000);
});

describe("LSP context formatting", () => {
  it("dedupes, labels severity, and bounds entries and characters", () => {
    const diag = (
      line: number,
      severity: number,
      message: string,
    ): Diagnostic => ({
      range: {
        start: { line, character: 0 },
        end: { line, character: 1 },
      },
      severity,
      message,
    });
    const repeated: Record<string, Diagnostic[]> = {
      "/repo/a.ts": [
        diag(0, 1, "broken"),
        diag(0, 1, "broken"),
        diag(1, 2, "careful"),
      ],
      "/repo/b.py": [diag(2, 3, "note"), diag(3, 4, "hint")],
    };
    const unbounded = formatDiagnosticsForContext(repeated, {
      relativeTo: "/repo",
    });
    expect(unbounded.total).toBe(4);
    expect(unbounded.text).toBe(
      [
        "a.ts:1:error:broken",
        "a.ts:2:warning:careful",
        "b.py:3:info:note",
        "b.py:4:hint:hint",
      ].join("\n"),
    );
    expect(unbounded.truncated).toBe(false);

    const bounded = formatDiagnosticsForContext(repeated, {
      relativeTo: "/repo",
      maxEntries: 2,
      maxChars: 80,
    });
    expect(bounded.total).toBe(4);
    expect(bounded.text.length).toBeLessThanOrEqual(80);
    expect(bounded.truncated).toBe(true);
    expect(bounded.omitted).toBeGreaterThan(0);
    expect(bounded.text).toContain("omitted");

    // Very small char budget still returns bounded output.
    const tiny = formatDiagnosticsForContext(repeated, {
      relativeTo: "/repo",
      maxEntries: 50,
      maxChars: 80,
    });
    expect(tiny.text.length).toBeLessThanOrEqual(80);
  });

  it("injects diagnostics into the composed system prompt", () => {
    const prompt = composeSystemPrompt({
      modePreamble: modePreamble("act"),
      lspContext: "<lsp_diagnostics>\na.ts:1:error:broken\n</lsp_diagnostics>",
    });
    expect(prompt).toContain("<lsp_diagnostics>");
    expect(prompt).toContain("a.ts:1:error:broken");
  });
});

describe("LSP tools with configured manager", () => {
  it("exposes diagnostics and code actions through tools", async () => {
    await withTempDir(async (dir) => {
      const file = join(dir, "sample.ts");
      await writeFile(file, "const BUG = 1;\n", "utf8");
      const cfg: LspConfig = {
        enabled: true,
        servers: { typescript: fixtureServer("normal", "ts") },
      };
      configureLsp(cfg, { cwd: dir });
      try {
        const ctx = {
          cwd: dir,
          env: {},
          sessionId: "test",
          signal: new AbortController().signal,
          sandbox: null,
          sandboxMode: "off" as const,
        };
        const diagResult = await lspDiagnosticsTool.execute(
          { filePath: file },
          ctx,
        );
        expect(diagResult.isError).toBe(false);
        expect(diagResult.content).toContain("sample.ts:1:error:BUG marker (typescript)");

        const actionResult = await lspCodeActionsTool.execute(
          { filePath: file, line: 1, character: 1 },
          ctx,
        );
        expect(actionResult.isError).toBe(false);
        expect(actionResult.content).toContain("Fix BUG marker");

        const contextSection = await renderLspContext(dir);
        expect(contextSection).toContain("<lsp_diagnostics>");
        expect(contextSection).toContain("sample.ts:1:error");
      } finally {
        resetLspManager();
      }
    });
  }, 15000);

  it("reports disabled honestly without spawning", async () => {
    resetLspManager();
    const result = await lspDiagnosticsTool.execute(
      {},
      {
        cwd: process.cwd(),
        env: {},
        sessionId: "test",
        signal: new AbortController().signal,
        sandbox: null,
        sandboxMode: "off",
      },
    );
    expect(result.isError).toBe(false);
    expect(result.content).toMatch(/disabled/i);
    const section = await renderLspContext(process.cwd());
    expect(section).toBe("");
  });
});
