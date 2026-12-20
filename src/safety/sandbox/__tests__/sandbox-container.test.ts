/**
 * CLI-07: OS-sandbox adapter tests for the container tier, argv-only contract
 * and profile policy. Nothing here spawns a real runtime: the availability
 * probe and the command runner are both injected fakes, so the suite is
 * deterministic on any host.
 */

import { describe, expect, it } from "vitest";
import {
  ContainerSandbox,
  buildContainerArgv,
  type ContainerProbe,
} from "../container.js";
import {
  ArgvContractError,
  assertArgvOnly,
  rejectShellWrappers,
} from "../argv.js";
import {
  DEFAULT_SANDBOX_PROFILE,
  resolveSandboxProfile,
} from "../profile.js";
import type { SandboxExecOptions, SandboxResult } from "../iface.js";

function baseOpts(over: Partial<SandboxExecOptions> = {}): SandboxExecOptions {
  return {
    command: ["ls", "-la"],
    cwd: "/work/project",
    env: {},
    networkAllowed: false,
    timeoutMs: 1_000,
    ...over,
  };
}

const AVAILABLE: ContainerProbe = {
  runtime: "docker",
  reason: "container runtime \"docker\" is available",
};
const MISSING: ContainerProbe = {
  runtime: null,
  reason: "no container runtime answered (docker, podman)",
};

describe("argv-only contract", () => {
  it("rejects a bare string command", () => {
    expect(() => assertArgvOnly("ls -la")).toThrow(ArgvContractError);
  });

  it("rejects an empty argv", () => {
    expect(() => assertArgvOnly([])).toThrow(/at least a program/);
  });

  it("rejects non-string elements and NUL bytes", () => {
    expect(() => assertArgvOnly(["ls", 1 as never])).toThrow(/must be a string/);
    expect(() => assertArgvOnly(["ls", "a\u0000b"])).toThrow(/NUL/);
  });

  it("accepts ordinary argv including arguments with spaces", () => {
    expect(() => assertArgvOnly(["grep", "a b", "file"])).not.toThrow();
  });

  it("rejects sh -c and cmd /c string wrappers", () => {
    expect(() => rejectShellWrappers(["sh", "-c", "rm -rf /"])).toThrow(
      /wraps a string in a shell/,
    );
    expect(() => rejectShellWrappers(["cmd", "/c", "dir"])).toThrow(
      /wraps a string in a shell/,
    );
    expect(() =>
      rejectShellWrappers(["powershell", "-Command", "Get-Process"]),
    ).toThrow(/wraps a string in a shell/);
  });

  it("allows a shell running a script path as data", () => {
    expect(() => rejectShellWrappers(["bash", "script.sh"])).not.toThrow();
  });
});

describe("sandbox profiles", () => {
  it("defaults to workspace-write", () => {
    expect(DEFAULT_SANDBOX_PROFILE).toBe("workspace-write");
  });

  it("read-only makes only the scratch dir writable", () => {
    const plan = resolveSandboxProfile({
      profile: "read-only",
      cwd: "/work/project",
      scratchDir: "/tmp/run",
    });
    expect(plan.readOnlyPaths).toEqual(["/work/project"]);
    expect(plan.writablePaths).toEqual(["/tmp/run"]);
  });

  it("workspace-write makes the cwd and scratch writable", () => {
    const plan = resolveSandboxProfile({
      cwd: "/work/project",
      scratchDir: "/tmp/run",
    });
    expect(plan.profile).toBe("workspace-write");
    expect(plan.writablePaths).toEqual(["/work/project", "/tmp/run"]);
  });

  it("fails closed on an unknown profile", () => {
    expect(() =>
      resolveSandboxProfile({ profile: "root-write" as never, cwd: "/w", scratchDir: "/t" }),
    ).toThrow(/Unknown sandbox profile/);
  });
});

describe("container argv builder", () => {
  it("denies network and mounts only the profile's paths", () => {
    const argv = buildContainerArgv({
      runtime: "docker",
      image: "node:22-alpine",
      profile: "read-only",
      cwd: "/work/project",
      scratchDir: "/tmp/run",
      networkAllowed: false,
      command: ["ls", "-la"],
    });
    expect(argv.slice(0, 4)).toEqual(["docker", "run", "--rm", "--init"]);
    expect(argv).toContain("--network");
    expect(argv[argv.indexOf("--network") + 1]).toBe("none");
    expect(argv).toContain("/tmp/run:/tmp/run:rw");
    expect(argv).toContain("/work/project:/work/project:ro");
    // The image precedes the command, and the command is untouched at the tail.
    expect(argv.slice(-3)).toEqual(["node:22-alpine", "ls", "-la"]);
  });

  it("opens bridge network only when explicitly allowed", () => {
    const argv = buildContainerArgv({
      runtime: "podman",
      image: "node:22-alpine",
      profile: "workspace-write",
      cwd: "/work/project",
      networkAllowed: true,
      command: ["make"],
    });
    expect(argv[argv.indexOf("--network") + 1]).toBe("bridge");
  });

  it("refuses a shell-wrapped command", () => {
    expect(() =>
      buildContainerArgv({
        runtime: "docker",
        image: "node:22-alpine",
        profile: "workspace-write",
        cwd: "/work/project",
        networkAllowed: false,
        command: ["sh", "-c", "echo hi"],
      }),
    ).toThrow(ArgvContractError);
  });
});

describe("container adapter", () => {
  it("reports unavailable with a reason when no runtime answers", async () => {
    const sandbox = new ContainerSandbox({ image: "node:22-alpine", probe: () => MISSING });
    const desc = await sandbox.describe();
    expect(desc.available).toBe(false);
    expect(desc.reason).toMatch(/no container runtime/);
    await expect(sandbox.exec(baseOpts())).rejects.toThrow(/Refusing to run it uncontained/);
  });

  it("reports unavailable when a runtime exists but no image is configured", async () => {
    const sandbox = new ContainerSandbox({ probe: () => AVAILABLE });
    const desc = await sandbox.describe();
    expect(desc.available).toBe(false);
    expect(desc.reason).toMatch(/no image is configured/);
  });

  it("runs through the injected runner with a contained argv", async () => {
    let seen: SandboxExecOptions | null = null;
    const sandbox = new ContainerSandbox({
      image: "node:22-alpine",
      probe: () => AVAILABLE,
      run: async (opts) => {
        seen = opts;
        const result: SandboxResult = {
          stdout: "ok",
          stderr: "",
          exitCode: 0,
          timedOut: false,
          platform: "container",
        };
        return result;
      },
    });
    const result = await sandbox.exec(baseOpts({ command: ["echo", "hi"] }));
    expect(result.platform).toBe("container");
    expect(seen).not.toBeNull();
    expect(seen!.command[0]).toBe("docker");
    expect(seen!.command.slice(-2)).toEqual(["echo", "hi"]);
  });
});
