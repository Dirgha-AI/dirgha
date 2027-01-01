import type * as http from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  applyResponseInjectionPolicy,
  createUpstreamFailureGuard,
  handleRouterFailure,
  providerCredentialFromHeader,
  resolveProviderSecret,
  resolveWireRoute,
  respondUpstreamStatus,
  writeGatewayError,
  type ProxyContext,
} from "../hardening/wire-policy.js";
import { ProviderRouterError } from "../router.js";
import { RESPONSE_INJECTION_HEADER } from "../hardening/response-injection.js";

function fakeRes() {
  const calls = { writeHead: [] as Array<[number, Record<string, string>]>, end: [] as string[] };
  const res = {
    destroyed: false,
    writableEnded: false,
    headersSent: false,
    setHeader: vi.fn(),
    writeHead(status: number, headers: Record<string, string>) {
      calls.writeHead.push([status, headers]);
      this.headersSent = true;
    },
    end(body?: string) {
      calls.end.push(body ?? "");
      this.writableEnded = true;
    },
    destroy: vi.fn(),
  };
  return { res: res as unknown as http.ServerResponse, calls, raw: res };
}

function context(overrides: Partial<ProxyContext> = {}): ProxyContext {
  const router = {} as ProxyContext["anthropicRouter"];
  return {
    cwd: process.cwd(),
    gatewayAuthConfigured: false,
    anthropicRouter: router,
    openaiRouter: router,
    ...overrides,
  };
}

describe("providerCredentialFromHeader", () => {
  it("returns strings and single-element arrays, and blanks otherwise", () => {
    expect(providerCredentialFromHeader("cred-1")).toBe("cred-1");
    expect(providerCredentialFromHeader(["cred-1"])).toBe("cred-1");
    expect(providerCredentialFromHeader(["a", "b"])).toBe("");
    expect(providerCredentialFromHeader(undefined)).toBe("");
    expect(providerCredentialFromHeader("")).toBe("");
  });
});

describe("writeGatewayError", () => {
  it("writes a JSON error with status and content length", () => {
    const { res, calls } = fakeRes();
    writeGatewayError(res, 502, "Bad", "nope");
    expect(calls.writeHead[0]?.[0]).toBe(502);
    expect(calls.writeHead[0]?.[1]["Content-Type"]).toBe("application/json");
    expect(JSON.parse(calls.end[0]!)).toEqual({ error: "Bad", message: "nope" });
  });

  it("does nothing once headers are sent", () => {
    const { res, calls, raw } = fakeRes();
    raw.headersSent = true;
    writeGatewayError(res, 502, "Bad", "nope");
    expect(calls.writeHead).toHaveLength(0);
    expect(calls.end).toHaveLength(0);
  });
});

describe("handleRouterFailure", () => {
  it("maps rate limits, server errors, unavailability and timeouts", () => {
    const rate = fakeRes();
    handleRouterFailure(
      new ProviderRouterError("http_status", "429", { attempts: 1, statusCode: 429, retryAfter: "30" }),
      rate.res,
      "test",
    );
    expect(rate.calls.writeHead[0]?.[0]).toBe(429);
    expect(rate.calls.writeHead[0]?.[1]["Retry-After"]).toBe("30");

    const server = fakeRes();
    handleRouterFailure(
      new ProviderRouterError("http_status", "500", { attempts: 1, statusCode: 500 }),
      server.res,
      "test",
    );
    expect(server.calls.writeHead[0]?.[0]).toBe(502);

    const unavailable = fakeRes();
    handleRouterFailure(
      new ProviderRouterError("no_healthy_provider", "down", { attempts: 2 }),
      unavailable.res,
      "test",
    );
    expect(unavailable.calls.writeHead[0]?.[0]).toBe(503);

    const timeout = fakeRes();
    handleRouterFailure(
      new ProviderRouterError("network", "request timed out", { attempts: 1 }),
      timeout.res,
      "test",
    );
    expect(timeout.calls.writeHead[0]?.[0]).toBe(504);
    expect(JSON.parse(timeout.calls.end[0]!)).toMatchObject({ error: "Upstream Timeout" });

    const generic = fakeRes();
    handleRouterFailure(new Error("unexpected"), generic.res, "test");
    expect(generic.calls.writeHead[0]?.[0]).toBe(502);
    expect(JSON.parse(generic.calls.end[0]!)).toMatchObject({ error: "Upstream Proxy Error" });
  });
});

