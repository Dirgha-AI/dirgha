import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildRepoMap, serializeRepoMap, REPOMAP_SCHEMA } from "../codemaps.js";
import { codemapSubcommand } from "../../cli/subcommands/codemap.js";

async function fixture(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "dirgha-codemap-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "bin"), { recursive: true });
  await mkdir(join(root, "vendor"), { recursive: true });
  await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
  await writeFile(join(root, "package.json"), JSON.stringify({ main: "dist/index.js", bin: { x: "bin/x.mjs" } }));
  await writeFile(join(root, "src", "index.ts"), 'import { a } from "./a";\nexport const main = a;\n');
  await writeFile(
    join(root, "src", "a.ts"),
    'import { b } from "./b";\nexport function a() { return b(); }\n',
  );
  await writeFile(
    join(root, "src", "b.ts"),
    'import { a } from "./a";\nexport function b() { return a; }\n',
  );
  await writeFile(
    join(root, "src", "c.ts"),
    'import { gone } from "./gone";\nexport const c = gone;\n',
  );
  await writeFile(join(root, "src", "a.test.ts"), 'import { a } from "./a";\n');
  await writeFile(join(root, "bin", "x.mjs"), "#!/usr/bin/env node\nconsole.log('x');\n");
  await writeFile(join(root, "vendor", "vendored.ts"), "export const v = 1;\n");
  await writeFile(join(root, "node_modules", "pkg", "index.ts"), "export const nope = 1;\n");
  await writeFile(join(root, ".env"), "SECRET=1\n");
  await writeFile(join(root, "src", "key.pem"), ["-----BEGIN", "PRIVATE KEY-----"].join(" ") + "\n");
  return root;
}

const fixed = { now: () => "2026-12-30T00:00:00.000Z", commit: "testcommit" };

afterEach(() => {
  vi.restoreAllMocks();
});

describe("repository codemap", () => {
  it("builds a deterministic sorted map with resolved edges, tests and cycles", async () => {
    const root = await fixture();
    const map = buildRepoMap({ root, ...fixed });
    expect(map.schema).toBe(REPOMAP_SCHEMA);
    expect(map.provenance).toEqual({
      generator: "dirgha-codemap",
      generatedAt: "2026-12-30T00:00:00.000Z",
      commit: "testcommit",
      root: map.provenance.root,
    });
    const ids = map.modules.map((m) => m.id);
    expect(ids).toEqual([...ids].sort());
    expect(ids).toContain("src/index.ts");
    expect(ids).toContain("vendor/vendored.ts");
    expect(ids).not.toContain("node_modules/pkg/index.ts");
    expect(ids).not.toContain("src/key.pem");
    expect(ids).not.toContain(".env");

    const a = map.modules.find((m) => m.id === "src/a.ts")!;
    expect(a.imports).toEqual([{ specifier: "./b", resolved: "src/b.ts" }]);
    expect(a.exports).toContain("a");
    expect(a.definitions).toContain("a");

    expect(map.cycles).toEqual([["src/a.ts", "src/b.ts"]]);
    expect(map.misses).toEqual([
      { from: "src/c.ts", specifier: "./gone", reason: "unresolved-relative-import" },
    ]);
    expect(map.testMap).toEqual([{ module: "src/a.ts", tests: ["src/a.test.ts"] }]);
    expect(map.entryPoints).toEqual(["bin/x.mjs", "src/index.ts"]);
    expect(map.skipped.map((s) => s.path)).toEqual(expect.arrayContaining([".env", "src/key.pem"]));
    expect(map.skipped.every((s) => s.reason === "secret-pattern")).toBe(true);
    expect(map.summary).toMatchObject({ modules: 6, misses: 1, entryPoints: 2, tests: 1 });

    // Byte-identical across runs with the same clock and commit.
    const again = buildRepoMap({ root, ...fixed });
    expect(serializeRepoMap(again)).toBe(serializeRepoMap(map));
  });

  it("omits test modules from the module list by default and includes them on request", async () => {
    const root = await fixture();
    const without = buildRepoMap({ root, ...fixed });
    expect(without.modules.some((m) => m.id === "src/a.test.ts")).toBe(false);
    const withTests = buildRepoMap({ root, ...fixed, includeTests: true });
    expect(withTests.modules.some((m) => m.id === "src/a.test.ts" && m.isTest)).toBe(true);
  });
});

describe("dirgha codemap CLI", () => {
  it("prints JSON, writes --out and honors --dry-run", async () => {
    const root = await fixture();
    const out: string[] = [];
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
      out.push(String(chunk));
      return true;
    });
    expect(await codemapSubcommand.run(["--json"], { cwd: root })).toBe(0);
    const parsed = JSON.parse(out.join("")) as { schema: string; summary: { modules: number } };
    expect(parsed.schema).toBe(REPOMAP_SCHEMA);
    expect(parsed.summary.modules).toBeGreaterThan(0);

    out.length = 0;
    expect(await codemapSubcommand.run(["--out", "map.json", "--dry-run", "--json"], { cwd: root })).toBe(0);
    const dry = JSON.parse(out.join("")) as { ok: boolean; data: { dryRun: boolean; bytes: number } };
    expect(dry.ok).toBe(true);
    expect(dry.data.dryRun).toBe(true);
    expect(dry.data.bytes).toBeGreaterThan(0);
    expect(existsSync(join(root, "map.json"))).toBe(false);

    out.length = 0;
    expect(await codemapSubcommand.run(["--out", "map.json", "--json"], { cwd: root })).toBe(0);
    expect(existsSync(join(root, "map.json"))).toBe(true);
  });
});
