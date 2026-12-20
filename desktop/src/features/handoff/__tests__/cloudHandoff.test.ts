import { describe, expect, it, vi } from "vitest";

import {
  CLOUD_HANDOFF_PATH,
  CloudHandoffClient,
  canTransition,
  validateCloudEndpoint,
  type CloudHandoffState,
  type CloudHandoffTransport,
} from "../cloudHandoff";
import { buildSessionHandoff, type HandoffSource } from "../handoffBundle";
import { message, minimalBundle, source } from "./fixtures";

const now = () => new Date("2026-12-02T12:00:00.000Z");

function bundle(overrides: Partial<HandoffSource> = {}) {
  return buildSessionHandoff(source(overrides));
}

/** A transport that resolves with one confirmed receipt and records calls. */
function receiptTransport(receipt: unknown = { handoffId: "job-42" }) {
  return vi.fn<CloudHandoffTransport>(async () => receipt as never);
}

function client(
  options: Partial<ConstructorParameters<typeof CloudHandoffClient>[0]> = {},
) {
  return new CloudHandoffClient({
    target: { endpoint: "https://cloud.example.com", label: "Cloud" },
    now,
    ...options,
  });
}

const fakeOpenAiKey = ["sk-", "live-abcdefghijklmnopqrstuvwxyz123456"].join("");

describe("cloud endpoint validation", () => {
  it("rejects a missing endpoint as a missing target", () => {
    for (const value of [null, undefined, "", "   "]) {
      const check = validateCloudEndpoint(value);
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe("missing");
        expect(check.message).toContain("No cloud target is configured");
      }
    }
  });

  it("accepts only https", () => {
    for (const value of ["http://cloud.example.com", "ftp://cloud.example.com", "javascript:alert(1)"]) {
      const check = validateCloudEndpoint(value);
      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.code).toBe("insecure");
        expect(check.message).toContain("https");
      }
    }
    expect(validateCloudEndpoint("https://cloud.example.com").ok).toBe(true);
  });

  it("rejects a relative or credential-carrying or query-bearing endpoint", () => {
    expect(validateCloudEndpoint("cloud.example.com")).toMatchObject({
      ok: false,
      code: "invalid",
    });
    expect(
      validateCloudEndpoint("https://user:pass@cloud.example.com"),
    ).toMatchObject({ ok: false, code: "invalid" });
    expect(
      validateCloudEndpoint("https://cloud.example.com/?token=1"),
    ).toMatchObject({ ok: false, code: "invalid" });
    expect(
      validateCloudEndpoint("https://cloud.example.com/#frag"),
    ).toMatchObject({ ok: false, code: "invalid" });
  });

  it("normalises the base and derives the handoff URL", () => {
    expect(validateCloudEndpoint("https://cloud.example.com/base/")).toEqual({
      ok: true,
      base: "https://cloud.example.com/base",
      url: `https://cloud.example.com/base${CLOUD_HANDOFF_PATH}`,
    });
    expect(validateCloudEndpoint("https://cloud.example.com")).toMatchObject({
      ok: true,
      url: `https://cloud.example.com${CLOUD_HANDOFF_PATH}`,
    });
  });
});

describe("cloud handoff state machine", () => {
  it("only reaches handed_off through requesting", () => {
    expect(canTransition("idle", "handed_off")).toBe(false);
    expect(canTransition("idle", "requesting")).toBe(true);
    // A bundle refused by the secret/size gate fails before any request.
    expect(canTransition("idle", "error")).toBe(true);
    expect(canTransition("requesting", "handed_off")).toBe(true);
    expect(canTransition("requesting", "unavailable")).toBe(false);
    expect(canTransition("handed_off", "requesting")).toBe(true);
    expect(canTransition("unavailable", "requesting")).toBe(true);
    expect(canTransition("error", "requesting")).toBe(true);
  });

  it("resets to idle from a terminal state", async () => {
    const instance = client({ transport: receiptTransport() });
    await instance.handoff(bundle());
    expect(instance.state.status).toBe("handed_off");
    expect(instance.reset()).toEqual({ status: "idle" });
    expect(instance.state.status).toBe("idle");
  });
});

