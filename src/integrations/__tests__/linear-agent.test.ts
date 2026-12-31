import { describe, expect, it, vi } from "vitest";
import {
  buildLinearAgentSessionCreate,
  buildLinearAgentActivityCreate,
  buildLinearAppManifest,
  buildLinearAuthorizeUrl,
  createLinearAgentClient,
  createLinearAgentServer,
  createLinearAgentWebhookHandler,
  createLinearOAuthState,
  exchangeLinearCode,
  handleAgentSessionEvent,
  signLinearWebhook,
  verifyLinearOAuthState,
  verifyLinearSignature,
  verifyLinearTimestamp,
  type LinearActivityContent,
  type LinearAgentClient,
  type LinearAgentSessionEvent,
  type LinearAgentSessionOutcome,
} from "../linear-agent.js";

const SECRET = "linear-webhook-secret";
const NOW = 1_800_000_000_000;

function sessionEvent(
  overrides: Partial<LinearAgentSessionEvent> = {},
): LinearAgentSessionEvent {
  return {
    type: "AgentSessionEvent",
    action: "created",
    webhookTimestamp: NOW,
    agentSession: {
      id: "session-1",
      issue: {
        id: "issue-1",
        identifier: "ENG-123",
        title: "Fix accessibility on checkout page",
        description: "Make it screen-reader friendly",
        url: "https://linear.app/acme/issue/ENG-123",
      },
      promptContext: '<issue identifier="ENG-123">Fix accessibility</issue>',
      guidance: "Prefer the checkout repository.",
    },
    ...overrides,
  };
}

function recordingClient(): LinearAgentClient & {
  activities: Array<{ agentSessionId: string; content: LinearActivityContent }>;
  sessions: Array<{
    agentSessionId: string;
    externalUrls: Array<{ label: string; url: string }>;
  }>;
  created: Array<{ target: "issue" | "comment"; id: string }>;
} {
  const activities: Array<{
    agentSessionId: string;
    content: LinearActivityContent;
  }> = [];
  const sessions: Array<{
    agentSessionId: string;
    externalUrls: Array<{ label: string; url: string }>;
  }> = [];
  const created: Array<{ target: "issue" | "comment"; id: string }> = [];
  return {
    activities,
    sessions,
    created,
    async createActivity(input) {
      activities.push(input);
      return { activityId: `activity-${activities.length}` };
    },
    async updateSession(input) {
      sessions.push(input);
    },
    async createSessionOnIssue(issueId) {
      created.push({ target: "issue", id: issueId });
      return { sessionId: `session-issue-${issueId}` };
    },
    async createSessionOnComment(commentId) {
      created.push({ target: "comment", id: commentId });
      return { sessionId: `session-comment-${commentId}` };
    },
  };
}

describe("Linear webhook signatures", () => {
  it("signs and verifies the raw body with HMAC-SHA256 hex", () => {
    const body = JSON.stringify(sessionEvent());
    const signature = signLinearWebhook(body, SECRET);
    expect(signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyLinearSignature(body, signature, SECRET)).toBe(true);
    expect(verifyLinearSignature(body, signature.toUpperCase(), SECRET)).toBe(
      true,
    );
    expect(verifyLinearSignature(Buffer.from(body), signature, SECRET)).toBe(
      true,
    );
  });

  it("rejects tampered bodies, wrong secrets and missing signatures", () => {
    const body = JSON.stringify(sessionEvent());
    const signature = signLinearWebhook(body, SECRET);
    expect(verifyLinearSignature(`${body} `, signature, SECRET)).toBe(false);
    expect(verifyLinearSignature(body, signature, "other-secret")).toBe(false);
    expect(verifyLinearSignature(body, undefined, SECRET)).toBe(false);
    expect(verifyLinearSignature(body, "", SECRET)).toBe(false);
    expect(verifyLinearSignature(body, "deadbeef", SECRET)).toBe(false);
    expect(verifyLinearSignature(body, signature, "")).toBe(false);
  });

  it("enforces the 60-second timestamp window", () => {
    expect(verifyLinearTimestamp(NOW, NOW)).toBe(true);
    expect(verifyLinearTimestamp(NOW - 59_000, NOW)).toBe(true);
    expect(verifyLinearTimestamp(NOW + 59_000, NOW)).toBe(true);
    expect(verifyLinearTimestamp(NOW - 61_000, NOW)).toBe(false);
    expect(verifyLinearTimestamp(NOW + 61_000, NOW)).toBe(false);
    expect(verifyLinearTimestamp(undefined, NOW)).toBe(false);
    expect(verifyLinearTimestamp(Number.NaN, NOW)).toBe(false);
    expect(verifyLinearTimestamp(String(NOW) as unknown as number, NOW)).toBe(
      false,
    );
  });
});

