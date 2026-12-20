import { describe, expect, it } from "vitest";
import type { CalibrationRecord, CompiledAction, LabObservation } from "../../lab-contracts/src/index.js";
import {
  HttpJsonSila2Transport,
  SILA2_INSTRUMENT_ID,
  Sila2Driver,
  type HttpJsonResponse,
  type HttpJsonTransport,
  type LabDriverAdapter,
  type Sila2RequestFrame,
  type Sila2ResponseFrame,
  type Sila2Transport,
} from "../src/index.js";

const NOW = new Date("2026-12-19T12:00:00.000Z");
const clock = () => new Date(NOW);

const CALIBRATION: CalibrationRecord = {
  instrument_id: SILA2_INSTRUMENT_ID,
  status: "valid",
  calibrated_at: "2026-12-01T00:00:00.000Z",
  valid_until: "2027-12-01T00:00:00.000Z",
  evidence_sha256: "b".repeat(64),
};

const DESCRIPTORS = [
  { name: "read_status", effect: "read" as const, risk: "low" as const, reversible: true },
  { name: "safety_stop", effect: "safety" as const, risk: "low" as const, reversible: true },
  { name: "measure", effect: "read" as const, risk: "low" as const, reversible: true },
  { name: "dispense", effect: "physical" as const, risk: "moderate" as const, reversible: false },
];

function observation(): LabObservation {
  return {
    schema: "dirgha.lab.observation/1",
    observation_id: "obs-1",
    experiment_id: "exp-1",
    sample_id: "sample-1",
    instrument_id: SILA2_INSTRUMENT_ID,
    occurred_at: NOW.toISOString(),
    unit: "C",
    value: 42,
    raw_artifact: { sha256: "c".repeat(64), media_type: "application/json" },
    qc: "pass",
    provenance: "real",
  };
}

class FixtureSila2Transport implements Sila2Transport {
  readonly frames: Sila2RequestFrame[] = [];

  constructor(
    private readonly handler: (frame: Sila2RequestFrame) => Sila2ResponseFrame | Promise<Sila2ResponseFrame> = defaultHandler,
  ) {}

  async send(frame: Sila2RequestFrame): Promise<Sila2ResponseFrame> {
    this.frames.push(structuredClone(frame));
    return this.handler(frame);
  }
}

function defaultHandler(frame: Sila2RequestFrame): Sila2ResponseFrame {
  if (frame.operation === "describe") {
    return { status: "ok", payload: { model: "Fixture instrument", firmware: "1.0.0", serial: "fixture-1" } };
  }
  if (frame.operation === "status") {
    return { status: "ok", payload: { state: "healthy", message: "fixture ready" } };
  }
  if (frame.operation === "read") {
    return { status: "ok", payload: { observations: [observation()], artifacts: [] } };
  }
  if (frame.operation === "command" && frame.command === "measure") {
    return { status: "ok", payload: { observations: [observation()], artifacts: [] } };
  }
  if (frame.operation === "command" && frame.command === "dispense") {
    return { status: "ok", payload: { dispensed: true } };
  }
  if (frame.operation === "command" && frame.command === "safety_stop") {
    return { status: "ok", payload: { stopped: true } };
  }
  return { status: "error", error: { code: "UNKNOWN_OPERATION", message: "unsupported fixture frame" } };
}

function driver(transport: Sila2Transport, options: Record<string, unknown> = {}): Sila2Driver {
  return new Sila2Driver({
    endpoint: "https://sila.example",
    transport,
    calibration: CALIBRATION,
    descriptors: DESCRIPTORS,
    clock,
    ...options,
  });
}

function readAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "measure-1",
    capability: "measure",
    instrument_id: SILA2_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1" },
    effect: "read",
    risk: "low",
    reversible: true,
    preconditions: [],
    ...overrides,
  };
}

function physicalAction(overrides: Partial<CompiledAction> = {}): CompiledAction {
  return {
    id: "dispense-1",
    capability: "dispense",
    instrument_id: SILA2_INSTRUMENT_ID,
    parameters: { sample_id: "sample-1", volume_ul: 10 },
    effect: "physical",
    risk: "moderate",
    reversible: false,
    preconditions: ["fixture only"],
    ...overrides,
  };
}

