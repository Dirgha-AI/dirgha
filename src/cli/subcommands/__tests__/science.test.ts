import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { findSubcommandManifest } from "../index.js";
import {
  SCIENCE_MODULE,
  VENDORED_SCIENCE_VERSION,
  resolveScienceEngine,
  runScience,
  vendoredWarning,
  type ScienceEngine,
} from "../science.js";

const REQUIRED_WARNING =
  "science: using vendored Science Kit snapshot " +
  `${VENDORED_SCIENCE_VERSION} (installed dirgha_science not found) — core verbs only, no labs/research`;

const workspaceRoot = join(import.meta.dirname, "..", "..", "..", "..");

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()?.();
  vi.restoreAllMocks();
});

/** A project carrying the vendored package, so fallback resolution can succeed. */
function vendoredProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-science-launcher-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "packages", "science-kit", "dirgha_science"), { recursive: true });
  return dir;
}

function engineOf(kind: ScienceEngine["kind"], packageDir: string | null): ScienceEngine {
  return {
    kind,
    python: "python3",
    module: SCIENCE_MODULE,
    packageDir,
    version: kind === "installed" ? "1.2.3" : VENDORED_SCIENCE_VERSION,
    note: kind === "installed" ? "science: using installed dirgha_science 1.2.3" : vendoredWarning(VENDORED_SCIENCE_VERSION),
  };
}

describe("dirgha science launcher", () => {
  it("is registered with its alias", () => {
    expect(findSubcommandManifest("science")?.name).toBe("science");
    expect(findSubcommandManifest("sci")?.name).toBe("science");
  });

  it("a leading --help short-circuits without resolving or launching the engine", async () => {
    const launch = vi.fn();
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await runScience(["--help"], { cwd: tmpdir() }, { launch });
    const text = out.mock.calls.map((c) => String(c[0])).join("");
    expect(code).toBe(0);
    expect(launch).not.toHaveBeenCalled();
    expect(text).toContain("usage: dirgha science");
    expect(text).toContain("research");
  });

  it("passes `research --help` through to the engine's argparse", async () => {
    const launch = vi.fn(async () => 0);
    const code = await runScience(
      ["research", "--help"],
      { cwd: tmpdir() },
      { engine: engineOf("installed", null), launch },
    );
    expect(code).toBe(0);
    expect(launch).toHaveBeenCalledTimes(1);
    const [engine, argv] = launch.mock.calls[0] as unknown as [ScienceEngine, string[]];
    expect(engine.module).toBe("dirgha_science");
    expect(argv).toEqual(["research", "--help"]);
  });

  it("falls back to the vendored snapshot and warns on stderr", async () => {
    const cwd = vendoredProject();
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const launch = vi.fn(async () => 0);
    const engine = resolveScienceEngine({ cwd, probe: () => null, platform: "linux" });
    expect(engine.kind).toBe("vendored");
    expect(engine.packageDir).toBe(join(cwd, "packages", "science-kit"));
    expect(engine.note).toBe(REQUIRED_WARNING);

    const code = await runScience(["problems", "list"], { cwd }, { engine, launch });
    expect(code).toBe(0);
    expect(err.mock.calls.map((c) => String(c[0])).join("")).toContain(REQUIRED_WARNING);
  });

  it("prefers an installed dirgha_science over the vendored snapshot", () => {
    const cwd = vendoredProject();
    const engine = resolveScienceEngine({ cwd, probe: () => "1.2.3", platform: "linux" });
    expect(engine.kind).toBe("installed");
    expect(engine.packageDir).toBeNull();
    expect(engine.note).not.toContain("vendored");
    expect(engine.note).toContain("installed dirgha_science 1.2.3");
  });

  it("refuses to launch, and exits 1, when no engine resolves at all", async () => {
    const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const launch = vi.fn(async () => 0);
    const engine: ScienceEngine = {
      kind: "missing",
      python: "python3",
      module: SCIENCE_MODULE,
      packageDir: null,
      version: null,
      note: "science: engine not found (installed dirgha_science not found and packages/science-kit missing)",
    };
    const code = await runScience([], { cwd: tmpdir() }, { engine, launch });
    expect(code).toBe(1);
    expect(launch).not.toHaveBeenCalled();
    expect(err.mock.calls.map((c) => String(c[0])).join("")).toContain("engine not found");
  });

  it("reports the engine in --version, including the fallback warning", async () => {
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const launch = vi.fn(async () => 0);
    const code = await runScience(
      ["--version"],
      { cwd: tmpdir() },
      { engine: engineOf("vendored", "/tmp/science-kit"), launch },
    );
    expect(code).toBe(0);
    expect(launch).not.toHaveBeenCalled();
    expect(out.mock.calls.map((c) => String(c[0])).join("")).toContain(REQUIRED_WARNING);
  });

  it("names the snapshot commit it was synced from", () => {
    // The warning names a snapshot, so the constant must track the vendored
    // pyproject version; a version bump without a re-sync fails here.
    const pyproject = readFileSync(
      join(workspaceRoot, "packages", "science-kit", "pyproject.toml"),
      "utf8",
    );
    const version = /^version\s*=\s*"([^"]+)"/m.exec(pyproject)?.[1];
    expect(version).toBe("0.1.0");
    expect(VENDORED_SCIENCE_VERSION.startsWith(`${version}-snapshot.`)).toBe(true);
    expect(VENDORED_SCIENCE_VERSION).toMatch(/^0\.1\.0-snapshot\.[0-9a-f]{8}$/);
  });
});
