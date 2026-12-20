import { afterEach, describe, expect, it, vi } from "vitest";
import type { CompiledAction, CalibrationRecord } from "../../lab-contracts/src/index.js";
import {
  HttpJsonTransportError,
  NodeFetchHttpJsonTransport,
  OPENTRONS_INSTRUMENT_ID,
  OPENTRONS_RUN_PROTOCOL_REFUSAL,
  OpentronsDriver,
  SHADOW_MODE_NO_ACTUATION,
  sanitizeMetadata,
  type HttpJsonRequest,
  type HttpJsonResponse,
  type HttpJsonTransport,
} from "../src/index.js";

const ROBOT = { instrument_id: OPENTRONS_INSTRUMENT_ID, kind: "opentrons", model: "Opentrons Flex", firmware: "9.1.0" };
const HEALTH = { state: "healthy", checked_at: "2026-12-15T10:00:00.000Z", message: "ready" };

class RecordingTransport implements HttpJsonTransport {
  readonly calls: HttpJsonRequest[] = [];
  private readonly responses: Array<HttpJsonResponse | Error>;

  constructor(responses: Array<HttpJsonResponse | Error>) {
    this.responses = responses;
  }

  async request(request: HttpJsonRequest): Promise<HttpJsonResponse> {
    this.calls.push(request);
    const next = this.responses.shift();
    if (next === undefined) throw new Error("Unexpected transport call");
    if (next instanceof Error) throw next;
    return next;
  }
}

function ok(body: unknown, status = 200): HttpJsonResponse {
  return { status, headers: { "content-type": "application/json", authorization: "Bearer do-not-leak", "x-request-id": "req-1" }, body };
}

function driver(transport: HttpJsonTransport, options: Record<string, unknown> = {}): OpentronsDriver {
  return new OpentronsDriver({ base_url: "https://robot.example", transport, ...options });
}

function stopAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "stop-1",
    capability: "safety_stop",
    instrument_id: OPENTRONS_INSTRUMENT_ID,
    parameters: { run_id: "run-1" },
    effect: "safety",
    risk: "low",
    reversible: true,
    preconditions: [],
    ...overrides,
  };
}

function protocolAction(): CompiledAction {
  return stopAction({ capability: "run_protocol", effect: "physical", risk: "high", reversible: false, parameters: {} });
}

afterEach(() => vi.unstubAllGlobals());

