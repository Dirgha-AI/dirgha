import { describe, expect, it } from "vitest";
import {
  LAB_CAPABILITY_SCHEMA,
  type CalibrationRecord,
  type DriverHealth,
  type DriverIdentity,
  type LabCapability,
  type LabDriver,
} from "../../lab-contracts/src/index.js";
import {
  CalibrationStore,
  InventoryStore,
  LabOpsError,
  ResourceScheduler,
  WorkcellRegistry,
  type LabOpsErrorCode,
} from "../src/index.js";

const NOW = "2026-12-15T10:00:00.000Z";
const LATER = "2026-12-15T11:00:00.000Z";
const END = "2026-12-15T12:00:00.000Z";

function calibration(overrides: Partial<CalibrationRecord> = {}): CalibrationRecord {
  return {
    instrument_id: "instrument-a",
    status: "valid",
    calibrated_at: "2026-12-01T00:00:00.000Z",
    valid_until: END,
    ...overrides,
  };
}

function expectCode(action: () => unknown, code: LabOpsErrorCode): void {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(LabOpsError);
    expect((error as LabOpsError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

async function expectRejectedCode(action: () => Promise<unknown>, code: LabOpsErrorCode): Promise<void> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(LabOpsError);
    expect((error as LabOpsError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ${code}`);
}

class TestDriver implements LabDriver {
  readonly name = "offline-test-driver";
  readonly mode = "simulation" as const;
  identity: DriverIdentity = { instrument_id: "instrument-a", kind: "spectrometer" };
  healthData: DriverHealth = { state: "healthy", checked_at: NOW, message: "ready" };
  calibrationData: CalibrationRecord = calibration();
  identifyCalls = 0;

  async identify(): Promise<DriverIdentity> {
    this.identifyCalls += 1;
    return this.identity;
  }

  async health(): Promise<DriverHealth> {
    return this.healthData;
  }

  capabilities(): LabCapability {
    return {
      schema: LAB_CAPABILITY_SCHEMA,
      instrument_id: this.identity.instrument_id,
      kind: this.identity.kind,
      actions: [{ name: "measure", effect: "read", risk: "low", reversible: true }],
      limits: {},
      health: "healthy",
      provenance: "simulated",
    };
  }

  async calibration(): Promise<CalibrationRecord> {
    return this.calibrationData;
  }

  read: LabDriver["read"] = async () => ({ observations: [], artifacts: [] });
  execute: LabDriver["execute"] = async () => ({ status: "succeeded", observations: [], artifacts: [] });
  stop: LabDriver["stop"] = async () => undefined;
}

describe("CalibrationStore", () => {
  it("registers, retrieves and updates records", () => {
    const store = new CalibrationStore();
    expect(store.register(calibration())).toEqual(calibration());
    expect(store.get("instrument-a")).toEqual(calibration());
    const updated = store.update(calibration({ valid_until: LATER, notes: "renewed" }));
    expect(updated.notes).toBe("renewed");
    expect(store.requireValid("instrument-a", NOW).valid_until).toBe(LATER);
  });

  it("fails closed when calibration is missing", () => {
    expectCode(() => new CalibrationStore().requireValid("missing", NOW), "CALIBRATION_NOT_FOUND");
  });

  it("denies calibration exactly at its expiry boundary", () => {
    const store = new CalibrationStore();
    store.register(calibration({ valid_until: NOW }));
    expectCode(() => store.requireValid("instrument-a", NOW), "CALIBRATION_EXPIRED");
    expect(store.requireValid("instrument-a", "2026-12-15T09:59:59.999Z").status).toBe("valid");
  });

  it("denies expired, missing, invalid and evidence-free valid statuses", () => {
    for (const record of [
      calibration({ status: "expired" }),
      calibration({ status: "missing" }),
      calibration({ status: "invalid" }),
      calibration({ valid_until: undefined }),
    ]) {
      const store = new CalibrationStore();
      store.register(record);
      expectCode(() => store.requireValid("instrument-a", NOW), "CALIBRATION_INVALID");
    }
  });

  it("rejects malformed records and impossible calibration dates", () => {
    const store = new CalibrationStore();
    expectCode(() => store.register(calibration({ instrument_id: "" })), "CALIBRATION_INVALID");
    expectCode(() => store.register(calibration({ calibrated_at: LATER, valid_until: NOW })), "CALIBRATION_INVALID");
    expect(store.get("instrument-a")).toBeUndefined();
  });

  it("lists expired records deterministically", () => {
    const store = new CalibrationStore();
    store.register(calibration({ instrument_id: "z", valid_until: NOW }));
    store.register(calibration({ instrument_id: "a", status: "expired" }));
    store.register(calibration({ instrument_id: "current" }));
    expect(store.listExpired(NOW).map((record) => record.instrument_id)).toEqual(["a", "z"]);
  });

  it("returns defensive snapshots", () => {
    const store = new CalibrationStore();
    const input = calibration();
    store.register(input);
    (input as { notes?: string }).notes = "mutated outside";
    const output = store.get("instrument-a") as { notes?: string };
    output.notes = "mutated snapshot";
    expect(store.get("instrument-a")?.notes).toBeUndefined();
  });
});

describe("ResourceScheduler", () => {
  function scheduler(): ResourceScheduler {
    return new ResourceScheduler();
  }

  function reserve(store: ResourceScheduler, campaign_id = "campaign-a", starts_at = NOW, ends_at = LATER) {
    return store.reserve({ campaign_id, instrument_id: "instrument-a", starts_at, ends_at });
  }

  it("reserves a held resource with deterministic ids", () => {
    const store = scheduler();
    expect(reserve(store)).toMatchObject({ reservation_id: "reservation-000001", state: "held" });
    expect(reserve(store, "campaign-b", LATER, END).reservation_id).toBe("reservation-000002");
  });

  it("rejects overlapping active and held reservations", () => {
    const store = scheduler();
    reserve(store);
    expectCode(() => reserve(store, "campaign-b", "2026-12-15T10:30:00.000Z", LATER), "RESERVATION_CONFLICT");
    store.activate("reservation-000001", NOW);
    expectCode(() => reserve(store, "campaign-b", "2026-12-15T09:30:00.000Z", "2026-12-15T10:30:00.000Z"), "RESERVATION_CONFLICT");
  });

  it("allows adjacent half-open intervals and different instruments", () => {
    const store = scheduler();
    reserve(store);
    expect(reserve(store, "campaign-b", LATER, END).state).toBe("held");
    expect(store.reserve({ campaign_id: "campaign-c", instrument_id: "instrument-b", starts_at: NOW, ends_at: LATER }).state).toBe("held");
  });

  it("releases a held reservation and frees its interval", () => {
    const store = scheduler();
    reserve(store);
    expect(store.release("reservation-000001").state).toBe("released");
    expect(reserve(store, "campaign-b").state).toBe("held");
  });

  it("expires held reservations at the end boundary", () => {
    const store = scheduler();
    reserve(store);
    expect(store.expire("2026-12-15T10:59:59.999Z")).toBe(0);
    expect(store.expire(LATER)).toBe(1);
    expect(store.listForInstrument("instrument-a")[0]?.state).toBe("expired");
    expect(reserve(store, "campaign-b", LATER, END).state).toBe("held");
  });

  it("expires active reservations and makes expiry idempotent", () => {
    const store = scheduler();
    reserve(store);
    expect(store.activate("reservation-000001", NOW).state).toBe("active");
    expect(store.expire(LATER)).toBe(1);
    expect(store.expire(LATER)).toBe(0);
    expectCode(() => store.release("reservation-000001"), "RESERVATION_NOT_ACTIVE");
  });

  it("rejects invalid intervals and unknown reservations", () => {
    const store = scheduler();
    expectCode(() => reserve(store, "campaign-a", LATER, NOW), "RESERVATION_INVALID");
    expectCode(() => reserve(store, "campaign-a", NOW, NOW), "RESERVATION_INVALID");
    expectCode(() => store.release("missing"), "RESERVATION_NOT_FOUND");
  });

  it("lists reservations in chronological deterministic order", () => {
    const store = scheduler();
    reserve(store, "campaign-late", LATER, END);
    reserve(store, "campaign-early", NOW, LATER);
    expect(store.listForInstrument("instrument-a").map((entry) => entry.campaign_id)).toEqual(["campaign-early", "campaign-late"]);
    expect(store.listForInstrument("instrument-b")).toEqual([]);
  });
});

describe("InventoryStore", () => {
  it("registers samples, reagents and consumables with quantity and unit", () => {
    const store = new InventoryStore();
    store.registerSample({ sample_id: "sample-a", kind: "plasma", quantity: 2, unit: "mL" });
    store.registerStock({ item_id: "reagent-a", name: "Buffer", kind: "reagent", quantity: 10, unit: "mL" });
    store.registerStock({ item_id: "tip-a", name: "Tips", kind: "consumable", quantity: 20, unit: "each" });
    expect(store.list().map((entry) => entry.item_id)).toEqual(["reagent-a", "sample-a", "tip-a"]);
    expect(store.list("sample")).toHaveLength(1);
  });

  it("reserves available quantity and reduces availability", () => {
    const store = new InventoryStore();
    store.registerStock({ item_id: "reagent-a", name: "Buffer", kind: "reagent", quantity: 10, unit: "mL" });
    const reservation = store.reserve("reagent-a", 3, "campaign-a");
    expect(reservation).toMatchObject({ item_id: "reagent-a", quantity: 3, unit: "mL", state: "held" });
    expect(store.available("reagent-a")).toBe(7);
  });

  it("releases a reservation and restores availability exactly once", () => {
    const store = new InventoryStore();
    store.registerStock({ item_id: "reagent-a", name: "Buffer", kind: "reagent", quantity: 10, unit: "mL" });
    const reservation = store.reserve("reagent-a", 3, "campaign-a");
    expect(store.release(reservation.reservation_id).state).toBe("released");
    expect(store.available("reagent-a")).toBe(10);
    expectCode(() => store.release(reservation.reservation_id), "INVENTORY_RESERVATION_RELEASED");
  });

  it("refuses reservations above available stock", () => {
    const store = new InventoryStore();
    store.registerSample({ sample_id: "sample-a", kind: "plasma", quantity: 2, unit: "mL" });
    expectCode(() => store.reserve("sample-a", 3, "campaign-a"), "INSUFFICIENT_STOCK");
    store.reserve("sample-a", 2, "campaign-a");
    expectCode(() => store.reserve("sample-a", 1, "campaign-b"), "INSUFFICIENT_STOCK");
  });

  it("rejects duplicate sample identities", () => {
    const store = new InventoryStore();
    store.registerSample({ sample_id: "sample-a", kind: "plasma", quantity: 1, unit: "mL" });
    expectCode(() => store.registerSample({ sample_id: "sample-a", kind: "serum", quantity: 1, unit: "mL" }), "DUPLICATE_SAMPLE");
  });

  it("rejects duplicate item ids and invalid quantities", () => {
    const store = new InventoryStore();
    store.registerStock({ item_id: "item-a", name: "Item", kind: "reagent", quantity: 1, unit: "mL" });
    expectCode(() => store.registerStock({ item_id: "item-a", name: "Item", kind: "consumable", quantity: 1, unit: "each" }), "ITEM_ALREADY_EXISTS");
    expectCode(() => store.reserve("item-a", 0, "campaign-a"), "INVALID_INPUT");
    expectCode(() => store.reserve("item-a", Number.NaN, "campaign-a"), "INVALID_INPUT");
  });

  it("refuses unknown items and reservations", () => {
    const store = new InventoryStore();
    expectCode(() => store.reserve("missing", 1, "campaign-a"), "ITEM_NOT_FOUND");
    expectCode(() => store.release("missing"), "INVENTORY_RESERVATION_NOT_FOUND");
  });

  it("returns defensive snapshots", () => {
    const store = new InventoryStore();
    store.registerStock({ item_id: "item-a", name: "Item", kind: "reagent", quantity: 1, unit: "mL" });
    const item = store.get("item-a") as { quantity: number };
    item.quantity = 999;
    expect(store.available("item-a")).toBe(1);
  });
});

describe("WorkcellRegistry", () => {
  it("registers, lists and identifies drivers in deterministic order", async () => {
    const registry = new WorkcellRegistry();
    const second = new TestDriver();
    second.identity = { instrument_id: "instrument-b", kind: "balance" };
    await registry.register(second);
    await registry.register(new TestDriver());
    expect(registry.list().map((entry) => entry.instrument_id)).toEqual(["instrument-a", "instrument-b"]);
    expect(await registry.identify("instrument-a")).toEqual({ instrument_id: "instrument-a", kind: "spectrometer" });
  });

  it("denies unknown instruments for every snapshot and readiness operation", async () => {
    const registry = new WorkcellRegistry();
    await expectRejectedCode(() => registry.identify("missing"), "UNKNOWN_INSTRUMENT");
    await expectRejectedCode(() => registry.healthSnapshot("missing"), "UNKNOWN_INSTRUMENT");
    await expectRejectedCode(() => registry.calibrationSnapshot("missing"), "UNKNOWN_INSTRUMENT");
    await expectRejectedCode(() => registry.requireReady("missing", NOW), "UNKNOWN_INSTRUMENT");
  });

  it("allows healthy calibrated instruments before expiry", async () => {
    const registry = new WorkcellRegistry();
    await registry.register(new TestDriver());
    const ready = await registry.requireReady("instrument-a", NOW);
    expect(ready.identity.instrument_id).toBe("instrument-a");
    expect(ready.health.state).toBe("healthy");
    expect(ready.calibration.status).toBe("valid");
  });

  it("denies unhealthy instruments", async () => {
    const registry = new WorkcellRegistry();
    const driver = new TestDriver();
    driver.healthData = { state: "degraded", checked_at: NOW, message: "drift" };
    await registry.register(driver);
    await expectRejectedCode(() => registry.requireReady("instrument-a", NOW), "INSTRUMENT_UNHEALTHY");
  });

  it("denies expired and missing calibration", async () => {
    const expired = new WorkcellRegistry();
    const expiredDriver = new TestDriver();
    expiredDriver.calibrationData = calibration({ valid_until: NOW });
    await expired.register(expiredDriver);
    await expectRejectedCode(() => expired.requireReady("instrument-a", NOW), "INSTRUMENT_UNCALIBRATED");

    const missing = new WorkcellRegistry();
    const missingDriver = new TestDriver();
    missingDriver.calibrationData = calibration({ status: "missing", valid_until: undefined });
    await missing.register(missingDriver);
    await expectRejectedCode(() => missing.requireReady("instrument-a", NOW), "INSTRUMENT_UNCALIBRATED");
  });

  it("denies calibration belonging to another instrument", async () => {
    const registry = new WorkcellRegistry();
    const driver = new TestDriver();
    driver.calibrationData = calibration({ instrument_id: "instrument-b" });
    await registry.register(driver);
    await expectRejectedCode(() => registry.requireReady("instrument-a", NOW), "INSTRUMENT_UNCALIBRATED");
  });

  it("fails closed when a driver throws or returns malformed health", async () => {
    const registry = new WorkcellRegistry();
    const driver = new TestDriver();
    driver.health = async () => { throw new Error("offline failure"); };
    await registry.register(driver);
    await expectRejectedCode(() => registry.requireReady("instrument-a", NOW), "DRIVER_UNAVAILABLE");
  });

  it("rejects duplicate driver identities", async () => {
    const registry = new WorkcellRegistry();
    await registry.register(new TestDriver());
    await expectRejectedCode(() => registry.register(new TestDriver()), "DRIVER_ALREADY_REGISTERED");
  });
});
