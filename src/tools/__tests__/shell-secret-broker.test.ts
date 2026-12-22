/**
 * Shell tool secret-broker paths.
 *
 * The sandbox branch merges brokered grants (P3-12). The direct-spawn
 * branch (sandbox policy `off`) deliberately never consults the broker:
 * a command run without containment sees only the scrubbed host env, so
 * this suite proves the broker secret is absent there even when a grant
 * exists. The sandbox branch is exercised with a recording adapter so the
 * env handed to the child is observable without spawning bwrap/Seatbelt.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import { shellTool } from "../shell.js";
import type { ToolContext } from "../registry.js";
import { SecretBroker } from "../../safety/sandbox/secrets.js";
import type {
  SandboxAdapter,
  SandboxExecOptions,
  SandboxResult,
} from "../../safety/sandbox/iface.js";

const SENTINEL = "TEST_SENTINEL_SHELL_VALUE_do-not-log";
const SESSION = "sess-shell-1";
const INV = "call-shell-1";
const NAME = "TEST_API_TOKEN";
const SCRUBBED_ENV = { PATH: "/usr/bin:/bin" };

class RecordingSandbox implements SandboxAdapter {
  readonly platform = "linux-bwrap" as const;
  calls: SandboxExecOptions[] = [];
  async available(): Promise<boolean> {
    return true;
  }
  async exec(opts: SandboxExecOptions): Promise<SandboxResult> {
    this.calls.push(opts);
    return { stdout: "OK\n", stderr: "", exitCode: 0, timedOut: false, platform: "linux-bwrap" };
  }
}

function brokerWithGrant(): SecretBroker {
  const broker = new SecretBroker();
  broker.register(SESSION, NAME, SENTINEL);
  broker.grant(SESSION, INV, NAME);
  return broker;
}

function context(overrides: Partial<ToolContext>): ToolContext {
  return {
    cwd: process.cwd(),
    env: SCRUBBED_ENV,
    sessionId: SESSION,
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
    ...overrides,
  } as ToolContext;
}

describe("shell secret broker", () => {
  it.skipIf(process.platform === "win32")(
    "direct spawn never consults the broker, even with a grant",
    async () => {
      const broker = brokerWithGrant();
      const result = await shellTool.execute(
        { command: `printenv ${NAME} || echo ABSENT` },
        context({ secretBroker: broker, invocationId: INV }),
      );
      expect(result.content).toContain("ABSENT");
      expect(result.content).not.toContain(SENTINEL);
    },
  );

  it("sandbox branch passes a granted secret to this invocation only", async () => {
    const broker = brokerWithGrant();
    const sandbox = new RecordingSandbox();

    const granted = await shellTool.execute(
      { command: "true" },
      context({ sandbox, sandboxMode: "auto", secretBroker: broker, invocationId: INV }),
    );
    expect(granted.isError).toBe(false);
    expect(sandbox.calls[0]!.env[NAME]).toBe(SENTINEL);

    const ungranted = await shellTool.execute(
      { command: "true" },
      context({
        sandbox,
        sandboxMode: "auto",
        secretBroker: broker,
        invocationId: "call-shell-other",
      }),
    );
    expect(ungranted.isError).toBe(false);
    expect(sandbox.calls[1]!.env[NAME]).toBeUndefined();
  });
});