describe("buildLinearAgentActivityCreate", () => {
  it("validates each content variant without dropping unknown fields", () => {
    for (const type of [
      "thought",
      "response",
      "error",
      "elicitation",
    ] as const) {
      expect(
        buildLinearAgentActivityCreate({
          agentSessionId: "s",
          content: { type, body: "text" },
        }),
      ).toEqual({ agentSessionId: "s", content: { type, body: "text" } });
    }
    expect(
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: {
          type: "action",
          action: "search",
          parameter: "",
          result: "",
        },
      }),
    ).toEqual({
      agentSessionId: "s",
      content: { type: "action", action: "search", parameter: "", result: "" },
    });
    const invalid: unknown[] = [
      null,
      [],
      "thought",
      { type: "prompt", body: "user input" },
      { type: "unknown", body: "bad" },
      { type: "thought" },
      { type: "thought", body: 42 },
      { type: "thought", body: "x", extra: true },
      { type: "thought", body: "x", action: "not allowed" },
      { type: "action", action: "search" },
      { type: "action", action: "search", parameter: "x", body: "wrong field" },
      { type: "action", action: "search", parameter: "x", result: 1 },
      { type: "thought", body: "x".repeat(250_001) },
      {
        type: "action",
        action: "search",
        parameter: "x",
        result: "x".repeat(250_001),
      },
    ];
    for (const content of invalid) {
      expect(() =>
        buildLinearAgentActivityCreate({
          agentSessionId: "s",
          content: content as LinearActivityContent,
        }),
      ).toThrow(/Linear|nonempty/);
    }
  });

  it("enforces ephemeral and signal options", () => {
    expect(
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: { type: "response", body: "Still working" },
        signal: "continue",
        ephemeral: false,
      }),
    ).toEqual({
      agentSessionId: "s",
      content: { type: "response", body: "Still working" },
      signal: "continue",
      ephemeral: false,
    });
    expect(
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: { type: "elicitation", body: "Choose a workspace" },
        signal: "select",
        signalMetadata: { options: [{ value: "dirgha", label: "Dirgha" }] },
      }),
    ).toMatchObject({
      signal: "select",
      signalMetadata: { options: [{ value: "dirgha" }] },
    });
    expect(
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: { type: "elicitation", body: "Connect a provider" },
        signal: "auth",
        signalMetadata: {
          url: "https://example.test/auth",
          providerName: "Example",
          userId: "123e4567-e89b-12d3-a456-426614174000",
        },
      }),
    ).toMatchObject({
      signal: "auth",
      signalMetadata: {
        url: "https://example.test/auth",
        providerName: "Example",
        userId: "123e4567-e89b-12d3-a456-426614174000",
      },
    });
    const boundaryOption = { value: "v".repeat(256), label: "l".repeat(256) };
    expect(
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: { type: "elicitation", body: "Choose" },
        signal: "select",
        signalMetadata: { options: [boundaryOption] },
      }),
    ).toMatchObject({ signalMetadata: { options: [boundaryOption] } });
    const invalid = [
      { content: { type: "thought", body: "x" }, signal: "continue" },
      {
        content: { type: "response", body: "x" },
        signal: "auth",
        signalMetadata: { url: "https://example.test" },
      },
      {
        content: { type: "response", body: "x" },
        signal: "select",
        signalMetadata: { options: [{ value: "x" }] },
      },
      { content: { type: "elicitation", body: "x" }, signal: "auth" },
      { content: { type: "elicitation", body: "x" }, signal: "select" },
      {
        content: { type: "elicitation", body: "x" },
        signal: "auth",
        signalMetadata: {},
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "auth",
        signalMetadata: { url: "not a URL" },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "auth",
        signalMetadata: { url: "ftp://example.test" },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "select",
        signalMetadata: { options: [] },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "select",
        signalMetadata: { options: [{ value: "" }] },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "select",
        signalMetadata: {
          options: Array.from({ length: 101 }, (_, i) => ({ value: `${i}` })),
        },
      },
      { content: { type: "response", body: "x" }, signal: "stop" },
      {
        content: { type: "response", body: "x" },
        signalMetadata: { url: "https://example.test" },
      },
      {
        content: { type: "response", body: "x" },
        signal: "continue",
        signalMetadata: { ignored: true },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "auth",
        signalMetadata: [],
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "auth",
        signalMetadata: { url: "https://example.test/auth", userId: "user-1" },
      },
      ...[null, 42].map((providerName) => ({
        content: { type: "elicitation", body: "x" },
        signal: "auth",
        signalMetadata: { url: "https://example.test/auth", providerName },
      })),
      {
        content: { type: "elicitation", body: "x" },
        signal: "select",
        signalMetadata: { options: [{ value: "v".repeat(257) }] },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "select",
        signalMetadata: { options: [{ value: "v", label: "" }] },
      },
      {
        content: { type: "elicitation", body: "x" },
        signal: "select",
        signalMetadata: { options: [{ value: "v", label: "l".repeat(257) }] },
      },
      { content: { type: "response", body: "x" }, contextualMetadata: [] },
    ];
    for (const input of invalid) {
      expect(() =>
        buildLinearAgentActivityCreate({
          agentSessionId: "s",
          ...input,
        } as Parameters<typeof buildLinearAgentActivityCreate>[0]),
      ).toThrow(/signal|metadata/i);
    }
    expect(() =>
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: { type: "error", body: "x" },
        ephemeral: true,
      }),
    ).toThrow(/Only thought and action/);
  });
  it("requires UUID-v4 client activity ids", () => {
    const activityId = "123e4567-e89b-42d3-a456-426614174000";
    expect(
      buildLinearAgentActivityCreate({
        agentSessionId: "s",
        content: { type: "thought", body: "working" },
        activityId,
      }),
    ).toMatchObject({ id: activityId });
    for (const activityId of ["", "not-a-uuid", "123e4567-e89b-12d3-a456-426614174000"]) {
      expect(() =>
        buildLinearAgentActivityCreate({
          agentSessionId: "s",
          content: { type: "thought", body: "working" },
          activityId,
        }),
      ).toThrow(/UUID v4/);
    }
  });
});

