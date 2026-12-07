/**
 * Offline conformance tests for the standalone module host.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
  ModuleHost,
  createModuleHost,
  type ActionContext,
  type ActionResult,
  type DirghaModule,
  type EvidenceBundle,
  type EvidenceReference,
  type ModuleDecision,
  type ModuleEvidence,
  type ModuleHealth,
  type ModuleHostOptions,
  type ModuleManifest,
} from "../index.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const hosts: ModuleHost[] = [];

function makeManifest(
  name: string,
  overrides: Partial<ModuleManifest> = {},
): ModuleManifest {
  return {
    name,
    version: "1.0.0",
    apiVersion: 1,
    capabilities: ["policy.evaluate"],
    decisionOwnership: ["policy.evaluate"],
    licenses: ["Apache-2.0"],
    platforms: ["test"],
    isolation: "in-process",
    resources: {
      maxRssMb: 32,
      startupBudgetMs: 1_000,
      decisionBudgetP95Ms: 10,
    },
    artifact: {
      digest: DIGEST,
      signatureRef: "test-signing-key",
    },
    ...overrides,
  };
}

function makeModule(
  name: string,
  overrides: Partial<DirghaModule> = {},
  manifestOverrides: Partial<ModuleManifest> = {},
): DirghaModule {
  return {
    manifest: () => makeManifest(name, manifestOverrides),
    init: async () => ({ healthy: true }),
    ...overrides,
  };
}

function makeAction(overrides: Partial<ActionContext> = {}): ActionContext {
  return {
    schema: "dirgha.action-context/1",
    actionId: "act_test_001",
    argumentsDigest: DIGEST,
    timestamp: "2026-12-08T12:00:00Z",
    nonce: "test-nonce",
    principal: { id: "user_test", type: "human" },
    agent: { id: "agent_test", version: "2.1.7" },
    workspace: { id: "ws_test", profile: "enterprise" },
    session: { id: "ses_test", traceId: "test-trace" },
    tool: { id: "shell", version: "1.0.0" },
    target: {
      resource: "workspace:test",
      jurisdiction: "IN",
      dataClass: "internal",
    },
    effect: "write",
    reversibility: "reversible",
    policy: { pack: "test-policy/1", digest: DIGEST },
    approvals: [],
    ...overrides,
  };
}

function makeEvidence(type: string): EvidenceReference {
  return { type, digest: DIGEST, state: "present" };
}

function makeBundle(overrides: Partial<EvidenceBundle> = {}): EvidenceBundle {
  return {
    schema: "test.evidence-bundle/1",
    actionId: "act_test_001",
    evidenceRefs: [makeEvidence("test.evidence")],
    ...overrides,
  };
}

function allowModule(name: string): DirghaModule {
  return makeModule(name, {
    beforeAction: async () => ({ decision: "ALLOW" }),
  });
}

function makeHost(options: ModuleHostOptions = {}): ModuleHost {
  const host = createModuleHost(options);
  hosts.push(host);
  return host;
}

afterEach(async () => {
  await Promise.all(hosts.splice(0).map((host) => host.shutdown()));
});

describe("module host beforeAction", () => {
  it("composes ALLOW decisions and carries obligations and evidence without creating a receipt", async () => {
    const input = makeAction();
    const obligations = [{ type: "record", target: "audit-log" }];
    const evidenceRefs = [makeEvidence("policy.decision")];
    const host = makeHost({
      modules: [
        makeModule("policy", {
          beforeAction: async (ctx) => {
            expect(Object.isFrozen(ctx)).toBe(true);
            expect(ctx.actionId).toBe(input.actionId);
            return {
              decision: "ALLOW",
              obligations,
              evidenceRefs,
              receipt: { forged: true },
            } as ModuleDecision;
          },
        }),
        allowModule("second"),
      ],
    });

    expect((await host.initialize()).ok).toBe(true);
    const result = await host.beforeAction(input);

    expect(result.decision).toBe("ALLOW");
    expect(result.reasonCode).toBe("MODULES_ALLOW");
    expect(result.obligations).toEqual(obligations);
    expect(result.evidenceRefs).toEqual(evidenceRefs);
    expect(result.evaluations.map((evaluation) => evaluation.module)).toEqual([
      "policy",
      "second",
    ]);
    expect(result.failures).toEqual([]);
    expect(result).not.toHaveProperty("receipt");
    expect(Object.isFrozen(input)).toBe(false);
  });

  const decisionCases: Array<[ModuleDecision["decision"], ModuleDecision["decision"]]> = [
    ["DENY", "DENY"],
    ["ESCALATE", "ESCALATE"],
    ["INDETERMINATE", "INDETERMINATE"],
  ];

  it.each(decisionCases)("composes ALLOW with %s as %s", async (moduleDecision, expected) => {
    const host = makeHost({
      modules: [
        allowModule("allow"),
        makeModule("policy", {
          beforeAction: async () => ({ decision: moduleDecision }),
        }),
      ],
    });
    await host.initialize();

    expect((await host.beforeAction(makeAction())).decision).toBe(expected);
  });

  it("turns a beforeAction timeout into INDETERMINATE and aborts the call signal", async () => {
    let signalAborted = false;
    const host = makeHost({
      timeouts: { beforeAction: 20 },
      modules: [
        makeModule("slow", {
          beforeAction: (_ctx, call) => new Promise<ModuleDecision>(() => {
            call!.signal.addEventListener("abort", () => {
              signalAborted = true;
            });
          }),
        }),
        allowModule("allow"),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures.map((failure) => failure.code)).toContain("MODULE_TIMEOUT");
    expect(signalAborted).toBe(true);
  });

  it("turns a thrown beforeAction error into INDETERMINATE", async () => {
    const host = makeHost({
      modules: [
        makeModule("broken", {
          beforeAction: async () => {
            throw new Error("policy exploded");
          },
        }),
        allowModule("allow"),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures).toEqual([
      expect.objectContaining({ code: "MODULE_THREW", module: "broken" }),
    ]);
    expect(result.failures[0]?.message).toContain("policy exploded");
  });

  it("turns a malformed beforeAction response into INDETERMINATE", async () => {
    const host = makeHost({
      modules: [
        makeModule("malformed", {
          beforeAction: async () => ({ decision: "MAYBE" }) as unknown as ModuleDecision,
        }),
        allowModule("allow"),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures.map((failure) => failure.code)).toContain(
      "MODULE_MALFORMED_RESPONSE",
    );
  });

  it("turns a missing required module into INDETERMINATE", async () => {
    const host = makeHost({
      requiredModules: ["required-policy"],
      modules: [allowModule("allow")],
    });

    expect((await host.initialize()).ok).toBe(false);
    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures).toEqual([
      expect.objectContaining({
        code: "REQUIRED_MODULE_MISSING",
        module: "required-policy",
      }),
    ]);
  });

  it("turns failed health into INDETERMINATE without calling beforeAction", async () => {
    let beforeActionCalled = false;
    const host = makeHost({
      modules: [
        makeModule("unhealthy", {
          health: async () => ({ healthy: false, message: "policy index unavailable" }),
          beforeAction: async () => {
            beforeActionCalled = true;
            return { decision: "ALLOW" };
          },
        }),
        allowModule("allow"),
      ],
    });
    await host.initialize();

    expect((await host.health()).healthy).toBe(false);
    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures.map((failure) => failure.code)).toContain("MODULE_UNHEALTHY");
    expect(beforeActionCalled).toBe(false);
  });

  it("turns malformed health into INDETERMINATE", async () => {
    const host = makeHost({
      modules: [
        makeModule("bad-health", {
          health: async () => ({ healthy: "yes" }) as unknown as ModuleHealth,
          beforeAction: async () => ({ decision: "ALLOW" }),
        }),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures.map((failure) => failure.code)).toContain(
      "MODULE_MALFORMED_RESPONSE",
    );
  });

  it("keeps DENY above a concurrent module failure", async () => {
    const host = makeHost({
      timeouts: { beforeAction: 20 },
      modules: [
        makeModule("slow", {
          beforeAction: () => new Promise<ModuleDecision>(() => {}),
        }),
        makeModule("deny", {
          beforeAction: async () => ({ decision: "DENY" }),
        }),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("DENY");
    expect(result.failures.map((failure) => failure.code)).toContain("MODULE_TIMEOUT");
  });

  it("fails closed when no module implements beforeAction", async () => {
    const host = makeHost({
      modules: [
        makeModule("evidence-only", {
          capabilities: ["evidence.observe"],
          decisionOwnership: [],
          afterAction: async () => ({ evidenceRefs: [] }),
        }),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction(makeAction());

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures.map((failure) => failure.code)).toContain("NO_DECISION_MODULES");
  });

  it("rejects an invalid action context before calling modules", async () => {
    let called = false;
    const host = makeHost({
      modules: [
        makeModule("allow", {
          beforeAction: async () => {
            called = true;
            return { decision: "ALLOW" };
          },
        }),
      ],
    });
    await host.initialize();

    const result = await host.beforeAction({
      ...makeAction(),
      schema: "wrong-schema",
    } as unknown as ActionContext);

    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures[0]?.code).toBe("INVALID_ACTION_CONTEXT");
    expect(called).toBe(false);
  });

  it("fails closed when an evidence-only module is unhealthy", async () => {
    const host = makeHost({
      modules: [
        allowModule("allow"),
        makeModule(
          "evidence-only",
          {
            capabilities: ["evidence.observe"],
            decisionOwnership: [],
            health: async () => ({ healthy: false }),
          },
        ),
      ],
    });
    await host.initialize();

    expect((await host.beforeAction(makeAction())).decision).toBe("INDETERMINATE");
  });
});

describe("module host initialization and shutdown", () => {
  it("initializes each module once and shuts down in reverse order exactly once", async () => {
    const events: string[] = [];
    const host = makeHost({
      modules: ["first", "second"].map((name) =>
        makeModule(name, {
          init: async () => {
            events.push(`init:${name}`);
            return { healthy: true };
          },
          shutdown: async () => {
            events.push(`shutdown:${name}`);
          },
        }),
      ),
    });

    const [first, second] = await Promise.all([host.initialize(), host.initialize()]);
    expect(first).toBe(second);
    expect(first.ok).toBe(true);
    expect(events).toEqual(["init:first", "init:second"]);

    const [shutdown, repeatedShutdown] = await Promise.all([host.shutdown(), host.shutdown()]);
    expect(shutdown).toBe(repeatedShutdown);
    expect(shutdown.ok).toBe(true);
    expect(events).toEqual([
      "init:first",
      "init:second",
      "shutdown:second",
      "shutdown:first",
    ]);

    const afterShutdown = await host.beforeAction(makeAction());
    expect(afterShutdown.decision).toBe("INDETERMINATE");
    expect(afterShutdown.failures[0]?.code).toBe("HOST_SHUTDOWN");
  });

  it("turns an initialization exception into INDETERMINATE and still runs cleanup", async () => {
    let shutdownCalled = false;
    const host = makeHost({
      modules: [
        makeModule("broken", {
          init: async () => {
            throw new Error("init failed");
          },
          shutdown: async () => {
            shutdownCalled = true;
          },
        }),
        allowModule("allow"),
      ],
    });

    const initialization = await host.initialize();
    expect(initialization.ok).toBe(false);
    expect(initialization.failures[0]?.code).toBe("MODULE_THREW");

    const result = await host.beforeAction(makeAction());
    expect(result.decision).toBe("INDETERMINATE");
    expect(result.failures.map((failure) => failure.code)).toContain("MODULE_THREW");

    await host.shutdown();
    expect(shutdownCalled).toBe(true);
  });

  it("honors the manifest startup budget as an initialization timeout", async () => {
    const host = makeHost({
      modules: [
        makeModule("slow-init", {
          init: () => new Promise<ModuleHealth>(() => {}),
        }),
      ],
    });

    const initialization = await host.initialize();
    expect(initialization.ok).toBe(false);
    expect(initialization.failures[0]?.code).toBe("MODULE_TIMEOUT");
  });

  it("reports shutdown errors while keeping the host closed", async () => {
    const host = makeHost({
      modules: [
        makeModule("broken-shutdown", {
          shutdown: async () => {
            throw new Error("cleanup failed");
          },
        }),
      ],
    });
    await host.initialize();

    const shutdown = await host.shutdown();

    expect(shutdown.ok).toBe(false);
    expect(shutdown.failures[0]?.code).toBe("MODULE_THREW");
    expect((await host.beforeAction(makeAction())).failures[0]?.code).toBe("HOST_SHUTDOWN");
  });

  it("refuses to register or change required modules after initialization", async () => {
    const host = makeHost({ modules: [allowModule("allow")] });
    await host.initialize();

    expect(() => host.register(allowModule("late"))).toThrow(/before initialization/);
    expect(() => host.requireModule("late-required")).toThrow(/before initialization/);
  });
});

describe("module host evidence lifecycle", () => {
  it("aggregates afterAction evidence without exposing a decision field", async () => {
    const action = makeAction();
    const result: ActionResult = { status: "succeeded" };
    const firstEvidence = makeEvidence("executor.outcome");
    const secondEvidence = makeEvidence("scanner.findings");
    const host = makeHost({
      modules: [
        makeModule("first", {
          beforeAction: async () => ({ decision: "ALLOW" }),
          afterAction: async (ctx, observed) => {
            expect(ctx.actionId).toBe(action.actionId);
            expect(Object.isFrozen(observed)).toBe(true);
            expect(observed).toEqual(result);
            expect(observed).not.toBe(result);
            return {
              decision: "DENY",
              evidenceRefs: [firstEvidence],
              observations: [{ outcome: "written" }],
            } as unknown as ModuleEvidence;
          },
        }),
        makeModule("second", {
          beforeAction: async () => ({ decision: "ALLOW" }),
          afterAction: async () => ({ evidenceRefs: [secondEvidence] }),
        }),
      ],
    });
    await host.initialize();

    const after = await host.afterAction(action, result);

    expect(after.ok).toBe(true);
    expect(after.evidenceRefs).toEqual([firstEvidence, secondEvidence]);
    expect(after.observations).toEqual([{ outcome: "written" }]);
    expect(after).not.toHaveProperty("decision");
    expect((await host.beforeAction(action)).decision).toBe("ALLOW");
  });

  it("reports afterAction timeouts as incomplete evidence", async () => {
    const host = makeHost({
      timeouts: { afterAction: 20 },
      modules: [
        makeModule("slow-evidence", {
          afterAction: () => new Promise<never>(() => {}),
        }),
      ],
    });
    await host.initialize();

    const after = await host.afterAction(makeAction(), { status: "succeeded" });

    expect(after.ok).toBe(false);
    expect(after.failures[0]?.code).toBe("MODULE_TIMEOUT");
  });

  it("requires every evidence verifier to pass", async () => {
    const host = makeHost({
      modules: [
        makeModule("valid", {
          verifyEvidence: async (bundle) => {
            expect(Object.isFrozen(bundle)).toBe(true);
            return { valid: true };
          },
        }),
        makeModule("invalid", {
          verifyEvidence: async () => ({
            valid: false,
            reasonCode: "DIGEST_MISMATCH",
          }),
        }),
      ],
    });
    await host.initialize();

    const verification = await host.verifyEvidence(makeBundle());

    expect(verification.valid).toBe(false);
    expect(verification.reasonCode).toBe("DIGEST_MISMATCH");
    expect(verification.verifications).toHaveLength(2);
  });

  it("turns a malformed verifier response into invalid evidence", async () => {
    const host = makeHost({
      modules: [
        makeModule("malformed", {
          verifyEvidence: async () => ({ valid: "yes" }) as unknown as {
            valid: boolean;
          },
        }),
      ],
    });
    await host.initialize();

    const verification = await host.verifyEvidence(makeBundle());

    expect(verification.valid).toBe(false);
    expect(verification.failures[0]?.code).toBe("MODULE_MALFORMED_RESPONSE");
  });

  it("does not treat a missing verifier as successful verification", async () => {
    const host = makeHost({ modules: [allowModule("allow")] });
    await host.initialize();

    const verification = await host.verifyEvidence(makeBundle());

    expect(verification.valid).toBe(false);
    expect(verification.failures[0]?.code).toBe("NO_VERIFIER");
  });
});

describe("module host manifest validation", () => {
  it("rejects duplicate module names", () => {
    const host = makeHost({ modules: [allowModule("duplicate")] });

    expect(() => host.register(allowModule("duplicate"))).toThrow(/already registered/);
  });

  it("rejects unsupported module API versions", () => {
    const host = makeHost();
    expect(() => host.register(
      makeModule("future", {}, { apiVersion: 2 }),
    )).toThrow(/host supports API 1/);
  });

  it("rejects a malformed manifest before initialization", () => {
    const host = makeHost();

    expect(() => host.register(
      makeModule("unsigned", {}, { artifact: { digest: "not-a-digest", signatureRef: "" } }),
    )).toThrow(/Invalid module manifest/);
  });
});
