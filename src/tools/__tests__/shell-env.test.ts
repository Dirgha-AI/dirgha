import { describe, expect, it } from "vitest";
import {
  SHELL_ENV_ALLOWLIST_ENV,
  resolveShellEnv,
  shellTool,
} from "../shell.js";
import type { ToolContext } from "../registry.js";

function ctx(cwd: string, env: Record<string, string>): ToolContext {
  return {
    cwd,
    env,
    sessionId: "sess-shell-env",
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  } as ToolContext;
}

describe("shell environment allowlist", () => {
  it("keeps the scrubbed base env and only adds explicitly allowlisted host names", () => {
    const resolved = resolveShellEnv({ PATH: "/base" }, undefined, {
      PATH: "/host",
      HOME: "/home/tester",
      UNLISTED_SECRET: "do-not-copy",
      [SHELL_ENV_ALLOWLIST_ENV]: "HOME, MISSING",
    });
    expect(resolved).toEqual({ env: { PATH: "/base", HOME: "/home/tester" } });
  });

  it("forwards host API_KEY variables by default and keeps other credentials scrubbed", () => {
    const resolved = resolveShellEnv({ PATH: "/base" }, undefined, {
      PATH: "/host",
      API_KEY: "key-value",
      FIRECRAWL_API_KEY: "fc-value",
      API_TOKEN: "token-value",
      SECRET_THING: "secret-value",
    });
    expect(resolved).toEqual({
      env: {
        PATH: "/base",
        API_KEY: "key-value",
        FIRECRAWL_API_KEY: "fc-value",
      },
    });
  });

  it("merges per-call variables, overriding the base env", () => {
    const resolved = resolveShellEnv(
      { PATH: "/base", KEEP: "yes" },
      { FOO: "bar", KEEP: "override" },
      {},
    );
    expect(resolved).toEqual({ env: { PATH: "/base", KEEP: "override", FOO: "bar" } });
  });

  it("rejects invalid names and non-string values instead of forwarding them", () => {
    expect("error" in resolveShellEnv({}, undefined, { [SHELL_ENV_ALLOWLIST_ENV]: "A-B" })).toBe(true);
    expect("error" in resolveShellEnv({}, { "A-B": "x" }, {})).toBe(true);
    expect("error" in resolveShellEnv({}, { FOO: 1 as unknown as string }, {})).toBe(true);
    expect("error" in resolveShellEnv({}, null, {})).toBe(true);
    expect("error" in resolveShellEnv({}, ["FOO"], {})).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "passes per-call env to the command and does not leak other host variables",
    async () => {
      process.env.DIRGHA_SHELL_ENV_HOST_ONLY = "host-secret";
      try {
        const context = ctx(process.cwd(), { PATH: process.env.PATH ?? "/usr/bin:/bin" });
        const withEnv = await shellTool.execute(
          { command: "printf '%s' \"$DIRGHA_SHELL_ENV_VALUE\"", env: { DIRGHA_SHELL_ENV_VALUE: "from-call" } },
          context,
        );
        expect(withEnv.isError).toBe(false);
        expect(withEnv.content).toContain("from-call");

        const hidden = await shellTool.execute(
          { command: "printf '%s' \"${DIRGHA_SHELL_ENV_HOST_ONLY-unset}\"" },
          context,
        );
        expect(hidden.content).toContain("unset");
        expect(hidden.content).not.toContain("host-secret");
      } finally {
        delete process.env.DIRGHA_SHELL_ENV_HOST_ONLY;
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "passes only allowlisted host variables through to the command",
    async () => {
      const previousAllow = process.env[SHELL_ENV_ALLOWLIST_ENV];
      process.env.DIRGHA_SHELL_ENV_ALLOW_TEST = "allowed-value";
      process.env[SHELL_ENV_ALLOWLIST_ENV] = previousAllow
        ? `${previousAllow},DIRGHA_SHELL_ENV_ALLOW_TEST`
        : "DIRGHA_SHELL_ENV_ALLOW_TEST";
      try {
        const result = await shellTool.execute(
          { command: "printf '%s' \"$DIRGHA_SHELL_ENV_ALLOW_TEST\"" },
          ctx(process.cwd(), { PATH: process.env.PATH ?? "/usr/bin:/bin" }),
        );
        expect(result.isError).toBe(false);
        expect(result.content).toContain("allowed-value");
      } finally {
        delete process.env.DIRGHA_SHELL_ENV_ALLOW_TEST;
        if (previousAllow === undefined) delete process.env[SHELL_ENV_ALLOWLIST_ENV];
        else process.env[SHELL_ENV_ALLOWLIST_ENV] = previousAllow;
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "leaves a host *_API_KEY variable readable inside the command",
    async () => {
      const previous = process.env.FIRECRAWL_API_KEY;
      process.env.FIRECRAWL_API_KEY = "fc-bench-key";
      try {
        const result = await shellTool.execute(
          { command: "printf '%s' \"${FIRECRAWL_API_KEY-unset}\"" },
          ctx(process.cwd(), { PATH: process.env.PATH ?? "/usr/bin:/bin" }),
        );
        expect(result.isError).toBe(false);
        expect(result.content).toContain("fc-bench-key");
      } finally {
        if (previous === undefined) delete process.env.FIRECRAWL_API_KEY;
        else process.env.FIRECRAWL_API_KEY = previous;
      }
    },
  );

  it("reports an invalid env map as a tool error without spawning", async () => {
    const result = await shellTool.execute(
      { command: "echo should-not-run", env: { "BAD-NAME": "x" } },
      ctx(process.cwd(), { PATH: process.env.PATH ?? "/usr/bin:/bin" }),
    );
    expect(result.isError).toBe(true);
    expect(result.content).toContain("invalid variable name");
  });
});