describe("createUpstreamFailureGuard", () => {
  it("settles once and refuses a second fail", () => {
    const { res, calls } = fakeRes();
    const guard = createUpstreamFailureGuard(res);
    expect(guard.isSettled()).toBe(false);
    guard.fail("E", "first");
    expect(guard.isSettled()).toBe(true);
    guard.fail("E", "second");
    expect(calls.end).toHaveLength(1);
    expect(JSON.parse(calls.end[0]!)).toEqual({ error: "E", message: "first" });
  });

  it("respondUpstreamStatus maps an upstream 500 to a gateway error and destroys the upstream", () => {
    const { res, calls } = fakeRes();
    const guard = createUpstreamFailureGuard(res);
    const upstream = { destroyed: false, destroy: vi.fn() } as unknown as http.IncomingMessage;
    respondUpstreamStatus(500, upstream, guard);
    expect(calls.writeHead[0]?.[0]).toBe(502);
    expect((upstream.destroy as ReturnType<typeof vi.fn>)).toHaveBeenCalled();
  });
});

describe("resolveWireRoute", () => {
  it("uses the wire default without a routing table", () => {
    const router = {} as ProxyContext["anthropicRouter"];
    const outcome = resolveWireRoute(context({ anthropicRouter: router }), "anthropic", "claude-x");
    expect(outcome).toEqual({
      ok: true,
      route: { providerId: "anthropic", router, model: "claude-x" },
    });
  });

  it("fails closed for an unknown model or an unconfigured provider", () => {
    const anthropicRouter = {} as ProxyContext["anthropicRouter"];
    const openaiRouter = {} as ProxyContext["openaiRouter"];
    const base = context({
      anthropicRouter,
      openaiRouter,
      modelRouting: {
        entries: [
          { exact: "gpt-5", provider: "openai", model: "gpt-5-2026" },
          { exact: "claude-x", provider: "missing", model: "claude-x" },
        ],
      },
    });

    const unknown = resolveWireRoute(base, "openai", "unknown-model");
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.status).toBe(400);
      expect(unknown.errorClass).toBeTruthy();
    }

    const missing = resolveWireRoute(base, "openai", "claude-x");
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.errorClass).toBe("unknown_provider");
  });

  it("routes a known model to its configured provider when the wire matches", () => {
    const router = {} as ProxyContext["openaiRouter"];
    const routed = resolveWireRoute(
      context({
        openaiRouter: router,
        providers: new Map([
          ["openai", { id: "openai-eu", wire: "openai", router }],
        ]),
        modelRouting: {
          entries: [{ exact: "gpt-5", provider: "openai", model: "gpt-5-2026" }],
        },
      }),
      "openai",
      "gpt-5",
    );
    expect(routed).toEqual({
      ok: true,
      route: { providerId: "openai-eu", router, model: "gpt-5-2026" },
    });
  });
});

describe("resolveProviderSecret", () => {
  it("falls back to legacy handling without a credential map", () => {
    const outcome = resolveProviderSecret(context(), "anthropic", { headers: {} } as http.IncomingMessage);
    expect(outcome).toEqual({ ok: true, secret: "", legacy: true });
  });

  it("selects a named credential and fails closed on an unknown name", () => {
    const credentialMaps = {
      anthropic: {
        credentials: { primary: { value: "sk-test-primary" } },
        defaultCredential: "primary",
      },
    };
    const ok = resolveProviderSecret(
      context({ credentialMaps }),
      "anthropic",
      { headers: { "x-dirgha-credential": "primary" } } as unknown as http.IncomingMessage,
    );
    expect(ok).toEqual({ ok: true, secret: "sk-test-primary", legacy: false });

    const missing = resolveProviderSecret(
      context({ credentialMaps }),
      "anthropic",
      { headers: { "x-dirgha-credential": "nope" } } as unknown as http.IncomingMessage,
    );
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.error).toBe("Provider Credential Unavailable");
      expect(missing.errorClass).toBeTruthy();
    }
  });
});

describe("applyResponseInjectionPolicy", () => {
  it("returns an empty result for no findings", () => {
    const result = applyResponseInjectionPolicy(context(), "openai", []);
    expect(result).toEqual({ action: "log", findings: [], ruleIds: [], blocked: false });
  });

  it("marks findings in log mode and blocks in block mode", () => {
    const { res, raw } = fakeRes();
    const findings = [
      { ruleId: "resp-b", severity: "high" },
      { ruleId: "resp-a", severity: "low" },
      { ruleId: "resp-b", severity: "high" },
    ] as never;

    const logged = applyResponseInjectionPolicy(context(), "openai", findings, res);
    expect(logged.blocked).toBe(false);
    expect(logged.ruleIds).toEqual(["resp-a", "resp-b"]);
    expect((raw.setHeader as ReturnType<typeof vi.fn>)).toHaveBeenCalledWith(
      RESPONSE_INJECTION_HEADER,
      "resp-a,resp-b",
    );

    const blocked = applyResponseInjectionPolicy(
      context({ responseInjectionAction: "block" }),
      "anthropic",
      findings,
    );
    expect(blocked.blocked).toBe(true);
  });
});
