import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { doctorSubcommand } from "../doctor.js";
import { signStackArtifact } from "../../../stack/artifacts.js";

const PROVIDER_ENV = [
  "NVIDIA_API_KEY",
  "OPENROUTER_API_KEY",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
] as const;

interface DoctorLine {
  name: string;
  status: string;
  detail: string;
}

function parseNdjson(text: string): DoctorLine[] {
  return text
    .split("\n")
    .filter((line) => line.trim().startsWith("{"))
    .flatMap((line) => {
      const parsed = JSON.parse(line) as DoctorLine | { data?: { checks?: DoctorLine[] } };
      if ("data" in parsed && Array.isArray(parsed.data?.checks)) return parsed.data.checks;
      return [parsed as DoctorLine];
    });
}

describe("dirgha doctor --strict with a stack present", () => {
  let directory: string;
  let savedEnv: Map<string, string | undefined>;

  beforeEach(async () => {
    savedEnv = new Map(PROVIDER_ENV.map((name) => [name, process.env[name]]));
    for (const name of PROVIDER_ENV) delete process.env[name];
    directory = await mkdtemp(join(tmpdir(), "dirgha-doctor-stack-"));
    const { privateKey } = generateKeyPairSync("ed25519");
    const privatePem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const bytes = Buffer.from("pinned lokahi wheel bytes\n");
    await writeFile(join(directory, "lokahi.bin"), bytes);
    await writeFile(join(directory, "dirgha.stack.json"), JSON.stringify({
      stack: "dirgha/1",
      profile: "developer",
      modules: { lokahi: { version: "^1.3.3", api: 1 } },
      policy: { pack: "solo/1", mode: "advisory" },
      evidence: { receipt: "dirgha.decision-receipt/1" },
      controlPlane: { enabled: false },
    }), "utf8");
    await writeFile(join(directory, "modules.json"), JSON.stringify([{
      name: "lokahi",
      version: "1.3.3",
      apiVersion: 1,
      capabilities: ["policy.evaluate"],
      artifact: { ...signStackArtifact(bytes, privatePem, "release-key"), path: "lokahi.bin" },
      source: { repository: "lokahi", commit: "355ff48a8ed10c81068d2da18bdc523b33aa16d5" },
    }]), "utf8");
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    for (const name of PROVIDER_ENV) {
      const value = savedEnv.get(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  async function runDoctor(): Promise<{ code: number; lines: DoctorLine[] }> {
    const chunks: string[] = [];
    const spy = vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      chunks.push(String(chunk));
      return true;
    });
    const code = await doctorSubcommand.run(["--json", "--strict"], { cwd: directory });
    spy.mockRestore();
    return { code, lines: parseNdjson(chunks.join("")) };
  }

  it("passes every stack check on the good stack", { timeout: 60_000 }, async () => {
    const { lines } = await runDoctor();
    const stackLines = lines.filter((line) => line.name.startsWith("stack"));
    expect(stackLines.length).toBeGreaterThan(0);
    expect(stackLines.filter((line) => line.status === "fail")).toEqual([]);
    expect(stackLines).toContainEqual(
      expect.objectContaining({ name: "stack.content:lokahi", status: "pass" }),
    );
  });

  it("exits non-zero naming the artifact when one byte is mutated", { timeout: 60_000 }, async () => {
    const bytes = await readFile(join(directory, "lokahi.bin"));
    const mutated = Buffer.from(bytes);
    mutated[0] = mutated[0]! ^ 0xff;
    await writeFile(join(directory, "lokahi.bin"), mutated);
    const { code, lines } = await runDoctor();
    expect(code).toBe(1);
    const content = lines.find((line) => line.name === "stack.content:lokahi");
    expect(content?.status).toBe("fail");
    expect(content?.detail).toContain("lokahi");
    expect(content?.detail).toContain("digest mismatch");
  });
});
