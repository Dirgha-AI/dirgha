import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createLinearAgentSubcommand,
  createShellSessionHandler,
} from "../linear-agent.js";
import { signLinearWebhook } from "../../../integrations/linear-agent.js";

function captureOutput(): { stdout: string; stderr: string; restore(): void } {
  const out: string[] = [];
  const err: string[] = [];
  const outSpy = vi
    .spyOn(process.stdout, "write")
    .mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
  const errSpy = vi
    .spyOn(process.stderr, "write")
    .mockImplementation((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    });
  return {
    get stdout() {
      return out.join("");
    },
    get stderr() {
      return err.join("");
    },
    restore: () => {
      outSpy.mockRestore();
      errSpy.mockRestore();
    },
  };
}

const SECRET = "cli-webhook-secret";
const NOW = 1_800_000_000_000;

function payload(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "AgentSessionEvent",
    action: "created",
    webhookTimestamp: NOW,
    agentSession: {
      id: "session-1",
      issue: { id: "issue-1", identifier: "ENG-123", title: "Fix checkout" },
      promptContext: '<issue identifier="ENG-123">Fix checkout</issue>',
    },
    ...overrides,
  });
}

describe("dirgha linear-agent CLI", () => {
  let dir: string;
  let output: ReturnType<typeof captureOutput>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "dirgha-linear-agent-"));
    output = captureOutput();
  });

  afterEach(async () => {
    output.restore();
    await rm(dir, { recursive: true, force: true });
  });

  it("verifies a signed payload offline", async () => {
    const body = payload();
    const bodyPath = join(dir, "payload.json");
    await writeFile(bodyPath, body, "utf8");
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_WEBHOOK_SECRET: SECRET },
    });
    const code = await sub.run(
      [
        "verify",
        "--body",
        bodyPath,
        "--signature",
        signLinearWebhook(body, SECRET),
        "--now",
        String(NOW),
        "--json",
      ],
      {},
    );
    expect(code).toBe(0);
    expect(JSON.parse(output.stdout)).toEqual({
      valid: true,
      type: "AgentSessionEvent",
      action: "created",
      session_id: "session-1",
      issue_identifier: "ENG-123",
      handled: true,
    });
  });

  it("rejects a bad signature, stale timestamp and missing secret", async () => {
    const body = payload();
    const bodyPath = join(dir, "payload.json");
    await writeFile(bodyPath, body, "utf8");
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_WEBHOOK_SECRET: SECRET },
    });

    const badSig = await sub.run(
      [
        "verify",
        "--body",
        bodyPath,
        "--signature",
        "0".repeat(64),
        "--now",
        String(NOW),
        "--json",
      ],
      {},
    );
    expect(badSig).toBe(1);
    expect(JSON.parse(output.stdout.trim().split("\n").pop() ?? "")).toEqual({
      valid: false,
      error: "invalid_signature",
    });

    const stale = await sub.run(
      [
        "verify",
        "--body",
        bodyPath,
        "--signature",
        signLinearWebhook(body, SECRET),
        "--now",
        String(NOW + 120_000),
        "--json",
      ],
      {},
    );
    expect(stale).toBe(1);
    expect(JSON.parse(output.stdout.trim().split("\n").pop() ?? "")).toEqual({
      valid: false,
      error: "stale_timestamp",
    });

    const noSecret = createLinearAgentSubcommand({ env: {} });
    const missing = await noSecret.run(
      ["verify", "--body", bodyPath, "--signature", "abc"],
      {},
    );
    expect(missing).toBe(1);
    expect(output.stderr).toContain("Missing webhook signing secret");
  });

  it("reports help and unknown commands", async () => {
    const sub = createLinearAgentSubcommand({ env: {} });
    expect(await sub.run(["--help"], {})).toBe(0);
    expect(output.stdout).toContain("dirgha linear-agent");
    expect(output.stdout).toContain("auth");
    expect(output.stdout).toContain("--expected-state");
    expect(output.stdout).toContain("session create");
    expect(await sub.run(["nope"], {})).toBe(1);
    expect(output.stderr).toContain("Unknown linear-agent command 'nope'");
  });

  it("refuses to serve without a secret or Linear credentials", async () => {
    const noSecret = createLinearAgentSubcommand({ env: {} });
    expect(await noSecret.run(["serve"], {})).toBe(1);
    expect(output.stderr).toContain("Missing webhook signing secret");

    const noCreds = createLinearAgentSubcommand({
      env: { LINEAR_WEBHOOK_SECRET: SECRET },
    });
    expect(await noCreds.run(["serve", "--port", "0"], {})).toBe(1);
    expect(output.stderr).toContain("Missing Linear credentials");

    const badPort = createLinearAgentSubcommand({
      env: { LINEAR_WEBHOOK_SECRET: SECRET },
    });
    expect(
      await badPort.run(["serve", "--dry-run", "--port", "99999"], {}),
    ).toBe(1);
    expect(output.stderr).toContain("--port must be an integer");
  });

  it("prints the OAuth authorize URL and app manifest without network", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const sub = createLinearAgentSubcommand({
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const code = await sub.run(
      [
        "auth",
        "--client-id",
        "demo",
        "--redirect-uri",
        "http://127.0.0.1:8787/callback",
        "--state",
        "state-123",
        "--json",
      ],
      {},
    );
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    const out = JSON.parse(output.stdout) as {
      dry_run: boolean;
      actor: string;
      client_id: string;
      redirect_uri: string;
      scopes: string[];
      state: string;
      authorize_url: string;
      manifest: Record<string, unknown>;
    };
    expect(out).toMatchObject({
      dry_run: true,
      actor: "app",
      client_id: "demo",
      redirect_uri: "http://127.0.0.1:8787/callback",
      scopes: ["read", "write", "app:assignable", "app:mentionable"],
      state: "state-123",
    });
    const url = new URL(out.authorize_url);
    expect(`${url.origin}${url.pathname}`).toBe(
      "https://linear.app/oauth/authorize",
    );
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("demo");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:8787/callback",
    );
    expect(url.searchParams.get("scope")).toBe(
      "read,write,app:assignable,app:mentionable",
    );
    expect(url.searchParams.get("state")).toBe("state-123");
    expect(url.searchParams.get("actor")).toBe("app");
    expect(out.manifest).toEqual({
      name: "Dirgha Agent",
      description: "Dirgha Agent - Dirgha agent application for Linear.",
      developer: "Dirgha",
      scopes: ["read", "write", "app:assignable", "app:mentionable"],
      redirectUris: ["http://127.0.0.1:8787/callback"],
      actor: "app",
      webhookEvents: ["AgentSessionEvent"],
    });
  });

  it("supports custom scopes, name and description in the manifest", async () => {
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_CLIENT_ID: "env-client" },
    });
    const code = await sub.run(
      [
        "auth",
        "--scopes",
        "read,app:mentionable",
        "--name",
        "Dirgha Linear",
        "--description",
        "Picks up issues",
        "--redirect-uri",
        "https://agents.example.test/cb",
        "--state",
        "s1",
      ],
      {},
    );
    expect(code).toBe(0);
    expect(output.stdout).toContain(
      "Authorize URL: https://linear.app/oauth/authorize?",
    );
    expect(output.stdout).toContain("Scopes: read, app:mentionable");
    expect(output.stdout).toContain("State: s1");
    expect(output.stdout).toContain('"name": "Dirgha Linear"');
    expect(output.stdout).toContain('"description": "Picks up issues"');
  });

  it("rejects missing client id, bad scopes and a missing client secret", async () => {
    const noClient = createLinearAgentSubcommand({ env: {} });
    expect(await noClient.run(["auth", "--json"], {})).toBe(1);
    expect(output.stderr).toContain("requires --client-id");

    const badScopes = createLinearAgentSubcommand({ env: {} });
    expect(
      await badScopes.run(
        ["auth", "--client-id", "demo", "--scopes", "read,bogus"],
        {},
      ),
    ).toBe(1);
    expect(output.stderr).toContain("Unknown Linear OAuth scope");

    const noSecret = createLinearAgentSubcommand({
      env: { LINEAR_CLIENT_ID: "demo" },
    });
    expect(await noSecret.run(["auth", "--code", "code-1"], {})).toBe(1);
    expect(output.stderr).toContain(
      "Missing Linear client secret: set LINEAR_CLIENT_SECRET",
    );
  });

  it("exchanges --code via the injected fetch and redacts tokens", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            access_token: "raw-access-token",
            token_type: "Bearer",
            expires_in: 31570559,
            scope: "read write",
            refresh_token: "raw-refresh-token",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({
      env: {
        LINEAR_CLIENT_ID: "client-1",
        LINEAR_CLIENT_SECRET: "client-secret-1",
      },
      fetchImpl,
    });
    const code = await sub.run(
      [
        "auth",
        "--code",
        "auth-code-1",
        "--redirect-uri",
        "http://127.0.0.1:8787/callback",
        "--json",
      ],
      {},
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.linear.app/oauth/token");
    const params = new URLSearchParams(String(calls[0].init.body));
    expect(Object.fromEntries(params)).toEqual({
      grant_type: "authorization_code",
      code: "auth-code-1",
      client_id: "client-1",
      client_secret: "client-secret-1",
      redirect_uri: "http://127.0.0.1:8787/callback",
    });
    expect(JSON.parse(output.stdout)).toEqual({
      dry_run: false,
      token_type: "Bearer",
      expires_in: 31570559,
      scope: "read write",
      access_token: "<redacted>",
      refresh_token: "<redacted>",
    });
    expect(output.stdout).not.toContain("raw-access-token");
    expect(output.stdout).not.toContain("raw-refresh-token");
    expect(output.stdout).not.toContain("client-secret-1");
    expect(output.stderr).not.toContain("client-secret-1");
  });

  it("reads the client secret from --client-secret-env and reports exchange failures", async () => {
    const failingFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "code expired",
          }),
          {
            status: 400,
          },
        ),
    ) as unknown as typeof fetch;
    const failing = createLinearAgentSubcommand({
      env: {
        LINEAR_CLIENT_ID: "client-1",
        DIRGHA_LINEAR_SECRET: "secret-from-custom-env",
      },
      fetchImpl: failingFetch,
    });
    const failed = await failing.run(
      [
        "auth",
        "--code",
        "code-1",
        "--client-secret-env",
        "DIRGHA_LINEAR_SECRET",
        "--json",
      ],
      {},
    );
    expect(failed).toBe(1);
    expect(output.stderr).toContain("HTTP 400");
    expect(output.stderr).not.toContain("secret-from-custom-env");

    const okFetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            access_token: "tok-secret",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "read",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ) as unknown as typeof fetch;
    const okSub = createLinearAgentSubcommand({
      env: {
        LINEAR_CLIENT_ID: "client-1",
        DIRGHA_LINEAR_SECRET: "secret-from-custom-env",
      },
      fetchImpl: okFetch,
    });
    const ok = await okSub.run(
      [
        "auth",
        "--code",
        "code-1",
        "--client-secret-env",
        "DIRGHA_LINEAR_SECRET",
        "--redirect-uri",
        "http://127.0.0.1:8787/callback",
      ],
      {},
    );
    expect(ok).toBe(0);
    expect(output.stdout).toContain("token_type: Bearer");
    expect(output.stdout).toContain("expires_in: 3600");
    expect(output.stdout).toContain("scope: read");
    expect(output.stdout).toContain("access_token: <redacted>");
    expect(output.stdout).not.toContain("tok-secret");
    expect(output.stdout).not.toContain("secret-from-custom-env");
  });

  it("refuses --client-secret-env names outside LINEAR_ or DIRGHA_LINEAR_", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const sub = createLinearAgentSubcommand({
      env: {
        LINEAR_CLIENT_ID: "client-1",
        MY_LINEAR_SECRET: "secret-from-custom-env",
      },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const code = await sub.run(
      [
        "auth",
        "--code",
        "code-1",
        "--client-secret-env",
        "MY_LINEAR_SECRET",
        "--json",
      ],
      {},
    );
    expect(code).toBe(1);
    expect(output.stderr).toContain(
      "must name an environment variable starting with LINEAR_ or DIRGHA_LINEAR_",
    );
    expect(output.stderr).not.toContain("secret-from-custom-env");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("verifies --expected-state before exchanging --code", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            access_token: "raw-token",
            token_type: "Bearer",
            expires_in: 3600,
            scope: "read",
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    ) as unknown as typeof fetch;
    const env = {
      LINEAR_CLIENT_ID: "client-1",
      LINEAR_CLIENT_SECRET: "client-secret-1",
    };

    const matching = createLinearAgentSubcommand({ env, fetchImpl });
    const ok = await matching.run(
      [
        "auth",
        "--code",
        "code-1",
        "--state",
        "state-abc",
        "--expected-state",
        "state-abc",
        "--json",
      ],
      {},
    );
    expect(ok).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(JSON.parse(output.stdout)).toMatchObject({
      dry_run: false,
      access_token: "<redacted>",
    });

    const mismatchFetch = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const mismatch = createLinearAgentSubcommand({
      env,
      fetchImpl: mismatchFetch as unknown as typeof fetch,
    });
    const bad = await mismatch.run(
      [
        "auth",
        "--code",
        "code-1",
        "--state",
        "state-wrong",
        "--expected-state",
        "state-abc",
        "--json",
      ],
      {},
    );
    expect(bad).toBe(1);
    expect(output.stderr).toContain("OAuth state mismatch");
    expect(mismatchFetch).not.toHaveBeenCalled();

    const missingState = createLinearAgentSubcommand({
      env,
      fetchImpl: mismatchFetch as unknown as typeof fetch,
    });
    const missing = await missingState.run(
      ["auth", "--code", "code-1", "--expected-state", "state-abc", "--json"],
      {},
    );
    expect(missing).toBe(1);
    expect(output.stderr).toContain("OAuth state mismatch");
    expect(mismatchFetch).not.toHaveBeenCalled();

    const noCode = createLinearAgentSubcommand({ env });
    const dryRun = await noCode.run(
      ["auth", "--expected-state", "state-abc"],
      {},
    );
    expect(dryRun).toBe(1);
    expect(output.stderr).toContain("--expected-state requires --code");
  });

  it("prints the session mutation and variables without calling Linear", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const sub = createLinearAgentSubcommand({
      env: {},
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const code = await sub.run(
      ["session", "create", "--issue", "issue-1", "--json"],
      {},
    );
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    const out = JSON.parse(output.stdout) as {
      dry_run: boolean;
      operation: string;
      mutation: string;
      variables: { input: Record<string, unknown> };
    };
    expect(out.dry_run).toBe(true);
    expect(out.operation).toBe("agentSessionCreateOnIssue");
    expect(out.variables).toEqual({ input: { issueId: "issue-1" } });
    expect(out.mutation).toContain(
      "mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!)",
    );
    expect(out.mutation).toContain("agentSessionCreateOnIssue(input: $input)");
  });

  it("prints a human dry run for comment sessions and validates the target", async () => {
    const sub = createLinearAgentSubcommand({ env: {} });
    expect(
      await sub.run(["session", "create", "--comment", "comment-1"], {}),
    ).toBe(0);
    expect(output.stdout).toContain("[dry-run] agentSessionCreateOnComment");
    expect(output.stdout).toContain('{"input":{"commentId":"comment-1"}}');
    expect(output.stdout).toContain(
      "mutation AgentSessionCreateOnComment($input: AgentSessionCreateOnComment!)",
    );

    const none = createLinearAgentSubcommand({ env: {} });
    expect(await none.run(["session", "create"], {})).toBe(1);
    expect(output.stderr).toContain("issueId or commentId is required");

    const both = createLinearAgentSubcommand({ env: {} });
    expect(
      await both.run(
        ["session", "create", "--issue", "i", "--comment", "c"],
        {},
      ),
    ).toBe(1);
    expect(output.stderr).toContain("not both");

    const badSession = createLinearAgentSubcommand({ env: {} });
    expect(await badSession.run(["session", "nope"], {})).toBe(1);
    expect(output.stderr).toContain("Unknown linear-agent session command");
  });

  it("applies session creation with --apply and requires credentials", async () => {
    const noCreds = createLinearAgentSubcommand({ env: {} });
    expect(
      await noCreds.run(
        ["session", "create", "--issue", "issue-1", "--apply"],
        {},
      ),
    ).toBe(1);
    expect(output.stderr).toContain("Missing Linear credentials");

    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ init: init ?? {} });
        return new Response(
          JSON.stringify({
            data: {
              agentSessionCreateOnIssue: {
                success: true,
                agentSession: { id: "session-9" },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_ACCESS_TOKEN: "token-1" },
      fetchImpl,
    });
    const code = await sub.run(
      ["session", "create", "--issue", "issue-1", "--apply", "--json"],
      {},
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(payload.query).toContain("agentSessionCreateOnIssue(input: $input)");
    expect(payload.variables).toEqual({ input: { issueId: "issue-1" } });
    expect(JSON.parse(output.stdout)).toEqual({
      dry_run: false,
      applied: true,
      operation: "agentSessionCreateOnIssue",
      session_id: "session-9",
      variables: { input: { issueId: "issue-1" } },
    });
  });

  it("prints a complete activity mutation without network by default", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const sub = createLinearAgentSubcommand({
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    const code = await sub.run(
      [
        "activity",
        "session-1",
        "--type",
        "thought",
        "--body",
        "Inspecting the issue",
        "--ephemeral",
        "--json",
      ],
      {},
    );
    expect(code).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(JSON.parse(output.stdout)).toMatchObject({
      dry_run: true,
      operation: "agentActivityCreate",
      variables: {
        input: {
          agentSessionId: "session-1",
          content: { type: "thought", body: "Inspecting the issue" },
          ephemeral: true,
        },
      },
    });
  });

  it("applies an Agent API activity with OAuth auth and reports its server id", async () => {
    const calls: Array<RequestInit> = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push(init ?? {});
        return new Response(
          JSON.stringify({
            data: {
              agentActivityCreate: {
                success: true,
                agentActivity: { id: "activity-9" },
              },
            },
          }),
          { status: 200 },
        );
      },
    ) as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_ACCESS_TOKEN: "oauth-actor-token" },
      fetchImpl,
    });
    const code = await sub.run(
      [
        "activity",
        "session-9",
        "--content",
        JSON.stringify({ type: "response", body: "Work complete" }),
        "--signal",
        "continue",
        "--contextual-metadata",
        JSON.stringify({ requestedBy: "operator" }),
        "--activity-id",
        "123e4567-e89b-42d3-a456-426614174000",
        "--apply",
        "--json",
      ],
      {},
    );
    expect(code).toBe(0);
    expect(calls).toHaveLength(1);
    expect((calls[0].headers as Record<string, string>).authorization).toBe(
      "Bearer oauth-actor-token",
    );
    const request = JSON.parse(String(calls[0].body));
    expect(request.query).toContain("agentActivityCreate(input: $input)");
    expect(request.variables).toEqual({
      input: {
        agentSessionId: "session-9",
        content: { type: "response", body: "Work complete" },
        signal: "continue",
        contextualMetadata: { requestedBy: "operator" },
        id: "123e4567-e89b-42d3-a456-426614174000",
      },
    });
    expect(JSON.parse(output.stdout)).toMatchObject({
      applied: true,
      activity_id: "activity-9",
      session_id: "session-9",
    });
  });

  it("rejects contradictory activity publishing flags without network", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_ACCESS_TOKEN: "test-actor-token-not-a-secret" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    for (const mode of [
      ["--apply", "--dry-run"],
      ["--dry-run", "--apply"],
      ["--apply", "--dry-run=true"],
      ["--dry-run=true", "--apply"],
      ["--apply=true", "--dry-run=true"],
      ["--dry-run=true", "--apply=true"],
    ]) {
      expect(
        await sub.run(
          [
            "activity",
            "session-1",
            "--type",
            "thought",
            "--body",
            "Working",
            ...mode,
          ],
          {},
        ),
      ).toBe(1);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(output.stdout).toBe("");
    expect(output.stderr).toContain("--apply cannot be combined with --dry-run");
  });

  it("supports structured action, auth and select activity payloads", async () => {
    for (const [args, expected] of [
      [
        [
          "--type",
          "action",
          "--action",
          "search",
          "--parameter=",
          "--result",
          "",
        ],
        { type: "action", action: "search", parameter: "", result: "" },
      ],
      [
        [
          "--type",
          "elicitation",
          "--body",
          "Authenticate",
          "--signal",
          "auth",
          "--signal-metadata",
          JSON.stringify({ url: "https://example.test/auth" }),
        ],
        { type: "elicitation", body: "Authenticate" },
      ],
      [
        [
          "--type",
          "elicitation",
          "--body",
          "Select",
          "--signal",
          "select",
          "--signal-metadata",
          JSON.stringify({ options: [{ value: "one" }] }),
        ],
        { type: "elicitation", body: "Select" },
      ],
    ] as const) {
      const sub = createLinearAgentSubcommand({ env: {} });
      expect(
        await sub.run(["activity", "session-1", ...args, "--json"], {}),
      ).toBe(0);
      const out = JSON.parse(output.stdout.trim().split("\n").pop()!);
      expect(out.variables.input.content).toEqual(expected);
    }
  });

  it("rejects invalid activity input and applies only with credentials", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const invalid = [
      ["activity", "--type", "thought", "--body", "missing session"],
      ["activity", "s", "--type", "prompt", "--body", "server owned"],
      ["activity", "s", "--content", "{bad json"],
      [
        "activity",
        "s",
        "--content",
        JSON.stringify({ type: "thought", body: "x", typo: true }),
      ],
      [
        "activity",
        "s",
        "--type",
        "elicitation",
        "--body",
        "Authenticate",
        "--signal",
        "auth",
      ],
      [
        "activity",
        "s",
        "--type",
        "response",
        "--body",
        "x",
        "--signal",
        "stop",
      ],
      [
        "activity",
        "s",
        "--type",
        "elicitation",
        "--body",
        "Authenticate",
        "--signal",
        "auth",
        "--signal-metadata",
        JSON.stringify({ url: "https://example.test/auth", userId: "user-1" }),
      ],
      [
        "activity",
        "s",
        "--type",
        "elicitation",
        "--body",
        "Choose",
        "--signal",
        "select",
        "--signal-metadata",
        JSON.stringify({ options: [{ value: "v", label: "" }] }),
      ],
      ["activity", "s", "--type", "response", "--body", "x", "--ephemeral"],
      ["activity", "s", "--type", "thought", "--body", "x", "--typo"],
      ["activity", "s", "--type", "thought", "--body", "x", "--apply"],
    ];
    for (const args of invalid) {
      const sub = createLinearAgentSubcommand({
        env: {},
        fetchImpl: fetchImpl as unknown as typeof fetch,
      });
      expect(await sub.run(args, {}), JSON.stringify(args)).toBe(1);
    }
    expect(output.stderr).toContain("exactly one non-empty session id");
    expect(output.stderr).toContain("prompt is server-owned");
    expect(output.stderr).toContain("--content must be valid JSON");
    expect(output.stderr).toContain("unknown field: typo");
    expect(output.stderr).toContain("signal requires signalMetadata");
    expect(output.stderr).toContain("stop is server-owned");
    expect(output.stderr).toContain("Only thought and action");
    expect(output.stderr).toContain(
      "Unknown linear-agent activity flag: --typo",
    );
    expect(output.stderr).toContain("userId must be a UUID");
    expect(output.stderr).toContain("any label must be nonempty");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("rejects non-string auth providerName JSON before applying", async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error("network should not be called");
    });
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_ACCESS_TOKEN: "test-actor-token-not-a-secret" },
      fetchImpl: fetchImpl as unknown as typeof fetch,
    });
    for (const providerName of [null, 42]) {
      expect(
        await sub.run(
          [
            "activity",
            "s",
            "--type",
            "elicitation",
            "--body",
            "Authenticate",
            "--signal",
            "auth",
            "--signal-metadata",
            JSON.stringify({ url: "https://example.test/auth", providerName }),
            "--apply",
          ],
          {},
        ),
      ).toBe(1);
    }
    expect(output.stderr).toContain("providerName must be a string");
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("surfaces GraphQL errors from session --apply", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ errors: [{ message: "Comment not found" }] }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    const sub = createLinearAgentSubcommand({
      env: { LINEAR_API_KEY: "key-1" },
      fetchImpl,
    });
    const code = await sub.run(
      ["session", "create", "--comment", "comment-x", "--apply"],
      {},
    );
    expect(code).toBe(1);
    expect(output.stderr).toContain("Comment not found");
  });
});