describe("createLinearAgentClient", () => {
  it("sends agentActivityCreate with the session id and content", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            data: {
              agentActivityCreate: {
                success: true,
                agentActivity: { id: "a1" },
              },
            },
          }),
          {
            status: 200,
            headers: { "content-type": "application/json" },
          },
        );
      },
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: "tok-1", fetchImpl });
    const created = await client.createActivity({
      agentSessionId: "session-1",
      content: { type: "thought", body: "Dirgha picked up ENG-123." },
    });
    expect(created).toEqual({ activityId: "a1" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.linear.app/graphql");
    expect(
      (calls[0].init.headers as Record<string, string>).authorization,
    ).toBe("Bearer tok-1");
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: {
        input: { agentSessionId: string; content: LinearActivityContent };
      };
    };
    expect(payload.query).toContain("agentActivityCreate");
    expect(payload.variables.input).toEqual({
      agentSessionId: "session-1",
      content: { type: "thought", body: "Dirgha picked up ENG-123." },
    });
  });

  it("sends activity options and returns the activity id", async () => {
    let variables: Record<string, unknown> | undefined;
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        variables = (
          JSON.parse(String(init?.body)) as {
            variables: Record<string, unknown>;
          }
        ).variables;
        return new Response(
          JSON.stringify({
            data: {
              agentActivityCreate: {
                success: true,
                agentActivity: { id: "activity-new" },
              },
            },
          }),
          { status: 200 },
        );
      },
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({
      accessToken: "oauth-actor-token",
      fetchImpl,
    });
    await expect(
      client.createActivity({
        agentSessionId: "session-1",
        content: {
          type: "action",
          action: "search",
          parameter: "eng-123",
          result: "Two matches",
        },
        ephemeral: true,
        activityId: "123e4567-e89b-42d3-a456-426614174000",
        contextualMetadata: { source: "operator" },
      }),
    ).resolves.toEqual({ activityId: "activity-new" });
    expect(variables).toEqual({
      input: {
        agentSessionId: "session-1",
        content: {
          type: "action",
          action: "search",
          parameter: "eng-123",
          result: "Two matches",
        },
        ephemeral: true,
        id: "123e4567-e89b-42d3-a456-426614174000",
        contextualMetadata: { source: "operator" },
      },
    });
  });

  it("rejects invalid activities before network and requires a returned id", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ data: { agentActivityCreate: { success: true } } }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: "token", fetchImpl });
    await expect(
      client.createActivity({
        agentSessionId: "s",
        content: { type: "response", body: "done" },
        ephemeral: true,
      }),
    ).rejects.toThrow(/Only thought and action/);
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(
      client.createActivity({
        agentSessionId: "s",
        content: { type: "thought", body: "working" },
      }),
    ).rejects.toThrow(/did not return an agent activity id/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("sends agentSessionUpdate with externalUrls", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ init: init ?? {} });
        return new Response(
          JSON.stringify({ data: { agentSessionUpdate: { success: true } } }),
          { status: 200 },
        );
      },
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({
      apiKey: "key-1",
      endpoint: "https://example.test/graphql",
      fetchImpl,
    });
    await client.updateSession({
      agentSessionId: "session-1",
      externalUrls: [
        { label: "Pull request", url: "https://github.com/acme/repo/pull/7" },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(
      (calls[0].init.headers as Record<string, string>).authorization,
    ).toBe("key-1");
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: {
        id: string;
        input: { externalUrls: Array<{ label: string; url: string }> };
      };
    };
    expect(payload.query).toContain("agentSessionUpdate");
    expect(payload.variables).toEqual({
      id: "session-1",
      input: {
        externalUrls: [
          { label: "Pull request", url: "https://github.com/acme/repo/pull/7" },
        ],
      },
    });
  });

  it("fails on GraphQL errors, unsuccessful mutations and HTTP errors", async () => {
    const graphqlError = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ errors: [{ message: "Invalid activity content" }] }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({
      accessToken: "tok",
      fetchImpl: graphqlError,
    });
    await expect(
      client.createActivity({
        agentSessionId: "s",
        content: { type: "thought", body: "x" },
      }),
    ).rejects.toThrow(/Invalid activity content/);

    const unsuccessful = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ data: { agentActivityCreate: { success: false } } }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    const client2 = createLinearAgentClient({
      accessToken: "tok",
      fetchImpl: unsuccessful,
    });
    await expect(
      client2.createActivity({
        agentSessionId: "s",
        content: { type: "thought", body: "x" },
      }),
    ).rejects.toThrow(/did not succeed/);

    const httpError = vi.fn(
      async () => new Response("nope", { status: 503 }),
    ) as unknown as typeof fetch;
    const client3 = createLinearAgentClient({
      accessToken: "tok",
      fetchImpl: httpError,
    });
    await expect(
      client3.updateSession({ agentSessionId: "s", externalUrls: [] }),
    ).rejects.toThrow(/HTTP 503/);

    expect(() => createLinearAgentClient({})).toThrow(/requires an API key/);
  });

  it("creates an agent session on an issue and returns the session id", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (url: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(url), init: init ?? {} });
        return new Response(
          JSON.stringify({
            data: {
              agentSessionCreateOnIssue: {
                success: true,
                agentSession: { id: "session-new" },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: "tok-1", fetchImpl });
    const created = await client.createSessionOnIssue("issue-1");
    expect(created).toEqual({ sessionId: "session-new" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.linear.app/graphql");
    expect(
      (calls[0].init.headers as Record<string, string>).authorization,
    ).toBe("Bearer tok-1");
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(payload.query).toContain(
      "mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!)",
    );
    expect(payload.query).toContain("agentSessionCreateOnIssue(input: $input)");
    expect(payload.query).toContain("agentSession { id }");
    expect(payload.variables).toEqual({ input: { issueId: "issue-1" } });
  });

  it("creates an agent session on a comment and trims the id", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ init: init ?? {} });
        return new Response(
          JSON.stringify({
            data: {
              agentSessionCreateOnComment: {
                success: true,
                agentSession: { id: "session-comment" },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ apiKey: "key-1", fetchImpl });
    const created = await client.createSessionOnComment(" comment-1 ");
    expect(created).toEqual({ sessionId: "session-comment" });
    expect(
      (calls[0].init.headers as Record<string, string>).authorization,
    ).toBe("key-1");
    const payload = JSON.parse(String(calls[0].init.body)) as {
      query: string;
      variables: { input: Record<string, unknown> };
    };
    expect(payload.query).toContain(
      "mutation AgentSessionCreateOnComment($input: AgentSessionCreateOnComment!)",
    );
    expect(payload.query).toContain(
      "agentSessionCreateOnComment(input: $input)",
    );
    expect(payload.variables).toEqual({ input: { commentId: "comment-1" } });
  });

  it("sends optional externalUrls in the session create input", async () => {
    const calls: Array<{ init: RequestInit }> = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        calls.push({ init: init ?? {} });
        return new Response(
          JSON.stringify({
            data: {
              agentSessionCreateOnIssue: {
                success: true,
                agentSession: { id: "session-urls" },
              },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;
    const client = createLinearAgentClient({ accessToken: "tok-2", fetchImpl });
    const created = await client.createSessionOnIssue("issue-2", {
      externalUrls: [
        { label: "Pull request", url: "https://github.com/acme/repo/pull/11" },
      ],
    });
    expect(created).toEqual({ sessionId: "session-urls" });
    const payload = JSON.parse(String(calls[0].init.body)) as {
      variables: { input: Record<string, unknown> };
    };
    expect(payload.variables).toEqual({
      input: {
        issueId: "issue-2",
        externalUrls: [
          {
            label: "Pull request",
            url: "https://github.com/acme/repo/pull/11",
          },
        ],
      },
    });
  });

  it("uses Bearer for OAuth access tokens and the raw value for API keys", async () => {
    const headers: Array<Record<string, string>> = [];
    const fetchImpl = vi.fn(
      async (_url: string | URL | Request, init?: RequestInit) => {
        headers.push(init?.headers as Record<string, string>);
        return new Response(
          JSON.stringify({ data: { agentSessionUpdate: { success: true } } }),
          { status: 200 },
        );
      },
    ) as unknown as typeof fetch;
    await createLinearAgentClient({
      accessToken: "oauth-token",
      fetchImpl,
    }).updateSession({
      agentSessionId: "s",
      externalUrls: [],
    });
    await createLinearAgentClient({
      apiKey: "api-key",
      fetchImpl,
    }).updateSession({
      agentSessionId: "s",
      externalUrls: [],
    });
    expect(headers[0].authorization).toBe("Bearer oauth-token");
    expect(headers[1].authorization).toBe("api-key");
  });

  it("validates session ids and surfaces GraphQL errors for session creation", async () => {
    const unused = vi.fn(
      async () => new Response(JSON.stringify({ data: {} }), { status: 200 }),
    );
    const client = createLinearAgentClient({
      accessToken: "tok",
      fetchImpl: unused as unknown as typeof fetch,
    });
    await expect(client.createSessionOnIssue("")).rejects.toThrow(
      /issueId or commentId is required/,
    );
    await expect(client.createSessionOnIssue("   ")).rejects.toThrow(
      /issueId or commentId is required/,
    );
    await expect(client.createSessionOnComment("")).rejects.toThrow(
      /issueId or commentId is required/,
    );
    expect(unused).not.toHaveBeenCalled();

    const graphqlError = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ errors: [{ message: "App is not assignable" }] }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    await expect(
      createLinearAgentClient({
        accessToken: "tok",
        fetchImpl: graphqlError,
      }).createSessionOnIssue("issue-1"),
    ).rejects.toThrow(/App is not assignable/);

    const unsuccessful = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { agentSessionCreateOnComment: { success: false } },
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    await expect(
      createLinearAgentClient({
        accessToken: "tok",
        fetchImpl: unsuccessful,
      }).createSessionOnComment("comment-1"),
    ).rejects.toThrow(/did not succeed/);

    const noSession = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            data: { agentSessionCreateOnIssue: { success: true } },
          }),
          { status: 200 },
        ),
    ) as unknown as typeof fetch;
    await expect(
      createLinearAgentClient({
        accessToken: "tok",
        fetchImpl: noSession,
      }).createSessionOnIssue("issue-1"),
    ).rejects.toThrow(/did not return an agent session id/);
  });
});

