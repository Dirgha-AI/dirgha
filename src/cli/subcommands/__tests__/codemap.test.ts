import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepoMap } from "../../../repos/codemaps.js";
import { codemapSubcommand } from "../codemap.js";
import { assertHermeticHome, capture } from "./capture-stdio.js";

assertHermeticHome();

const dirs: string[] = [];

async function sampleRepo(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dirgha-codemap-"));
  dirs.push(root);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(
    join(root, "src", "a.ts"),
    'import { b } from "./b";\nexport function a(): number {\n  return b();\n}\n',
    "utf8",
  );
  await writeFile(join(root, "src", "b.ts"), "export function b(): number {\n  return 1;\n}\n", "utf8");
  await writeFile(join(root, "src", "a.test.ts"), 'import { a } from "./a";\nexport const x = a();\n', "utf8");
  await writeFile(join(root, ".env"), "TOKEN=not-read\n", "utf8");
  return root;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("dirgha codemap", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() =>
      codemapSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("Usage: dirgha codemap");
    expect(out).toContain("--dry-run");
    expect(out).toContain("--include-tests");
  });

  it("writes the deterministic map with --out and reports the summary", async () => {
    const root = await sampleRepo();
    const outPath = join(root, "maps", "repo.json");
    const { code, out } = await capture(() =>
      codemapSubcommand.run(["--out", outPath, "--json"], { cwd: root }),
    );
    expect(code).toBe(0);
    const envelope = JSON.parse(out) as {
      ok: boolean;
      data: { out: string; bytes: number; summary: Record<string, number> };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.out).toBe(outPath);
    expect(envelope.data.summary.modules).toBe(2);
    expect(envelope.data.summary.edges).toBe(1);
    expect(envelope.data.summary.tests).toBe(1);
    expect(envelope.data.summary.skipped).toBe(1);

    const map = JSON.parse(await readFile(outPath, "utf8")) as RepoMap;
    expect(map.schema).toBe("dirgha.repomap.v1");
    expect(map.modules.map((m) => m.id)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(map.testMap).toEqual([{ module: "src/a.ts", tests: ["src/a.test.ts"] }]);
    expect(map.misses).toEqual([]);
    expect(map.skipped).toEqual([{ path: ".env", reason: "secret-pattern" }]);
    expect(map.modules[0]!.imports[0]).toMatchObject({
      specifier: "./b",
      resolved: "src/b.ts",
    });
  });

  it("renders the human summary without writing files", async () => {
    const root = await sampleRepo();
    const { code, out } = await capture(() => codemapSubcommand.run([], { cwd: root }));
    expect(code).toBe(0);
    expect(out).toContain("Repository map (");
    expect(out).toContain("  modules:      2");
    expect(out).toContain("  edges:        1");
    expect(out).toContain("  tests:        1");
    expect(out).toContain("  misses:       0");
  });

  it("reports the dry-run plan in text and JSON without writing", async () => {
    const root = await sampleRepo();
    const outPath = join(root, "never-written.json");
    const text = await capture(() =>
      codemapSubcommand.run(["--dry-run", "--out", outPath], { cwd: root }),
    );
    expect(text.code).toBe(0);
    expect(text.out).toContain("Dry run:");
    expect(text.out).toContain(outPath);

    const asJson = await capture(() =>
      codemapSubcommand.run(["--dry-run", "--json"], { cwd: root }),
    );
    expect(asJson.code).toBe(0);
    const envelope = JSON.parse(asJson.out) as {
      ok: boolean;
      data: { dryRun: boolean; out: string | null; bytes: number; summary: { modules: number } };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.dryRun).toBe(true);
    expect(envelope.data.out).toBeNull();
    expect(envelope.data.bytes).toBeGreaterThan(0);
    expect(envelope.data.summary.modules).toBe(2);
    await expect(readFile(outPath, "utf8")).rejects.toThrow();
  });

  it("prints the full map as JSON and includes tests when asked", async () => {
    const root = await sampleRepo();
    const plain = await capture(() => codemapSubcommand.run(["--json"], { cwd: root }));
    expect(plain.code).toBe(0);
    const map = JSON.parse(plain.out) as RepoMap;
    expect(map.schema).toBe("dirgha.repomap.v1");
    expect(map.modules.map((m) => m.id)).toEqual(["src/a.ts", "src/b.ts"]);

    const withTests = await capture(() =>
      codemapSubcommand.run(["--json", "--include-tests"], { cwd: root }),
    );
    expect(withTests.code).toBe(0);
    const full = JSON.parse(withTests.out) as RepoMap;
    expect(full.modules.map((m) => m.id)).toContain("src/a.test.ts");
  });

  it("writes the map with --out in text mode", async () => {
    const root = await sampleRepo();
    const outPath = join(root, "text-map.json");
    const { code, out } = await capture(() =>
      codemapSubcommand.run(["--out", outPath], { cwd: root }),
    );
    expect(code).toBe(0);
    expect(out).toContain(`Wrote ${outPath}`);
    expect(out).toContain("2 modules");
    expect(JSON.parse(await readFile(outPath, "utf8")).schema).toBe("dirgha.repomap.v1");
  });

  it("fails closed on an unreadable root in text and JSON modes", async () => {
    const missing = join(tmpdir(), `dirgha-codemap-missing-${Date.now()}`);
    const text = await capture(() => codemapSubcommand.run([], { cwd: missing }));
    expect(text.code).toBe(1);
    expect(text.err).toContain("codemap failed:");

    const asJson = await capture(() => codemapSubcommand.run(["--json"], { cwd: missing }));
    expect(asJson.code).toBe(1);
    const envelope = JSON.parse(asJson.out) as {
      ok: boolean;
      error: { code: string; message: string };
    };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("INVALID_ARGUMENT");
  });
});