describe("createShellSessionHandler", () => {
  it("passes session context through the environment and extracts a PR URL", async () => {
    const handler = createShellSessionHandler(
      'printf "%s|%s|%s" "$DIRGHA_LINEAR_ISSUE_IDENTIFIER" "$DIRGHA_LINEAR_ACTION" "$DIRGHA_LINEAR_PROMPT"; printf " https://github.com/Dirgha-AI/dirgha/pull/42"',
      { env: { PATH: process.env.PATH ?? "" } },
    );
    const outcome = await handler({
      sessionId: "session-1",
      action: "prompted",
      issue: { id: "issue-1", identifier: "ENG-123", title: "Fix checkout" },
      prompt: "Add a regression test",
    });
    expect(outcome.summary).toContain("ENG-123|prompted|Add a regression test");
    expect(outcome.prUrl).toBe("https://github.com/Dirgha-AI/dirgha/pull/42");
  });

  it("strips Linear credentials and the webhook secret from the child environment", async () => {
    const handler = createShellSessionHandler(
      'printf "%s|%s|%s|%s" "${LINEAR_API_KEY:-none}" "${LINEAR_WEBHOOK_SECRET:-none}" "${LINEAR_CLIENT_SECRET:-none}" "${DIRGHA_LINEAR_ISSUE_IDENTIFIER:-none}"',
      {
        env: {
          PATH: process.env.PATH ?? "",
          LINEAR_API_KEY: "secret-key",
          LINEAR_ACCESS_TOKEN: "secret-token",
          LINEAR_WEBHOOK_SECRET: "secret-webhook",
          LINEAR_CLIENT_SECRET: "secret-client",
        },
      },
    );
    const outcome = await handler({
      sessionId: "session-3",
      action: "created",
      issue: { identifier: "ENG-9" },
      prompt: "",
    });
    expect(outcome.summary).toBe("none|none|none|ENG-9");
  });

  it("falls back to a default summary when the command prints nothing", async () => {
    const handler = createShellSessionHandler("true", {
      env: { PATH: process.env.PATH ?? "" },
    });
    const outcome = await handler({
      sessionId: "session-2",
      action: "created",
      issue: { identifier: "ENG-7" },
      prompt: "",
    });
    expect(outcome.summary).toBe("Dirgha finished ENG-7.");
    expect(outcome.prUrl).toBeUndefined();
  });
});
