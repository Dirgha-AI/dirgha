import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import {
  createArnikoClient,
  ArnikoRefusedError,
  ArnikoEscalationError,
  type ArnikoToolCall,
} from "../arniko-client.js";

describe("ArnikoClient integration & DDM gate", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("checks availability against /healthz and /api/healthz", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "ok" }), { status: 200 })
    );

    const client = createArnikoClient({ baseUrl: "http://localhost:3010" });
    const available = await client.isAvailable();
    expect(available).toBe(true);
  });

  it("evaluates tool call decision via /v1/decide", async () => {
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          decision: "ALLOW",
          reason_code: "DDM-10",
          rationale: "Routine read operation within allowed residency",
          model_version: "ddm-0.2.0",
          source: "model",
        }),
        { status: 200 }
      )
    );

    const client = createArnikoClient({ baseUrl: "http://localhost:3010" });
    const toolCall: ArnikoToolCall = {
      tool_name: "read_file",
      tool_class: "read",
      arguments: { path: "src/index.ts" },
      destination: { jurisdiction: "LOCAL", allowed_residency: ["LOCAL"] },
    };

    const decision = await client.decide(toolCall);
    expect(decision.decision).toBe("ALLOW");
    expect(decision.reason_code).toBe("DDM-10");
    expect(decision.model_version).toBe("ddm-0.2.0");
  });

  it("fails closed to REFUSE (DDM-09) when sidecar is unreachable", async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"));

    const client = createArnikoClient({ baseUrl: "http://localhost:3010" });
    const toolCall: ArnikoToolCall = {
      tool_name: "delete_db",
      tool_class: "irreversible",
    };

    const decision = await client.decide(toolCall);
    expect(decision.decision).toBe("REFUSE");
    expect(decision.reason_code).toBe("DDM-09");
    expect(decision.source).toBe("sdk_fail_closed");
    expect(decision.rationale).toContain("ECONNREFUSED");
  });

  it("guardTool executes handler on ALLOW and throws ArnikoRefusedError on REFUSE", async () => {
    let callCount = 0;
    const client = createArnikoClient({ baseUrl: "http://localhost:3010" });

    // 1. Mock ALLOW
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          decision: "ALLOW",
          reason_code: "DDM-10",
          rationale: "Approved",
          model_version: "ddm-0.2.0",
          source: "model",
        }),
        { status: 200 }
      )
    );

    const guardedAction = client.guardTool(
      { toolName: "read_config", toolClass: "read" },
      async (args: { key: string }) => {
        callCount++;
        return `val_${args.key}`;
      }
    );

    const res = await guardedAction({ key: "port" });
    expect(res).toBe("val_port");
    expect(callCount).toBe(1);

    // 2. Mock REFUSE
    globalThis.fetch = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          decision: "REFUSE",
          reason_code: "DDM-03",
          rationale: "Jurisdiction mismatch violation",
          model_version: "ddm-0.2.0",
          source: "charter_rule",
        }),
        { status: 200 }
      )
    );

    await expect(guardedAction({ key: "secret" })).rejects.toThrow(ArnikoRefusedError);
    expect(callCount).toBe(1); // handler was not executed
  });

  it("summarises scan findings cleanly", () => {
    const client = createArnikoClient();
    const summary = client.summarise({
      passed: false,
      findings: [
        { id: "1", severity: "critical", title: "AWS Key", reason: "Found key" },
        { id: "2", severity: "high", title: "RCE", reason: "eval" },
      ],
      maturityScore: 0.65,
    });

    expect(summary).toContain("security: FAIL");
    expect(summary).toContain("maturity=0.65");
    expect(summary).toContain("C=1 H=1 M=0 L=0");
  });
});
