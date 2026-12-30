import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { findSubcommand } from "../index.js";
import {
  buildModulesReport,
  defaultManifestPath,
  detectModule,
  findCommandOnPath,
  loadModulesManifest,
  modulesSubcommand,
  type ModuleEntry,
} from "../modules.js";

// The manifest carries the package version; read it instead of hardcoding a
// release number so a version bump cannot stale this test.
const PACKAGE_VERSION = (
  JSON.parse(
    readFileSync(fileURLToPath(new URL("../../../../package.json", import.meta.url)), "utf8"),
  ) as { version: string }
).version;

function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, "");
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  const so = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  });
  const se = vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  });
  return {
    text: () => stripAnsi(out.join("")),
    errText: () => stripAnsi(err.join("")),
    restore() {
      so.mockRestore();
      se.mockRestore();
    },
  };
}

const baseModule: ModuleEntry = {
  id: "demo",
  displayName: "Dirgha Demo",
  repoAlias: "dirgha",
  role: "Fixture",
  status: "separate",
  version: null,
  source: null,
  verifiedAt: "2026-12-19",
  license: "Apache-2.0",
  install: "fixture",
  detect: { kind: "none" },
};

describe("dirgha modules subcommand", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is registered (with the module alias) and its manifest is present", async () => {
    expect((await findSubcommand("modules"))?.name).toBe("modules");
    expect((await findSubcommand("module"))?.name).toBe("modules");
    expect(existsSync(defaultManifestPath())).toBe(true);
  });

  it("manifest has unique ids, Dirgha names and honest version/source pairs", () => {
    const manifest = loadModulesManifest();
    expect(manifest.schema).toBe("dirgha.modules.v1");
    expect(manifest.modules.length).toBe(13);
    const ids = manifest.modules.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const mod of manifest.modules) {
      expect(mod.displayName.startsWith("Dirgha"), mod.id).toBe(true);
      expect(mod.license.length, mod.id).toBeGreaterThan(0);
      expect(mod.repoAlias.length, mod.id).toBeGreaterThan(0);
      if (mod.version === null) {
        expect(mod.source, `${mod.id} unknown version must not invent a source`).toBeNull();
      } else {
        expect(typeof mod.source, `${mod.id} recorded version needs a source`).toBe("string");
      }
    }
    expect(manifest.modules.find((m) => m.id === "dirgha")?.version).toBe(PACKAGE_VERSION);
    expect(manifest.modules.find((m) => m.id === "jobs")?.version).toBe(PACKAGE_VERSION);
    expect(manifest.modules.find((m) => m.id === "witness")?.version).toBe("0.1.0");
    expect(manifest.modules.find((m) => m.id === "witness")?.source).toContain("Hetu");
  });

  it("help exits 0 and names the manifest command", async () => {
    const out = capture();
    const code = await modulesSubcommand.run(["--help"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    expect(out.text()).toContain("dirgha modules");
    expect(out.text()).toContain("dirgha --modules");
    expect(out.text()).toContain("modules.manifest.json");
  });

  it("lists modules as a table with versions and honest states", async () => {
    const out = capture();
    const code = await modulesSubcommand.run([], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    const text = out.text();
    expect(text).toContain("Dirgha modules");
    expect(text).toContain("Dirgha Guard (Lokahi)");
    expect(text).toContain("Dirgha Computer Use (Savvy)");
    expect(text).toContain(PACKAGE_VERSION);
    expect(text).toContain("1.3.3");
    expect(text).toContain("0.3.0");
    expect(text).toContain("not checked");
    expect(text).toContain("built-in");
    expect(text).toContain("separate");
  });

  it("--json returns one ok envelope with module presence", async () => {
    const out = capture();
    const code = await modulesSubcommand.run(["--json"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as {
      ok: boolean;
      data: { schema: string; modules: Array<{ id: string; installed: boolean | null; detection: string; version: string | null }> };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.schema).toBe("dirgha.modules.v1");
    expect(parsed.data.modules).toHaveLength(13);
    const byId = new Map(parsed.data.modules.map((m) => [m.id, m]));
    expect(byId.get("dirgha")?.installed).toBe(true);
    expect(byId.get("dirgha")?.version).toBe(PACKAGE_VERSION);
    expect(byId.get("guard")?.detection).toBe("installed");
    expect(byId.get("witness")?.installed).toBeNull();
    expect(byId.get("witness")?.detection).toBe("unknown");
  });

  it("show prints details and rejects an unknown module honestly", async () => {
    const out = capture();
    const code = await modulesSubcommand.run(["show", "dirgha", "--json"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(0);
    const parsed = JSON.parse(out.text()) as {
      ok: boolean;
      data: { id: string; version: string; install: string; source: string };
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.data.id).toBe("dirgha");
    expect(parsed.data.version).toBe(PACKAGE_VERSION);
    expect(parsed.data.install).toContain("@dirgha/code");
    expect(parsed.data.source).toBe("package.json");

    const out2 = capture();
    const code2 = await modulesSubcommand.run(["show", "no-such-module", "--json"], { cwd: process.cwd() });
    out2.restore();
    expect(code2).toBe(1);
    const failed = JSON.parse(out2.text()) as { ok: boolean; error: { code: string } };
    expect(failed.ok).toBe(false);
    expect(failed.error.code).toBe("NOT_FOUND");
  });

  it("unknown subcommands exit 1 with usage", async () => {
    const out = capture();
    const code = await modulesSubcommand.run(["bogus"], { cwd: process.cwd() });
    out.restore();
    expect(code).toBe(1);
    expect(out.errText()).toContain("unknown modules subcommand");
  });
});

describe("module presence detection", () => {
  function tempRoot(): string {
    return mkdtempSync(join(tmpdir(), "dirgha-modules-test-"));
  }

  it("checks file markers relative to the root without running anything", () => {
    const root = tempRoot();
    try {
      const marker = join(root, "marker.txt");
      const mod: ModuleEntry = { ...baseModule, detect: { kind: "file", path: "marker.txt" } };
      expect(detectModule(mod, { root }).state).toBe("missing");
      writeFileSync(marker, "present\n");
      const found = detectModule(mod, { root });
      expect(found.state).toBe("installed");
      expect(found.installed).toBe(true);
      expect(found.path).toBe(marker);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds an executable on PATH without executing it", () => {
    const root = tempRoot();
    const bin = join(root, "bin");
    mkdirSync(bin);
    const marker = join(root, "was-executed");
    const exe = join(bin, "dirgha-fixture-cmd");
    writeFileSync(exe, `#!/bin/sh\ntouch "${marker}"\n`);
    chmodSync(exe, 0o755);
    try {
      const mod: ModuleEntry = { ...baseModule, detect: { kind: "command", command: "dirgha-fixture-cmd" } };
      const detection = detectModule(mod, {
        env: { PATH: bin },
        platform: "linux",
      });
      expect(detection.state).toBe("installed");
      expect(detection.path).toBe(exe);
      expect(existsSync(marker)).toBe(false);
      expect(findCommandOnPath("dirgha-fixture-cmd", { env: { PATH: bin }, platform: "linux" })).toBe(exe);
      expect(findCommandOnPath("missing-cmd", { env: { PATH: bin }, platform: "linux" })).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores non-executable files and treats an env override as authoritative", () => {
    const root = tempRoot();
    const bin = join(root, "bin");
    mkdirSync(bin);
    const plain = join(bin, "plain-cmd");
    writeFileSync(plain, "not executable\n");
    chmodSync(plain, 0o644);
    const broken = join(root, "missing-bin");
    try {
      const cmdMod: ModuleEntry = { ...baseModule, detect: { kind: "command", command: "plain-cmd" } };
      expect(detectModule(cmdMod, { env: { PATH: bin }, platform: "linux" }).state).toBe("missing");

      const envMod: ModuleEntry = {
        ...baseModule,
        detect: { kind: "command", command: "plain-cmd", env: "DIRGHA_FIXTURE_BIN" },
      };
      expect(
        detectModule(envMod, { env: { PATH: bin, DIRGHA_FIXTURE_BIN: broken }, platform: "linux" }).state,
      ).toBe("missing");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports unknown (null) when no detection method is declared", () => {
    const detection = detectModule({ detect: { kind: "none" } });
    expect(detection).toEqual({ installed: null, state: "unknown", path: null });
  });

  it("buildModulesReport marks built-ins installed and keeps manifest fields", () => {
    const manifest = loadModulesManifest();
    const report = buildModulesReport(manifest);
    const dirgha = report.modules.find((m) => m.id === "dirgha");
    expect(dirgha?.installed).toBe(true);
    expect(dirgha?.displayName).toBe("Dirgha");
  });
});