describe("buildLinearAgentSessionCreate", () => {
  it("builds the issue and comment mutations with the input wrapper", () => {
    const issue = buildLinearAgentSessionCreate({ issueId: " issue-1 " });
    expect(issue.operation).toBe("agentSessionCreateOnIssue");
    expect(issue.variables).toEqual({ input: { issueId: "issue-1" } });
    expect(issue.mutation).toContain(
      "mutation AgentSessionCreateOnIssue($input: AgentSessionCreateOnIssue!)",
    );
    expect(issue.mutation).toContain(
      "agentSessionCreateOnIssue(input: $input)",
    );
    expect(issue.mutation).toContain("agentSession { id }");

    const comment = buildLinearAgentSessionCreate({ commentId: "comment-1" });
    expect(comment.operation).toBe("agentSessionCreateOnComment");
    expect(comment.variables).toEqual({ input: { commentId: "comment-1" } });
    expect(comment.mutation).toContain(
      "mutation AgentSessionCreateOnComment($input: AgentSessionCreateOnComment!)",
    );
    expect(comment.mutation).toContain(
      "agentSessionCreateOnComment(input: $input)",
    );
  });

  it("includes externalUrls in the input when provided", () => {
    const request = buildLinearAgentSessionCreate({
      commentId: "comment-1",
      externalUrls: [
        { label: "PR", url: "https://github.com/acme/repo/pull/7" },
      ],
    });
    expect(request.variables).toEqual({
      input: {
        commentId: "comment-1",
        externalUrls: [
          { label: "PR", url: "https://github.com/acme/repo/pull/7" },
        ],
      },
    });
    expect(
      buildLinearAgentSessionCreate({ issueId: "issue-1", externalUrls: [] })
        .variables,
    ).toEqual({
      input: { issueId: "issue-1" },
    });
    expect(() =>
      buildLinearAgentSessionCreate({
        issueId: "issue-1",
        externalUrls: [{ label: "PR", url: " " }],
      }),
    ).toThrow(/non-empty url/);
  });

  it("requires exactly one target", () => {
    expect(() => buildLinearAgentSessionCreate({})).toThrow(
      /issueId or commentId is required/,
    );
    expect(() =>
      buildLinearAgentSessionCreate({ issueId: " ", commentId: " " }),
    ).toThrow(/issueId or commentId is required/);
    expect(() =>
      buildLinearAgentSessionCreate({
        issueId: "issue-1",
        commentId: "comment-1",
      }),
    ).toThrow(/not both/);
  });
});