describe("Sila2Driver shadow boundary", () => {
  it("never sends a frame in shadow mode across the full adapter lifecycle", async () => {
    const transport = new FixtureSila2Transport();
    const instance = driver(transport);
    const adapter: LabDriverAdapter = instance;
    expect(instance.mode).toBe("shadow");
    expect(adapter.descriptors()).toHaveLength(4);
    const connected = await instance.connect();
    expect(connected).toMatchObject({ state: "connected", shadow: true, adapter: "sila2" });
    expect((await instance.identify()).instrument_id).toBe(SILA2_INSTRUMENT_ID);
    expect((await instance.health()).state).toBe("healthy");
    expect(instance.capabilities().health).toBe("healthy");
    expect((await instance.calibration()).status).toBe("valid");
    expect(await instance.read()).toMatchObject({ observations: [], artifacts: [], metadata: { shadow: true } });
    expect((await instance.status()).shadow).toBe(true);
    for (const action of [readAction(), physicalAction(), { ...readAction(), capability: "unknown" }]) {
      const result = await instance.execute(action, { approval_ref: "approval-1" });
      expect(result.status).toBe("failed");
      expect(result.error?.code).toBe("SHADOW_MODE_NO_ACTUATION");
    }
    await instance.stop();
    expect(instance.isStoppedLocally()).toBe(true);
    await instance.disconnect();
    expect((await instance.status()).state).toBe("disconnected");
    expect(transport.frames).toEqual([]);
  });
});

describe("Sila2Driver supervised fixture transport", () => {
  it("connects, identifies, reports health, reads observations and executes read commands", async () => {
    const transport = new FixtureSila2Transport();
    const instance = driver(transport, { mode: "supervised" });
    expect(await instance.connect()).toMatchObject({ state: "connected", shadow: false });
    expect(await instance.identify()).toMatchObject({
      instrument_id: SILA2_INSTRUMENT_ID,
      kind: "sila2",
      model: "Fixture instrument",
      firmware: "1.0.0",
      serial: "fixture-1",
    });
    expect(await instance.health()).toMatchObject({ state: "healthy", message: "fixture ready" });
    expect(instance.capabilities()).toMatchObject({ provenance: "real", health: "healthy", kind: "sila2" });
    const read = await instance.read({ sample_id: "sample-1" });
    expect(read.observations).toHaveLength(1);
    expect(read.metadata).toMatchObject({ operation: "sila2_read", feature: "instrument" });
    const executed = await instance.execute(readAction());
    expect(executed.status).toBe("succeeded");
    expect(executed.observations).toHaveLength(1);
    expect(transport.frames.map((frame) => `${frame.operation}:${frame.command ?? ""}`)).toEqual([
      "describe:",
      "status:",
      "read:",
      "command:measure",
    ]);
  });

  it("fails closed for physical commands without opt-in or approval_ref and sends no frame", async () => {
    const transport = new FixtureSila2Transport();
    const noOptIn = driver(transport, { mode: "supervised" });
    const denied = await noOptIn.execute(physicalAction(), { approval_ref: "approval-1" });
    expect(denied).toMatchObject({ status: "failed", error: { code: "PHYSICAL_OPT_IN_REQUIRED" } });
    expect(transport.frames).toEqual([]);

    const noApproval = driver(transport, { mode: "supervised", allow_supervised_physical: true });
    const deniedApproval = await noApproval.execute(physicalAction());
    expect(deniedApproval).toMatchObject({ status: "failed", error: { code: "APPROVAL_REF_REQUIRED" } });
    expect(transport.frames).toEqual([]);

    const allowed = driver(transport, { mode: "supervised", allow_supervised_physical: true });
    const result = await allowed.execute(physicalAction(), { approval_ref: "approval-42" });
    expect(result.status).toBe("succeeded");
    expect(result.artifacts).toHaveLength(1);
    expect(transport.frames.map((frame) => frame.operation)).toEqual(["describe", "command"]);
    expect(transport.frames[1]).toMatchObject({
      operation: "command",
      command: "dispense",
      metadata: { action_id: "dispense-1", approval_ref: "approval-42" },
    });
  });

  it("rejects mismatched metadata, wrong instrument and unsupported capability before transport", async () => {
    const transport = new FixtureSila2Transport();
    const instance = driver(transport, { mode: "supervised", allow_supervised_physical: true });
    expect((await instance.execute(readAction({ instrument_id: "other" }))).error?.code).toBe("INSTRUMENT_MISMATCH");
    expect((await instance.execute(readAction({ capability: "unknown" }))).error?.code).toBe("UNSUPPORTED_CAPABILITY");
    expect((await instance.execute(readAction({ effect: "physical" }))).error?.code).toBe("CAPABILITY_METADATA_MISMATCH");
    expect(transport.frames).toEqual([]);
  });

  it("reports an honest unavailable backend when connect or status fails", async () => {
    const unavailable = new FixtureSila2Transport(() => ({
      status: "error",
      error: { code: "NOT_READY", message: "feature unavailable" },
    }));
    const instance = driver(unavailable, { mode: "supervised" });
    expect(await instance.connect()).toMatchObject({ state: "unavailable", message: "feature unavailable" });
    expect(await instance.health()).toMatchObject({ state: "unavailable", message: "feature unavailable" });
    expect(instance.capabilities().health).toBe("unavailable");
    expect(await instance.execute(readAction())).toMatchObject({ status: "failed", error: { code: "BACKEND_UNAVAILABLE" } });
    await expect(instance.read()).rejects.toThrow("BACKEND_UNAVAILABLE");

    const throwing = new FixtureSila2Transport(() => { throw new Error("connection refused"); });
    const offline = driver(throwing, { mode: "supervised" });
    expect(await offline.connect()).toMatchObject({ state: "unavailable" });
    expect(await offline.status()).toMatchObject({ state: "unavailable", capability_health: "unavailable" });
  });

  it("surfaces command errors and sanitizes transport failures", async () => {
    const commandError = new FixtureSila2Transport((frame) => {
      if (frame.operation === "describe") return { status: "ok", payload: {} };
      return { status: "error", error: { code: "COMMAND_REJECTED", message: "busy" } };
    });
    const rejected = await driver(commandError, { mode: "supervised" }).execute(readAction());
    expect(rejected).toMatchObject({ status: "failed", error: { code: "COMMAND_REJECTED", message: "busy" } });

    const network = new FixtureSila2Transport((frame) => {
      if (frame.operation === "describe") return { status: "ok", payload: {} };
      throw new Error("socket closed");
    });
    const failed = await driver(network, { mode: "supervised" }).execute(readAction());
    expect(failed).toMatchObject({ status: "failed", error: { code: "TRANSPORT_ERROR" } });
  });

  it("validates descriptors and calibration at construction", () => {
    expect(() => new Sila2Driver({
      endpoint: "https://sila.example",
      transport: new FixtureSila2Transport(),
      descriptors: [{ name: "dispense", effect: "physical", risk: "low", reversible: false }],
    })).toThrow(/moderate/);
    expect(() => new Sila2Driver({
      endpoint: "https://sila.example",
      transport: new FixtureSila2Transport(),
      calibration: { ...CALIBRATION, instrument_id: "other" },
    })).toThrow(/does not match/);
    expect(() => new Sila2Driver({ endpoint: "http://remote.example", transport: new FixtureSila2Transport() })).toThrow(/HTTPS or loopback/);
  });
});

