import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parsePatch, reviewSubcommand } from "../review.js";
import { capture } from "./capture-stdio.js";

const dirs: string[] = [];

afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

async function repoWithFile(path: string, content: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-review-test-"));
  dirs.push(dir);
  spawnSync("git", ["init", "-q"], { cwd: dir });
  const target = join(dir, path);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, "utf8");
  return dir;
}

const PATCH = `diff --git a/packages/control-plane/src/http/contract.ts b/packages/control-plane/src/http/contract.ts
--- a/packages/control-plane/src/http/contract.ts
+++ b/packages/control-plane/src/http/contract.ts
@@ -1 +1,2 @@
 export const contract = {};
+export const extra = 1;
`;

describe("dirgha review", () => {
  it("classifies touched files by area and gate", () => {
    const files = parsePatch(
      `diff --git a/migrations/0001_x.sql b/migrations/0001_x.sql\n--- a/migrations/0001_x.sql\n+++ b/migrations/0001_x.sql\n@@ -0,0 +1 @@\n+CREATE TABLE t (id INTEGER);\n` +
        `diff --git a/src/safety/policy.ts b/src/safety/policy.ts\n--- a/src/safety/policy.ts\n+++ b/src/safety/policy.ts\n@@ -1 +1 @@\n-old\n+new\n`,
    );
    expect(files.map((file) => [file.path, file.area])).toEqual([
      ["migrations/0001_x.sql", "migrations"],
      ["src/safety/policy.ts", "safety"],
    ]);
    expect(files.find((file) => file.area === "safety")?.additions).toBe(1);
    const comment = parsePatch(
      `diff --git a/migrations/0001.sql b/migrations/0001.sql\n--- a/migrations/0001.sql\n+++ b/migrations/0001.sql\n@@ -1,2 +1,1 @@\n--- old comment\n-CREATE TABLE t (id INTEGER);\n`,
    );
    expect(comment.map((file) => [file.path, file.deletions])).toEqual([["migrations/0001.sql", 2]]);
  });

  it("reviews an applying patch without modifying the working tree", async () => {
    const dir = await repoWithFile("packages/control-plane/src/http/contract.ts", "export const contract = {};\n");
    const patchPath = join(dir, "change.patch");
    await writeFile(patchPath, PATCH, "utf8");
    const res = await capture(() => reviewSubcommand.run([patchPath, "--json"], { cwd: dir }));
    expect(res.code).toBe(0);
    const envelope = JSON.parse(res.out) as {
      ok: boolean;
      data: { applies: boolean; verdict: string; files: Array<{ path: string; area: string }>; notes: string[] };
    };
    expect(envelope.ok).toBe(true);
    expect(envelope.data.applies).toBe(true);
    expect(envelope.data.verdict).toBe("ready");
    expect(envelope.data.files[0]).toMatchObject({ path: "packages/control-plane/src/http/contract.ts", area: "api-contract" });
    expect(envelope.data.notes.join(" ")).toContain("contract");
    expect(await readFile(join(dir, "packages/control-plane/src/http/contract.ts"), "utf8")).toBe(
      "export const contract = {};\n",
    );
  });

  it("blocks a patch that does not apply cleanly", async () => {
    const dir = await repoWithFile("packages/control-plane/src/http/contract.ts", "export const somethingElse = 1;\n");
    const patchPath = join(dir, "change.patch");
    await writeFile(patchPath, PATCH, "utf8");
    const res = await capture(() => reviewSubcommand.run([patchPath, "--json"], { cwd: dir }));
    expect(res.code).toBe(1);
    const envelope = JSON.parse(res.out) as { ok: boolean; error: { code: string }; data: { applies: boolean; verdict: string } };
    expect(envelope.ok).toBe(false);
    expect(envelope.error.code).toBe("VERIFICATION_FAILED");
    expect(envelope.data.applies).toBe(false);
    expect(envelope.data.verdict).toBe("blocked");
  });

  it("reports usage errors", async () => {
    const res = await capture(() => reviewSubcommand.run([], { cwd: process.cwd() }));
    expect(res.code).toBe(2);
    expect(res.out).toContain("review needs exactly one <patch-file>");
  });
});