describe("Opentrons mode safety", () => {
  it("defaults to shadow and never calls transport for any execute action", async () => {
    const transport = new RecordingTransport([]);
    const instance = driver(transport);
    expect(instance.mode).toBe("shadow");
    for (const action of [stopAction(), protocolAction(), stopAction({ capability: "unknown" })]) {
      const result = await instance.execute(action);
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe(SHADOW_MODE_NO_ACTUATION);
    }
    expect(transport.calls).toEqual([]);
  });

  it("performs only a supervised safety stop at the exact endpoint", async () => {
    const transport = new RecordingTransport([ok({ stopped: true }, 202)]);
    const result = await driver(transport, { mode: "supervised" }).execute(stopAction());
    expect(result.status).toBe("succeeded");
    expect(transport.calls).toEqual([{ url: "https://robot.example/runs/run-1/actions/stop", method: "POST", body: {} }]);
  });

  it("uses configured run_id and stop() shares the supervised stop endpoint", async () => {
    const transport = new RecordingTransport([ok({}), ok({})]);
    const instance = driver(transport, { mode: "supervised", run_id: "configured-run" });
    expect((await instance.execute(stopAction({ parameters: {} }))).status).toBe("succeeded");
    await instance.stop();
    expect(transport.calls.map((call) => call.url)).toEqual([
      "https://robot.example/runs/configured-run/actions/stop",
      "https://robot.example/runs/configured-run/actions/stop",
    ]);
  });

  it("keeps shadow stop local without transport", async () => {
    const transport = new RecordingTransport([]);
    const instance = driver(transport, { run_id: "run-1" });
    await instance.stop();
    expect(instance.isStoppedLocally()).toBe(true);
    expect(transport.calls).toEqual([]);
  });

  it("keeps supervised stop local when no run_id is configured", async () => {
    const transport = new RecordingTransport([]);
    const instance = driver(transport, { mode: "supervised" });
    await instance.stop();
    expect(instance.isStoppedLocally()).toBe(true);
    expect(transport.calls).toEqual([]);
  });

  it("refuses run_protocol in supervised mode with a named reason until separately reviewed", async () => {
    const transport = new RecordingTransport([]);
    const result = await driver(transport, { mode: "supervised" }).execute(protocolAction());
    expect(result.error?.code).toBe(OPENTRONS_RUN_PROTOCOL_REFUSAL);
    expect(result.error?.message).toContain("separately reviewed");
    expect(transport.calls).toEqual([]);
  });

  it("exposes the adapter lifecycle with shadow connect staying offline and supervised connect probing", async () => {
    const shadowTransport = new RecordingTransport([]);
    const shadow = driver(shadowTransport);
    expect(await shadow.connect()).toMatchObject({ state: "connected", shadow: true, adapter: "opentrons" });
    expect(await shadow.status()).toMatchObject({ capability_health: "healthy", action_count: 3 });
    expect(shadow.descriptors().map((descriptor) => descriptor.name)).toEqual(["read_status", "safety_stop", "run_protocol"]);
    await shadow.disconnect();
    expect((await shadow.status()).state).toBe("disconnected");
    expect(shadowTransport.calls).toEqual([]);

    const supervisedTransport = new RecordingTransport([ok(ROBOT), ok(HEALTH)]);
    const supervised = driver(supervisedTransport, { mode: "supervised" });
    expect(await supervised.connect()).toMatchObject({ state: "connected", shadow: false });
    expect(supervisedTransport.calls.map((call) => call.url)).toEqual(["https://robot.example/robot", "https://robot.example/health"]);
  });

  it("rejects mismatched safety metadata, missing run ID, and wrong instrument", async () => {
    const transport = new RecordingTransport([]);
    const instance = driver(transport, { mode: "supervised" });
    expect((await instance.execute(stopAction({ effect: "physical" }))).error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
    expect((await instance.execute(stopAction({ parameters: {} }))).error?.code).toBe("RUN_ID_REQUIRED");
    expect((await instance.execute(stopAction({ instrument_id: "other" }))).error?.code).toBe("INSTRUMENT_MISMATCH");
    expect(transport.calls).toEqual([]);
  });
});

describe("Opentrons reads and validation", () => {
  it("identifies the robot and preserves sanitized raw metadata", async () => {
    const transport = new RecordingTransport([ok({ ...ROBOT, token: "secret-token" })]);
    const result = await driver(transport).identify();
    expect(result.instrument_id).toBe(OPENTRONS_INSTRUMENT_ID);
    expect(transport.calls[0]).toEqual({ url: "https://robot.example/robot", method: "GET" });
    expect(result.metadata?.status).toBe(200);
    expect(JSON.stringify(result)).not.toContain("secret-token");
    expect(JSON.stringify(result)).not.toContain("do-not-leak");
  });

  it("reports validated health", async () => {
    const transport = new RecordingTransport([ok(HEALTH)]);
    expect(await driver(transport).health()).toMatchObject(HEALTH);
    expect(transport.calls[0]?.url).toBe("https://robot.example/health");
  });

  it("normalizes native Opentrons robot and health payloads", async () => {
    const transport = new RecordingTransport([
      ok({ robot_id: "native-robot-1", model: "Opentrons Flex", firmware_version: "10.0.0" }),
      ok({ name: "opentrons", api_version: "2.21.0", firmware_version: "10.0.0" }),
    ]);
    const instance = driver(transport);
    expect(await instance.identify()).toMatchObject({
      instrument_id: OPENTRONS_INSTRUMENT_ID,
      kind: "opentrons",
      model: "Opentrons Flex",
      firmware: "10.0.0",
      serial: "native-robot-1",
    });
    expect(await instance.health()).toMatchObject({ state: "healthy", message: "opentrons API 2.21.0" });
  });

  it("rejects invalid health using the shared validator and preserves raw evidence", async () => {
    const transport = new RecordingTransport([ok({ state: "fine", checked_at: "yesterday", message: "" })]);
    await expect(driver(transport).health()).rejects.toMatchObject({
      name: "OpentronsValidationError",
      metadata: { raw: { state: "fine", checked_at: "yesterday", message: "" } },
    });
  });

  it("rejects mismatched robot identity", async () => {
    const transport = new RecordingTransport([ok({ ...ROBOT, instrument_id: "other-robot" })]);
    await expect(driver(transport).identify()).rejects.toThrow("does not match");
  });

  it("lists runs with raw metadata and read delegates to listRuns", async () => {
    const transport = new RecordingTransport([ok({ runs: [{ id: "run-1" }] }), ok([{ id: "run-2" }])]);
    const instance = driver(transport);
    const listed = await instance.listRuns();
    const read = await instance.read();
    expect(listed.metadata).toMatchObject({ status: 200, runs: [{ id: "run-1" }] });
    expect(read.metadata).toMatchObject({ operation: "list_runs", runs: [{ id: "run-2" }] });
    expect(transport.calls.map((call) => call.url)).toEqual(["https://robot.example/runs", "https://robot.example/runs"]);
  });

  it("gets a run by encoded, path-safe ID", async () => {
    const transport = new RecordingTransport([ok({ id: "run-1", status: "succeeded" })]);
    const result = await driver(transport).getRun("run-1");
    expect(result.metadata).toMatchObject({ status: 200, run: { id: "run-1", status: "succeeded" } });
    expect(transport.calls[0]?.url).toBe("https://robot.example/runs/run-1");
  });

  it("rejects run path injection and invalid list payloads before transport", async () => {
    const transport = new RecordingTransport([ok({ runs: "not-an-array" })]);
    const instance = driver(transport);
    await expect(instance.getRun("../escape")).rejects.toThrow("path-safe");
    expect(transport.calls).toEqual([]);
    await expect(instance.listRuns()).rejects.toThrow("Invalid runs response");
  });

  it("surfaces HTTP errors and redacts their raw metadata", async () => {
    const error = new HttpJsonTransportError("HTTP_ERROR", "HTTP 503", { status: 503, metadata: { raw: { token: "secret" } } });
    const transport = new RecordingTransport([error]);
    const result = await driver(transport, { mode: "supervised" }).execute(stopAction());
    expect(result).toMatchObject({ status: "failed", error: { code: "HTTP_ERROR", metadata: { raw: { token: "[REDACTED]" } } } });
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});

describe("calibration and capabilities", () => {
  it("returns an explicit validated missing calibration record", async () => {
    const result = await driver(new RecordingTransport([])).calibration();
    expect(result).toMatchObject({ instrument_id: OPENTRONS_INSTRUMENT_ID, status: "missing", metadata: { configured: false } });
  });

  it("returns a copy of valid configured calibration", async () => {
    const calibration: CalibrationRecord = {
      instrument_id: OPENTRONS_INSTRUMENT_ID,
      status: "valid",
      calibrated_at: "2026-12-01T00:00:00.000Z",
      valid_until: "2027-01-01T00:00:00.000Z",
      evidence_sha256: "a".repeat(64),
    };
    const result = await driver(new RecordingTransport([]), { calibration }).calibration();
    expect(result).toMatchObject({ ...calibration, metadata: { configured: true } });
    expect(result).not.toBe(calibration);
  });

  it("rejects invalid or mismatched calibration at construction", () => {
    expect(() => driver(new RecordingTransport([]), { calibration: { instrument_id: OPENTRONS_INSTRUMENT_ID, status: "valid", evidence_sha256: "bad" } })).toThrow("Invalid calibration");
    expect(() => driver(new RecordingTransport([]), { calibration: { instrument_id: "other", status: "valid" } })).toThrow("does not match");
  });

  it("advertises read, safety stop, and high-risk irreversible physical protocol metadata", () => {
    const result = driver(new RecordingTransport([]), { model: "OT-2" }).capabilities();
    expect(result).toMatchObject({ instrument_id: OPENTRONS_INSTRUMENT_ID, kind: "opentrons", model: "OT-2", provenance: "real" });
    expect(result.actions).toEqual([
      { name: "read_status", effect: "read", risk: "low", reversible: true },
      { name: "safety_stop", effect: "safety", risk: "low", reversible: true },
      { name: "run_protocol", effect: "physical", risk: "high", reversible: false },
    ]);
  });
});

describe("guarded transport", () => {
  it.each(["http://robot.example", "ftp://robot.example", "https://user:pass@robot.example", "https://robot.example?token=x"])(
    "rejects unsafe URL %s before fetch",
    async (url) => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);
      await expect(new NodeFetchHttpJsonTransport().request({ url, method: "GET" })).rejects.toMatchObject({ code: "INSECURE_URL" });
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );

  it("rejects unsafe base URLs in driver construction", () => {
    expect(() => new OpentronsDriver({ base_url: "http://192.168.1.20:31950" })).toThrow(/HTTPS or loopback/);
  });

  it("accepts HTTPS and loopback HTTP without fetching", () => {
    expect(() => new NodeFetchHttpJsonTransport(1)).not.toThrow();
    expect(() => new OpentronsDriver({ base_url: "http://127.0.0.1:31950", transport: new RecordingTransport([]) })).not.toThrow();
    expect(() => new OpentronsDriver({ base_url: "http://[::1]:31950", transport: new RecordingTransport([]) })).not.toThrow();
  });

  it("parses JSON and sends deterministic headers without credentials", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify(HEALTH), { status: 200, headers: { "content-type": "application/json" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await new NodeFetchHttpJsonTransport(100).request({ url: "https://robot.example/health", method: "GET" });
    expect(result.body).toEqual(HEALTH);
    expect(fetchMock).toHaveBeenCalledWith("https://robot.example/health", expect.objectContaining({ headers: { accept: "application/json" }, redirect: "error" }));
  });

  it("converts fetch abort into TIMEOUT", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new DOMException("timed out", "TimeoutError")));
    await expect(new NodeFetchHttpJsonTransport(1).request({ url: "https://robot.example/health", method: "GET" })).rejects.toMatchObject({ code: "TIMEOUT" });
  });

  it("converts non-2xx JSON responses into HTTP_ERROR with sanitized metadata", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: "busy", token: "hidden" }), { status: 503 })));
    await expect(new NodeFetchHttpJsonTransport().request({ url: "https://robot.example/health", method: "GET" })).rejects.toMatchObject({
      code: "HTTP_ERROR",
      status: 503,
      metadata: { raw: { error: "busy", token: "[REDACTED]" } },
    });
  });

  it("converts invalid JSON into INVALID_JSON with bounded raw evidence", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not-json", { status: 200 })));
    await expect(new NodeFetchHttpJsonTransport().request({ url: "https://robot.example/health", method: "GET" })).rejects.toMatchObject({
      code: "INVALID_JSON",
      metadata: { raw: "not-json" },
    });
  });

  it("makes repeated driver requests deterministic", async () => {
    const transport = new RecordingTransport([ok({ runs: [] }), ok({ runs: [] })]);
    const instance = driver(transport);
    expect(await instance.read()).toEqual(await instance.read());
    expect(transport.calls[0]).toEqual(transport.calls[1]);
  });

  it("redacts nested secrets and authorization text", () => {
    const sanitized = sanitizeMetadata({ token: "x", nested: [{ password: "y" }], text: "Bearer abc.def authorization=z" });
    expect(JSON.stringify(sanitized)).not.toMatch(/abc\.def|authorization=z|"x"|"y"/);
  });
});