describe("Linear OAuth re-exports", () => {
  it("re-exports the OAuth helpers from linear-agent.ts", () => {
    const state = createLinearOAuthState();
    expect(verifyLinearOAuthState(state, state)).toBe(true);
    expect(
      buildLinearAuthorizeUrl({
        clientId: "client-1",
        redirectUri: "http://127.0.0.1/cb",
        state,
      }),
    ).toContain("actor=app");
    expect(
      buildLinearAppManifest({
        name: "Dirgha Agent",
        redirectUris: ["http://127.0.0.1/cb"],
      }).scopes,
    ).toEqual(["read", "write", "app:assignable", "app:mentionable"]);
    expect(typeof exchangeLinearCode).toBe("function");
  });
});

describe("handleAgentSessionEvent", () => {
  it("emits thought then response and attaches the pull request URL on created", async () => {
    const client = recordingClient();
    const seen: Array<{ action: string; prompt: string; guidance?: string }> =
      [];
    const result = await handleAgentSessionEvent(sessionEvent(), {
      client,
      onSession: (context) => {
        seen.push({
          action: context.action,
          prompt: context.prompt,
          guidance: context.guidance,
        });
        return {
          summary: "Opened a pull request for ENG-123.",
          prUrl: "https://github.com/acme/repo/pull/7",
          externalUrls: [
            {
              label: "Dashboard",
              url: "https://dirgha.example/sessions/session-1",
            },
          ],
        };
      },
    });
    expect(seen).toEqual([
      {
        action: "created",
        prompt: '<issue identifier="ENG-123">Fix accessibility</issue>',
        guidance: "Prefer the checkout repository.",
      },
    ]);
    expect(client.activities.map((entry) => entry.content.type)).toEqual([
      "thought",
      "response",
    ]);
    expect(client.activities[0].content.body).toContain("ENG-123");
    expect(client.activities[1].content.body).toBe(
      "Opened a pull request for ENG-123.",
    );
    expect(client.sessions).toHaveLength(1);
    expect(client.sessions[0].externalUrls).toEqual([
      { label: "Dashboard", url: "https://dirgha.example/sessions/session-1" },
      { label: "Pull request", url: "https://github.com/acme/repo/pull/7" },
    ]);
    expect(result).toMatchObject({
      sessionId: "session-1",
      action: "created",
      handled: true,
      activities: 2,
    });
  });

  it("deduplicates external URLs and skips the session update when there are none", async () => {
    const client = recordingClient();
    await handleAgentSessionEvent(sessionEvent(), {
      client,
      onSession: () => ({
        summary: "Done.",
        prUrl: "https://github.com/acme/repo/pull/7",
        externalUrls: [
          { label: "PR", url: "https://github.com/acme/repo/pull/7" },
        ],
      }),
    });
    expect(client.sessions[0].externalUrls).toEqual([
      { label: "PR", url: "https://github.com/acme/repo/pull/7" },
    ]);

    const client2 = recordingClient();
    await handleAgentSessionEvent(sessionEvent(), {
      client: client2,
      onSession: () => ({ summary: "No PR needed." }),
    });
    expect(client2.sessions).toHaveLength(0);
  });

  it("uses the follow-up message as the prompt on prompted events", async () => {
    const client = recordingClient();
    let prompt = "";
    const result = await handleAgentSessionEvent(
      sessionEvent({
        action: "prompted",
        agentActivity: {
          id: "act-1",
          type: "prompt",
          body: "Please add a regression test.",
        },
      }),
      {
        client,
        onSession: (context) => {
          prompt = context.prompt;
          return { summary: "Added the regression test." };
        },
      },
    );
    expect(prompt).toBe("Please add a regression test.");
    expect(client.activities[0].content.body).toContain("follow-up");
    expect(result.action).toBe("prompted");
    expect(result.activities).toBe(2);
  });

  it("emits an error activity and returns the failure when the handler throws", async () => {
    const client = recordingClient();
    const result = await handleAgentSessionEvent(sessionEvent(), {
      client,
      onSession: () => {
        throw new Error("repository not configured");
      },
    });
    expect(client.activities.map((entry) => entry.content.type)).toEqual([
      "thought",
      "error",
    ]);
    expect(client.activities[1].content.body).toContain(
      "repository not configured",
    );
    expect(result).toMatchObject({
      handled: true,
      activities: 2,
      error: "repository not configured",
    });
    expect(client.sessions).toHaveLength(0);
  });

  it("ignores unknown actions and rejects payloads without a session id", async () => {
    const client = recordingClient();
    const ignored = await handleAgentSessionEvent(
      sessionEvent({ action: "removed" }),
      {
        client,
        onSession: () => ({ summary: "unused" }),
      },
    );
    expect(ignored).toMatchObject({ handled: false, activities: 0 });
    expect(client.activities).toHaveLength(0);

    await expect(
      handleAgentSessionEvent(
        { type: "AgentSessionEvent", action: "created" },
        { client, onSession: () => ({ summary: "x" }) },
      ),
    ).rejects.toThrow(/agentSession\.id/);
  });
});

