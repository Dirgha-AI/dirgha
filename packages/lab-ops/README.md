# @dirgha/lab-ops

Offline, in-memory operations for Dirgha Lab: calibration records, instrument
reservations, inventory holds, and workcell readiness. The package uses the
frozen types and validators in `../lab-contracts` through relative imports. It
has no runtime dependencies and performs no network or hardware I/O itself.

All operations fail closed. Invalid input, missing records, insufficient stock,
overlapping reservations, unhealthy drivers, and unusable calibration raise
`LabOpsError` with a stable `code`. Stores return defensive snapshots; callers
cannot mutate internal state through a returned record.

## CalibrationStore

```ts
const calibrations = new CalibrationStore();
calibrations.register({
  instrument_id: "spectrometer-1",
  status: "valid",
  calibrated_at: "2026-12-01T00:00:00.000Z",
  valid_until: "2027-01-01T00:00:00.000Z",
});
calibrations.requireValid("spectrometer-1", "2026-12-15T00:00:00.000Z");
calibrations.update(renewedRecord);
calibrations.listExpired("2027-01-01T00:00:00.000Z");
```

`register` refuses duplicates and `update` requires an existing record. A valid
record must have `valid_until`, and expiry is exclusive: a calibration is denied
at the exact `valid_until` instant. `get` returns `undefined` for missing
records; `requireValid` throws. `listExpired` returns records explicitly marked
expired and valid records whose expiry has passed, sorted by instrument ID.
`listInvalid` returns records explicitly marked invalid.

## ResourceScheduler

```ts
const scheduler = new ResourceScheduler();
const reservation = scheduler.reserve({
  campaign_id: "campaign-1",
  instrument_id: "spectrometer-1",
  starts_at: "2026-12-15T10:00:00.000Z",
  ends_at: "2026-12-15T11:00:00.000Z",
});
scheduler.activate(reservation.reservation_id, "2026-12-15T10:00:00.000Z");
scheduler.release(reservation.reservation_id);
```

Reservations begin `held`. Intervals are half-open, so adjacent reservations
are allowed. Held and active reservations may not overlap on the same
instrument. `expire(now)` changes held/active reservations ending at or before
`now` to `expired` and returns the number changed. Expiration is explicit; a
past-dated reservation remains blocking until released or expired.
`listForInstrument` sorts by start time, end time, then reservation ID.
Reservation IDs are deterministic within each store instance.

## InventoryStore

```ts
const inventory = new InventoryStore();
inventory.registerSample({ sample_id: "sample-1", kind: "plasma", quantity: 5, unit: "mL" });
inventory.registerStock({ item_id: "buffer-1", name: "Buffer", kind: "reagent", quantity: 100, unit: "mL" });
const hold = inventory.reserve("buffer-1", 10, "campaign-1");
inventory.release(hold.reservation_id);
```

Samples, reagents, and consumables all carry quantity and unit. Sample IDs are
globally unique inventory identities. A hold reduces available quantity;
release restores it once. Reservation greater than available stock is refused.
Quantities must be finite and non-negative at registration, and reservation
quantities must be positive.

## WorkcellRegistry

```ts
const registry = new WorkcellRegistry();
await registry.register(driver); // LabDriver from @dirgha/lab-contracts
registry.list();
await registry.identify("spectrometer-1");
await registry.healthSnapshot("spectrometer-1");
await registry.calibrationSnapshot("spectrometer-1");
await registry.requireReady("spectrometer-1", now);
```

Registration awaits `identify()` and refuses duplicate instrument IDs. `list()`
returns the validated registration identities without calling the driver.
`requireReady` rejects unknown instruments, driver failures, malformed
snapshots, identity mismatches, health other than `healthy`, and calibration
that is missing, invalid, mismatched, or expired at `now`.

## Verification

From the repository root:

```sh
npx tsc -p packages/lab-ops/tsconfig.json --noEmit
npx vitest run --config vitest.offline.config.ts packages/lab-ops/tests
```
