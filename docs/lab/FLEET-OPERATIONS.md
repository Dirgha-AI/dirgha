# Dirgha Lab fleet operations

`packages/lab-fleet` (`@dirgha/lab-fleet`) provides deterministic, offline
operations for a fleet of Lab workcells: a validated member registry, health
aggregation, calibration expiry sweeps, HMAC-sealed release manifests and
semver-gated rollback planning.

Everything here is local. The package performs no network access, no OTA
update, no artifact download and no hardware I/O. It consumes the frozen
`DriverHealth` and `CalibrationRecord` contracts from `packages/lab-contracts`
and canonical JSON from `packages/lab-evidence`. All timestamps are injected by
the caller, so the same inputs always produce byte-identical reports.

## Fleet registry

A fleet registry is the inventory of workcell members:

```ts
interface FleetMember {
  member_id: string;          // unique across the fleet
  workcell_id: string;        // unique across the fleet
  site: string;
  software_version: string;
  drivers: readonly { instrument_id: string; kind: string }[]; // non-empty, unique per member
  registered_at: string;      // ISO timestamp
}

interface FleetRegistry {
  schema: "dirgha.lab.fleet-registry/1";
  registry_id: string;
  updated_at: string;
  members: readonly FleetMember[];
}
```

API:

| Function | Behavior |
|---|---|
| `validateFleetRegistry(raw)` | Returns every structural error: schema, IDs, timestamps, each member, unique member IDs, unique workcell IDs |
| `createFleetRegistry(members?, options?)` | Validates first; members are stored sorted by member ID. Defaults: hashed `registry_id`, epoch `updated_at` |
| `addFleetMember(registry, member, now)` | Returns a new registry with `updated_at` stamped from `now`; refuses duplicate member or workcell IDs |
| `removeFleetMember(registry, member_id, now)` | Returns a new registry; refuses an unknown member |

Registries are immutable values. Mutations never change the input, and invalid
registries are refused before any change is computed.

## Fleet health

`aggregateFleetHealth(registry, healthByInstrument, now)` maps each member's
drivers onto the supplied `DriverHealth` records and emits:

```json
{
  "schema": "dirgha.lab.fleet-health/1",
  "passed": false,
  "summary": { "members": 1, "healthy": 0, "degraded": 1, "unavailable": 0, "unknown": 0 },
  "members": [
    {
      "member_id": "member-a",
      "status": "degraded",
      "instruments": [{ "instrument_id": "spectrometer-1", "state": "degraded", "checked_at": "2026-12-16T00:00:00.000Z" }]
    }
  ]
}
```

Rules:

- Member precedence is `unavailable > degraded > unknown > healthy`.
- A member is `healthy` only when every instrument is healthy.
- Missing health is `unknown` with `checked_at: null` and is never counted healthy.
- Malformed health and checks dated after `now` are `unknown`.
- Health for instruments outside the registry is ignored.
- Members and instruments are sorted, and `passed` is true only when every
  member is healthy (an empty fleet passes vacuously).

## Calibration expiry sweep

`calibrationExpirySweep(registry, calibrationByInstrument, now, horizonDays)`
covers every registered instrument exactly once:

```json
{
  "schema": "dirgha.lab.fleet-calibration/1",
  "expired": 1, "expiring": 1, "valid": 1, "missing": 1,
  "entries": [
    { "member_id": "member-a", "instrument_id": "spectrometer-1", "status": "expiring", "valid_until": "2027-01-01T00:00:00.000Z", "days_remaining": 16 }
  ]
}
```

| Bucket | Meaning |
|---|---|
| `missing` | No record, a record for another instrument, or status `missing` |
| `expired` | Status `expired`/`invalid`, malformed record, no provable `valid_until`, or `valid_until <= now` |
| `expiring` | Status `valid` and `now < valid_until <= now + horizonDays` |
| `valid` | Status `valid` and `valid_until > now + horizonDays` |

`horizonDays` must be a non-negative finite number. Entries are sorted by
member ID then instrument ID, and the four top-level counts are exactly the
number of entries in each bucket.

## Release manifests and sealing

A release manifest describes a local upgrade set:

```ts
interface FleetReleaseManifest {
  schema: "dirgha.lab.fleet-release/1";
  release_id: string;
  version: string;                       // strict semver
  created_at: string;
  members: readonly {
    member_id: string;
    workcell_id: string;
    from_version: string;                // strict semver
    to_version: string;                  // strict semver
  }[];                                   // non-empty, unique member/workcell IDs
  artifact_sha256: string;                // lowercase sha256 hex
  notes?: string;
}
```

`sealFleetRelease(manifest, { hmacKey })` validates the manifest and returns:

```ts
{ manifest, scheme: "hmac-sha256-dev", signature } // signature is lowercase sha256 hex
```

The signature is HMAC-SHA256 over domain-separated canonical JSON
(`dirgha.lab.fleet-release-signature/1` plus the manifest), using `node:crypto`.
Object-key order and whitespace cannot change the signature.

`verifyFleetRelease(sealed, { hmacKey })` returns `{ ok, errors }` and never
throws. It checks the envelope scheme and signature shape, the complete
manifest structure and the HMAC in constant time. Mutating any manifest field,
the scheme or the signature fails verification. A missing or empty key fails
closed.

## Rollback policy

`planRollback(currentRelease, previousRelease)` produces:

```ts
{
  schema: "dirgha.lab.fleet-rollback/1",
  release_id: currentRelease.release_id,
  target_release_id: previousRelease.release_id,
  from_version: currentRelease.version,
  to_version: previousRelease.version,
  members: [{ member_id, workcell_id, from_version, to_version }] // sorted by member ID
}
```

Each member rolls from the current release's `to_version` back to the previous
release's `to_version`. A plan is refused when:

1. the previous release version is not strictly semver-lower than the current
   release version (equal or higher is refused);
2. the member sets differ between the two releases;
3. a member's `workcell_id` differs between the two releases;
4. either manifest is structurally invalid.

Refusals raise `FleetError` with code `ROLLBACK_REFUSED` (or `INVALID_RELEASE`
for a malformed manifest). Planning is pure: it never contacts a member and
never applies anything.

## Key custody warning

The `hmac-sha256-dev` scheme is a **development-grade integrity check**, not a
publisher identity. Anyone holding the shared key can produce a valid seal.

- Keep the HMAC key out of repositories, release manifests, logs, member
  records and chat.
- Inject the key at runtime from an operator-controlled secret store.
- HMAC verifies integrity and key possession only. For public provenance,
  use an asymmetric scheme (Ed25519) as `packages/lab-evidence` does.
- Rotate the key if a seal or key is ever exposed, and re-seal releases.

## No OTA, no network

Fleet operations stop at local artifacts and plans:

- the registry, reports, manifests, sealed envelopes and rollback plans are
  plain JSON values produced locally;
- no function in this package downloads, uploads, pushes or applies a release;
- artifact distribution, member updates, OTA and any public publication are
  **human-gated** and deliberately outside this package;
- members are never contacted, so a sealed release is evidence of intent, not
  proof of deployment.

An operator (or a separate, governed deployment system) must review the sealed
manifest, verify it with the key, confirm the rollback plan and apply the
change through an approved channel.

## Testing

The offline suite covers registry validation and duplicates, health
aggregation with missing/degraded/unavailable drivers, calibration buckets,
seal/verify round trips, tamper rejection, rollback plans and refusals, semver
precedence and malformed input:

```bash
npx vitest run --config vitest.offline.config.ts packages/lab-fleet/tests
npx tsc -p packages/lab-fleet/tsconfig.json --noEmit
```