describe("createLinearAgentWebhookHandler", () => {
  function signedRequest(
    event: unknown,
    options: { secret?: string; timestamp?: number } = {},
  ) {
    const rawBody = JSON.stringify(event);
    const signature = signLinearWebhook(rawBody, options.secret ?? SECRET);
    return {
      headers: {
        "linear-signature": signature,
        ...(options.timestamp !== undefined
          ? { "linear-timestamp": String(options.timestamp) }
          : {}),
      },
      rawBody,
    };
  }

  it("rejects invalid signatures without touching the client", () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: () => ({ summary: "x" }),
      now: () => NOW,
    });
    const request = signedRequest(sessionEvent());
    request.headers["linear-signature"] = "0".repeat(64);
    const response = handler(request);
    expect(response.status).toBe(401);
    expect(response.body).toEqual({ ok: false, error: "invalid_signature" });
    expect(response.result).toBeUndefined();
    expect(client.activities).toHaveLength(0);
  });

  it("rejects invalid JSON and stale timestamps", () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: () => ({ summary: "x" }),
      now: () => NOW,
    });
    const rawBody = "{not json";
    const badJson = handler({
      headers: { "linear-signature": signLinearWebhook(rawBody, SECRET) },
      rawBody,
    });
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe("invalid_json");

    const stale = handler(
      signedRequest(sessionEvent({ webhookTimestamp: NOW - 120_000 })),
    );
    expect(stale.status).toBe(401);
    expect(stale.body.error).toBe("stale_timestamp");

    const missingBodyTimestamp = handler(
      signedRequest(sessionEvent({ webhookTimestamp: undefined }), {
        timestamp: NOW,
      }),
    );
    expect(missingBodyTimestamp.status).toBe(401);
    expect(missingBodyTimestamp.body.error).toBe("stale_timestamp");

    const stringTimestamp = handler(
      signedRequest({ ...sessionEvent(), webhookTimestamp: String(NOW) }),
    );
    expect(stringTimestamp.status).toBe(401);
    expect(stringTimestamp.body.error).toBe("stale_timestamp");
  });

  it("accepts a signed AgentSessionEvent and returns the processing promise", async () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: (context): LinearAgentSessionOutcome => ({
        summary: `Handled ${context.issue?.identifier}`,
        prUrl: "https://github.com/acme/repo/pull/9",
      }),
      now: () => NOW,
    });
    const response = handler(signedRequest(sessionEvent()));
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, accepted: true });
    const result = await response.result;
    expect(result).toMatchObject({
      sessionId: "session-1",
      action: "created",
      handled: true,
      activities: 2,
    });
    expect(client.activities).toHaveLength(2);
    expect(client.sessions[0].externalUrls).toEqual([
      { label: "Pull request", url: "https://github.com/acme/repo/pull/9" },
    ]);
  });

  it("acknowledges non-AgentSessionEvent webhooks without processing", () => {
    const client = recordingClient();
    const handler = createLinearAgentWebhookHandler({
      secret: SECRET,
      client,
      onSession: () => ({ summary: "x" }),
      now: () => NOW,
    });
    const response = handler(
      signedRequest({ type: "Issue", action: "create", webhookTimestamp: NOW }),
    );
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ ok: true, ignored: true, type: "Issue" });
    expect(response.result).toBeUndefined();
  });
});