describe("cloud handoff without a target", () => {
  it("is unavailable and names what is missing", async () => {
    const transport = receiptTransport();
    const instance = new CloudHandoffClient({ transport, now });
    const state = await instance.handoff(bundle());
    expect(state).toMatchObject({ status: "unavailable", reason: "no_target" });
    if (state.status === "unavailable") {
      expect(state.message).toContain("No cloud target is configured");
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("is unavailable for an http endpoint", async () => {
    const transport = receiptTransport();
    const instance = client({
      target: { endpoint: "http://cloud.example.com" },
      transport,
    });
    const state = await instance.handoff(bundle());
    expect(state).toMatchObject({
      status: "unavailable",
      reason: "insecure_endpoint",
    });
    expect(transport).not.toHaveBeenCalled();
  });

  it("is unavailable when the build has no transport", async () => {
    const state = await client().handoff(bundle());
    expect(state).toMatchObject({
      status: "unavailable",
      reason: "no_transport",
    });
    if (state.status === "unavailable") {
      expect(state.message).toContain("no cloud transport");
    }
  });
});

describe("cloud handoff request", () => {
  it("posts the serialised bundle to the validated https URL", async () => {
    const transport = receiptTransport({ handoffId: "job-42" });
    const instance = client({ transport });
    const state = await instance.handoff(bundle());

    expect(transport).toHaveBeenCalledOnce();
    const request = transport.mock.calls[0]![0];
    expect(request.url).toBe(
      `https://cloud.example.com${CLOUD_HANDOFF_PATH}`,
    );
    expect(JSON.parse(request.body)).toMatchObject({
      format: "dirgha.session-handoff",
      schemaVersion: 1,
      session: { threadId: "thread-1" },
    });
    expect(state).toEqual({
      status: "handed_off",
      target: { endpoint: "https://cloud.example.com", label: "Cloud" },
      handoffId: "job-42",
      watchUrl: null,
      handedOffAt: "2026-12-02T12:00:00.000Z",
    });
  });

  it("carries an https watch URL when the cloud reports one", async () => {
    const instance = client({
      transport: receiptTransport({
        handoffId: "job-7",
        watchUrl: "https://cloud.example.com/jobs/job-7",
      }),
    });
    const state = await instance.handoff(bundle());
    expect(state).toMatchObject({
      status: "handed_off",
      handoffId: "job-7",
      watchUrl: "https://cloud.example.com/jobs/job-7",
    });
  });

  it("walks idle -> requesting -> handed_off for subscribers", async () => {
    const seen: CloudHandoffState["status"][] = [];
    const instance = client({ transport: receiptTransport() });
    const unsubscribe = instance.subscribe((state) => seen.push(state.status));
    expect(instance.state.status).toBe("idle");
    await instance.handoff(bundle());
    expect(seen).toEqual(["requesting", "handed_off"]);
    unsubscribe();
    await instance.reset();
    expect(seen).toHaveLength(2);
  });

  it("sends one request when the button is pressed twice", async () => {
    let release: (value: { handoffId: string }) => void = () => undefined;
    const transport = vi.fn<CloudHandoffTransport>(
      () => new Promise((resolve) => (release = resolve)),
    );
    const instance = client({ transport });
    const first = instance.handoff(bundle());
    const second = instance.handoff(bundle());
    expect(instance.state.status).toBe("requesting");
    release({ handoffId: "job-1" });
    expect((await first).status).toBe("handed_off");
    expect(await second).toMatchObject({ status: "requesting" });
    expect(transport).toHaveBeenCalledOnce();
  });
});

describe("cloud handoff never fabricates success", () => {
  it("surfaces a transport rejection as an error", async () => {
    const transport = vi.fn<CloudHandoffTransport>(async () => {
      throw new Error("network unreachable");
    });
    const state = await client({ transport }).handoff(bundle());
    expect(state).toMatchObject({
      status: "error",
      code: "transport_failed",
      message: "network unreachable",
    });
  });

  it("rejects a receipt without a handoff id", async () => {
    for (const receipt of [{}, { handoffId: "" }, { handoffId: 7 }, null, "ok"]) {
      const state = await client({
        transport: receiptTransport(receipt),
      }).handoff(bundle());
      expect(state).toMatchObject({
        status: "error",
        code: "invalid_response",
      });
      if (state.status === "error") {
        expect(state.message).toContain("without a handoff id");
      }
    }
  });

  it("rejects a receipt whose watch URL is not https", async () => {
    const state = await client({
      transport: receiptTransport({
        handoffId: "job-1",
        watchUrl: "http://cloud.example.com/jobs/1",
      }),
    }).handoff(bundle());
    expect(state).toMatchObject({ status: "error", code: "invalid_response" });
  });

  it("refuses to upload a bundle that still carries a credential", async () => {
    const transport = receiptTransport();
    const state = await client({ transport }).handoff(
      minimalBundle({
        messages: [message({ text: `token: ${fakeOpenAiKey}` })],
      }),
    );
    expect(state).toMatchObject({ status: "error", code: "invalid_bundle" });
    if (state.status === "error") {
      expect(state.message).toContain("before exporting");
    }
    expect(transport).not.toHaveBeenCalled();
  });

  it("refuses an oversized bundle before the request", async () => {
    const transport = receiptTransport();
    const long = "y".repeat(2048);
    const state = await client({ transport }).handoff(
      minimalBundle({
        messages: Array.from({ length: 600 }, (_, index) =>
          message({ text: `${index} ${long}` }),
        ),
      }),
    );
    expect(state).toMatchObject({ status: "error", code: "invalid_bundle" });
    expect(transport).not.toHaveBeenCalled();
  });
});
