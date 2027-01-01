import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TEMPLATES, scaffoldSubcommand } from "../scaffold.js";
import { capture } from "./capture-stdio.js";

const dirs: string[] = [];

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-scaffold-cli-"));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) {
    await rm(dirs.pop()!, { recursive: true, force: true });
  }
});

describe("dirgha scaffold", () => {
  it("prints usage and the template list for --help", async () => {
    const { code, out } = await capture(() => scaffoldSubcommand.run(["--help"], { cwd: process.cwd() }));
    expect(code).toBe(0);
    expect(out).toContain('dirgha scaffold "<prompt>"');
    for (const template of TEMPLATES) expect(out).toContain(template.id);
  });

  it("requires a prompt or template, and rejects an unknown template", async () => {
    const empty = await capture(() => scaffoldSubcommand.run([], { cwd: process.cwd() }));
    expect(empty.code).toBe(1);
    expect(empty.err).toContain('dirgha scaffold "<prompt>"');

    const unknown = await capture(() =>
      scaffoldSubcommand.run(["--template=nope", "--no-install"], { cwd: process.cwd() }),
    );
    expect(unknown.code).toBe(1);
    expect(unknown.err).toContain("unknown template: nope");
  });

  it("scaffolds a skeleton into the target directory and renames the package", async () => {
    const target = await tempDir();
    const { code, out } = await capture(() =>
      scaffoldSubcommand.run(
        ["todo app with react", "--name=demo-todo", `--target=${target}`, "--no-install", "--json"],
        { cwd: target },
      ),
    );
    expect(code).toBe(0);
    const events = out
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { event: string; template?: string; name?: string });
    expect(events[0]?.event).toBe("scaffold:start");
    expect(events[0]?.template).toBe("vite-react");
    expect(events.at(-1)?.event).toBe("scaffold:done");

    const projectDir = join(target, "demo-todo");
    await expect(stat(projectDir)).resolves.toBeTruthy();
    const pkg = JSON.parse(await readFile(join(projectDir, "package.json"), "utf8")) as {
      name: string;
      version: string;
    };
    expect(pkg.name).toBe("demo-todo");
    expect(pkg.version).toBe("0.0.1");
  });

  it("refuses to overwrite an existing target directory", async () => {
    const target = await tempDir();
    await capture(() =>
      scaffoldSubcommand.run(
        ["api server", "--name=dupe", `--target=${target}`, "--no-install"],
        { cwd: target },
      ),
    );
    const second = await capture(() =>
      scaffoldSubcommand.run(["api server", "--name=dupe", `--target=${target}`, "--no-install"], {
        cwd: target,
      }),
    );
    expect(second.code).toBe(1);
    expect(second.err).toContain("target already exists");
  });

  it("rejects a project name containing a path separator", async () => {
    const target = await tempDir();
    await expect(
      scaffoldSubcommand.run(
        ["todo", "--name=../escape", `--target=${target}`, "--no-install"],
        { cwd: target },
      ),
    ).rejects.toThrow(/must not contain path separators/);
  });
});