describe("createLinearAgentServer", () => {
  it("serves signed webhooks over HTTP and records activities", async () => {
    const client = recordingClient();
    const results: Array<{ sessionId: string; handled: boolean }> = [];
    const server = createLinearAgentServer({
      secret: SECRET,
      client,
      onSession: () => ({ summary: "Done over HTTP." }),
      host: "127.0.0.1",
      port: 0,
      onResult: (result) =>
        results.push({ sessionId: result.sessionId, handled: result.handled }),
    });
    const address = await server.listen();
    try {
      const body = JSON.stringify(
        sessionEvent({ webhookTimestamp: Date.now() }),
      );
      const signature = signLinearWebhook(body, SECRET);
      const ok = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": signature,
        },
        body,
      });
      expect(ok.status).toBe(200);
      expect(await ok.json()).toEqual({ ok: true, accepted: true });
      await vi.waitFor(() => expect(results).toHaveLength(1));
      expect(results[0]).toEqual({ sessionId: "session-1", handled: true });
      expect(client.activities.map((entry) => entry.content.type)).toEqual([
        "thought",
        "response",
      ]);

      const bad = await fetch(`http://127.0.0.1:${address.port}/webhook`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "linear-signature": "0".repeat(64),
        },
        body,
      });
      expect(bad.status).toBe(401);
      expect(await bad.json()).toEqual({
        ok: false,
        error: "invalid_signature",
      });
    } finally {
      await server.close();
    }
  });
});
