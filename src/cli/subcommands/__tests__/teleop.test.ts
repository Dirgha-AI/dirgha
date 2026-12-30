import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { teleopSubcommand } from "../teleop.js";
import { capture } from "./capture-stdio.js";

const dirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true });
});

describe("dirgha teleop", () => {
  it("prints usage for --help", async () => {
    const { code, out } = await capture(() =>
      teleopSubcommand.run(["--help"], { cwd: process.cwd() }),
    );
    expect(code).toBe(0);
    expect(out).toContain("dirgha teleop verify <bundle>");
    expect(out).toContain("Exit codes: 0 verified verdict");
  });

  it("requires the verify subcommand and a bundle path", async () => {
    const none = await capture(() => teleopSubcommand.run([], { cwd: process.cwd() }));
    expect(none.code).toBe(2);
    expect(none.err).toContain("missing command");

    const unknown = await capture(() => teleopSubcommand.run(["check"], { cwd: process.cwd() }));
    expect(unknown.code).toBe(2);
    expect(unknown.err).toContain('unknown command "check"');

    const noBundle = await capture(() => teleopSubcommand.run(["verify"], { cwd: process.cwd() }));
    expect(noBundle.code).toBe(2);
    expect(noBundle.err).toContain("expected exactly one <bundle> path");

    const extra = await capture(() =>
      teleopSubcommand.run(["verify", "a", "b"], { cwd: process.cwd() }),
    );
    expect(extra.code).toBe(2);
  });

  it("rejects unknown flags and unreadable key files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-teleop-cli-"));
    dirs.push(dir);

    const unknownFlag = await capture(() =>
      teleopSubcommand.run(["verify", dir, "--bogus=1"], { cwd: dir }),
    );
    expect(unknownFlag.code).toBe(2);
    expect(unknownFlag.err).toContain("unknown flag --bogus");

    const missingKey = await capture(() =>
      teleopSubcommand.run(["verify", dir, "--pubkey=missing.pem"], { cwd: dir }),
    );
    expect(missingKey.code).toBe(2);
    expect(missingKey.err).toContain("cannot read file: missing.pem");
  });

  it("reports a malformed bundle directory as exit code 2", async () => {
    const dir = await mkdtemp(join(tmpdir(), "dirgha-teleop-cli-"));
    dirs.push(dir);
    const { code, err } = await capture(() =>
      teleopSubcommand.run(["verify", dir], { cwd: dir }),
    );
    expect(code).toBe(2);
    expect(err).toContain("malformed bundle");
  });
});
