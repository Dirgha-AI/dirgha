import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runRobot } from "../robot.js";

/**
 * Contract tests for `dirgha robot model import` and `dirgha robot model list`.
 * A model is only imported with its licence text and a provenance record: the
 * refusal reasons here are the same tokens the replay and MCP loaders use, so a
 * bundle that cannot be imported cannot be replayed either.
 */

const cwd = process.cwd();

function captureOutput(): { out: () => string; err: () => string } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation(((chunk: unknown) => {
    out.push(String(chunk));
    return true;
  }) as typeof process.stdout.write);
  vi.spyOn(process.stderr, "write").mockImplementation(((chunk: unknown) => {
    err.push(String(chunk));
    return true;
  }) as typeof process.stderr.write);
  return { out: () => out.join(""), err: () => err.join("") };
}

interface Scratch {
  root: string;
  source: string;
  models: string;
}

async function scratch(): Promise<Scratch> {
  const root = await mkdtemp(join(tmpdir(), "dirgha-model-import-"));
  const source = join(root, "source");
  const models = join(root, "models");
  await mkdir(source, { recursive: true });
  await mkdir(models, { recursive: true });
  await writeFile(join(source, "model.xml"), '<mujoco model="scratch"/>\n', "utf8");
  await writeFile(join(source, "LICENSE"), "Apache-2.0\n", "utf8");
  return { root, source, models };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha robot model import", () => {
  it("imports a licensed bundle and records the provenance", async () => {
    const { source, models } = await scratch();
    const output = captureOutput();

    const code = runRobot(
      ["model", "import", "--from", source, "--name", "scratch_rig", "--licence", "Apache-2.0", "--source", "authored in tests", "--models-dir", models, "--json"],
      { cwd },
    );
    expect(code).toBe(0);

    const summary = JSON.parse(output.out()) as { name: string; licence: string; files: { path: string; sha256: string }[] };
    expect(summary.name).toBe("scratch_rig");
    expect(summary.licence).toBe("Apache-2.0");
    expect(summary.files.map((file) => file.path).sort()).toEqual(["LICENSE", "model.xml"]);

    const target = join(models, "scratch_rig");
    expect((await readdir(target)).sort()).toEqual(["LICENSE", "model.xml", "provenance.json"]);
    const provenance = JSON.parse(await readFile(join(target, "provenance.json"), "utf8")) as {
      schema: string;
      licence: string;
      files: { path: string; sha256: string }[];
    };
    expect(provenance.schema).toBe("dirgha.robot_model/v1");
    expect(provenance.licence).toBe("Apache-2.0");
    expect(provenance.files.every((file) => /^[0-9a-f]{64}$/.test(file.sha256))).toBe(true);
  });

  it("refuses a source without a licence", async () => {
    const { source, models } = await scratch();
    await writeFile(join(source, "LICENSE"), "", "utf8");
    const output = captureOutput();

    const code = runRobot(
      ["model", "import", "--from", source, "--name", "no_licence", "--licence", "Apache-2.0", "--source", "tests", "--models-dir", models, "--json"],
      { cwd },
    );

    expect(code).toBe(2);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("model_licence_missing");
    expect(existsSync(join(models, "no_licence"))).toBe(false);
  });

  it("refuses a source without provenance and no licence flags", async () => {
    const { source, models } = await scratch();
    const output = captureOutput();

    const code = runRobot(
      ["model", "import", "--from", source, "--name", "no_provenance", "--models-dir", models, "--json"],
      { cwd },
    );

    expect(code).toBe(2);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("model_provenance_missing");
  });

  it("takes the licence and source from a provenance file when they are not flags", async () => {
    const { source, models } = await scratch();
    await writeFile(
      join(source, "provenance.json"),
      JSON.stringify({ licence: "CC-BY-4.0", source: "upstream dataset", files: [] }),
      "utf8",
    );
    const output = captureOutput();

    const code = runRobot(
      ["model", "import", "--from", source, "--name", "from_record", "--models-dir", models, "--json"],
      { cwd },
    );

    expect(code).toBe(0);
    const summary = JSON.parse(output.out()) as { licence: string; source: string };
    expect(summary.licence).toBe("CC-BY-4.0");
    expect(summary.source).toBe("upstream dataset");
  });

  it("refuses a source with no model file", async () => {
    const { source, models } = await scratch();
    await writeFile(join(source, "model.xml"), "", "utf8");
    await writeFile(join(source, "second.xml"), "<mujoco model=\"second\"/>\n", "utf8");
    const output = captureOutput();

    const code = runRobot(
      ["model", "import", "--from", source, "--name", "ambiguous", "--licence", "Apache-2.0", "--source", "tests", "--models-dir", models, "--json"],
      { cwd },
    );

    expect(code).toBe(2);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("model_bundle_incomplete");
  });

  it("does not overwrite an existing bundle without --force", async () => {
    const { source, models } = await scratch();
    const args = [
      "model",
      "import",
      "--from",
      source,
      "--name",
      "scratch_rig",
      "--licence",
      "Apache-2.0",
      "--source",
      "tests",
      "--models-dir",
      models,
      "--json",
    ];
    expect(runRobot(args, { cwd })).toBe(0);
    const output = captureOutput();
    expect(runRobot(args, { cwd })).toBe(2);
    expect((JSON.parse(output.out()) as { reason: string }).reason).toBe("model_exists");
    expect(runRobot([...args, "--force"], { cwd })).toBe(0);
  });

  it("lists bundles with their licence and any gap", async () => {
    const { source, models } = await scratch();
    runRobot(
      ["model", "import", "--from", source, "--name", "scratch_rig", "--licence", "Apache-2.0", "--source", "tests", "--models-dir", models, "--json"],
      { cwd },
    );
    const output = captureOutput();

    expect(runRobot(["model", "list", "--models-dir", models, "--json"], { cwd })).toBe(0);
    const listed = JSON.parse(output.out()) as { models: { name: string; licence: string | null; problem: string | null }[] };
    expect(listed.models).toHaveLength(1);
    expect(listed.models[0]).toMatchObject({ name: "scratch_rig", licence: "Apache-2.0", problem: null });
  });

  it("requires --name and --from", () => {
    const output = captureOutput();
    expect(runRobot(["model", "import", "--from", "/tmp/x"], { cwd })).toBe(2);
    expect(output.err()).toContain("--name");
    expect(runRobot(["model", "import", "--name", "x"], { cwd })).toBe(2);
  });

  it("rejects an unknown model command", () => {
    const output = captureOutput();
    expect(runRobot(["model", "publish"], { cwd })).toBe(2);
    expect(output.err()).toContain('unknown command "publish"');
  });
});