describe("HttpJsonSila2Transport", () => {
  it("maps frames onto the guarded JSON HTTP transport without credentials", async () => {
    const calls: Array<{ url: string; method: string; body?: Readonly<Record<string, unknown>> }> = [];
    const http: HttpJsonTransport = {
      async request(request) {
        calls.push(request);
        return { status: 200, headers: { "content-type": "application/json" }, body: { status: "ok", payload: { ready: true } } };
      },
    };
    const transport = new HttpJsonSila2Transport({ endpoint: "http://127.0.0.1:50051/", transport: http });
    const response = await transport.send({
      feature: "instrument",
      operation: "command",
      command: "measure",
      parameters: { sample_id: "sample-1" },
      metadata: { action_id: "measure-1" },
    });
    expect(response).toMatchObject({ status: "ok", payload: { ready: true } });
    expect(calls).toEqual([{
      url: "http://127.0.0.1:50051/sila2/frames",
      method: "POST",
      body: {
        feature: "instrument",
        operation: "command",
        command: "measure",
        parameters: { sample_id: "sample-1" },
        metadata: { action_id: "measure-1" },
      },
    }]);
  });

  it("rejects invalid frame payloads and HTTP errors", async () => {
    const badBody: HttpJsonTransport = {
      async request(): Promise<HttpJsonResponse> {
        return { status: 200, headers: {}, body: { status: "maybe" } };
      },
    };
    await expect(new HttpJsonSila2Transport({ endpoint: "https://sila.example", transport: badBody }).send({
      feature: "instrument",
      operation: "describe",
    })).rejects.toMatchObject({ code: "INVALID_JSON" });

    const httpError: HttpJsonTransport = {
      async request(): Promise<HttpJsonResponse> {
        return { status: 503, headers: {}, body: { status: "error" } };
      },
    };
    await expect(new HttpJsonSila2Transport({ endpoint: "https://sila.example", transport: httpError }).send({
      feature: "instrument",
      operation: "describe",
    })).rejects.toMatchObject({ code: "HTTP_ERROR", status: 503 });
    expect(() => new HttpJsonSila2Transport({ endpoint: "http://remote.example" })).toThrow(/HTTPS or loopback/);
  });
});
