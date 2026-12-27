# Dirgha Lab fleet operations

<!-- evidence: packages/lab-fleet/tests/fleet.test.ts -->

`packages/lab-fleet` (`@dirgha/lab-fleet`) provides deterministic, offline
operations for a fleet of Lab workcells: a validated member registry, health
aggregation, calibration expiry sweeps, Ed25519-sealed release manifests,
semver-gated rollback planning, and a durable update state with local
apply/rollback/restore bookkeeping.

Everything here is local. The package performs no network access, no OTA
update to real hardware, no artifact download and no hardware I/O. It consumes
the frozen `DriverHealth` and `CalibrationRecord` contracts from
`packages/lab-contracts` and canonical JSON from `packages/lab-evidence`. All
timestamps are injected by the caller, so the same inputs always produce
byte-identical reports.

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

`sealFleetRelease(manifest, { privateKey, keyId? })` validates the manifest and returns:

```ts
{ manifest, scheme: "ed25519-v1", key_id?, signature } // signature is canonical base64 for 64 bytes
```

The signature is Ed25519 over domain-separated canonical JSON
(`dirgha.lab.fleet-release-signature/2`, scheme, optional key id and the
manifest), using `node:crypto`. Object-key order and whitespace cannot change
the signature. Legacy `hmac-sha256-dev` sealing is accepted only with explicit
`allowLegacyHmac: true` and a `hmacKey` (development-only migration path).

`verifyFleetRelease(sealed, { publicKey | trustStore, keyId?, now? })` returns
`{ ok, errors }` and never throws. It checks the envelope scheme and signature
shape, the complete manifest structure and the Ed25519 signature against the
public key or offline trust store (supporting active/retired/revoked keys and
validity windows). Mutating any manifest field, the key id, the scheme or the
signature fails verification. A missing key/trust store fails closed. Legacy
HMAC verification requires `allowLegacyHmac: true`.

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

## Fleet update state

The update state is the durable record of what each member is believed to run:

```ts
interface FleetUpdateState {
  schema: "dirgha.lab.fleet-update-state/1";
  state_id: string;
  updated_at: string;
  members: readonly {
    member_id: string;      // unique across the state
    workcell_id: string;    // unique across the state
    version: string;        // strict semver
    release_id: string;
    applied_at: string;     // ISO timestamp
  }[];
}
```

| Function | Behavior |
|---|---|
| `validateFleetUpdateState(raw)` | Returns every structural error: schema, IDs, timestamps, semver, unique member IDs, unique workcell IDs |
| `createFleetUpdateState(members?, options?)` | Validates first; members are stored sorted by member ID. Defaults: hashed `state_id`, epoch `updated_at` |
| `saveFleetUpdateState(path, state)` | Validates, writes a temp file beside the target, fsyncs it and renames it over the target |
| `loadFleetUpdateState(path)` | Reads, parses and validates; corrupt JSON or an invalid state is refused |
| `restoreFleetUpdateState(backupPath, targetPath)` | Validates the backup completely, then atomically replaces the target |

Saves are atomic (temp file plus rename), so a crash or a failed write leaves
the previous file bytes intact and a half-written state file is never visible.
A corrupt backup is refused before the target is opened, so disaster recovery
can never destroy the only good copy.

## Local apply and rollback

`applyFleetRelease(sealed, { publicKey | trustStore, state, appliedAt })`:

1. validates the state and the injected `appliedAt` timestamp;
2. verifies the Ed25519 signature first and validates the manifest - a bad seal
   throws `FleetError` with code `INVALID_RELEASE`;
3. refuses a member whose state entry has a different `workcell_id`, or whose
   `to_version` is semver-lower than the version already recorded (downgrades
   are refused with `compareSemver`);
4. adds members the state does not track yet, refusing a workcell that is
   already assigned to another member.

`rollbackFleetRelease(plan, { state, appliedAt })` validates the plan shape
(`validateFleetRollbackPlan`), requires each member's recorded version to equal
the plan's expected `from_version`, and applies `to_version`. A member missing
from the state, a workcell mismatch, a version mismatch, or a target that is
not semver-lower than the expected version is refused.

Both return `{ state, report }` with the same report schema:

```json
{
  "schema": "dirgha.lab.fleet-update-report/1",
  "ok": true,
  "release_id": "release-2",
  "action": "apply",
  "applied": [{ "member_id": "member-a", "from_version": "1.1.0", "to_version": "1.2.0" }],
  "refused": []
}
```

Rollback reports use `action: "rollback"` and set `release_id` to the plan's
`target_release_id`.

**Fail closed:** if any member is refused, the whole operation is refused -
`report.ok` is `false`, `report.applied` is empty, `report.refused` lists each
member with a reason, and the returned state equals the input state. There is
no partial write. Only a successful operation returns an updated state, which
the caller persists with `saveFleetUpdateState`.

## Update channel and fleet update agent

A file-backed transport and a polling agent sit on top of the local
apply/rollback primitives. There is still no network and no OTA.

`UpdateChannel` is the transport interface:

```ts
interface ReleaseEntry { release_id: string; version: string; published_at: string }

interface UpdateChannel {
  channel_id: string;
  list(): Promise<ReleaseEntry[]>;
  fetch(release_id: string): Promise<SealedFleetRelease>;
}
```

`FileUpdateChannel` is the only implementation. It reads a local directory of
sealed release JSON files plus an `index.json`:

```json
{
  "schema": "dirgha.lab.fleet-update-channel/1",
  "channel_id": "channel-1",
  "releases": [
    { "release_id": "release-1.2.0", "version": "1.2.0", "file": "release-1.2.0.json" }
  ]
}
```

The index is read and validated when the channel is constructed: schema,
channel ID, strict semver versions, unique release IDs, and release file paths
that are relative and stay inside the directory. `list()` returns entries
sorted by semver descending (release ID breaks ties), with `published_at`
taken from each sealed manifest's `created_at`. `fetch()` refuses unknown IDs,
unreadable files, malformed envelopes, and a sealed manifest whose release ID
or version disagrees with the index. It validates the Ed25519 signature shape
but does not verify the signature cryptographically - that is the agent's job.

`FleetUpdateAgent` ties a channel to the durable update state:

```ts
const agent = new FleetUpdateAgent({
  channel: new FileUpdateChannel({ directory: "/srv/fleet-channel" }),
  publicKey, // or trustStore + optional keyId
  statePath: "/srv/fleet-state/fleet-state.json",
  healthCheck: async (state) => probeFleet(state), // optional
  now: () => new Date(),                           // optional
});
const report = await agent.poll();
```

`poll()` returns:

```ts
{
  schema: "dirgha.lab.fleet-update-agent/1",
  ok: boolean,
  action: "noop" | "applied" | "rolled_back" | "refused",
  release_id?: string,
  from_versions?: Record<string, string>,
  to_versions?: Record<string, string>,
  reason?: string
}
```

One poll:

1. lists the channel and selects the highest semver release;
2. is a `noop` when every member of that release already records its target
   version (idempotent re-poll);
3. fetches the release and verifies the Ed25519 signature and manifest; a tampered
   envelope, a mismatched index entry or a release that would downgrade a
   member is `refused` before the state is touched;
4. backs the previous state up to `<statePath>.backup`, applies the release,
   and runs `healthCheck` on the new state;
5. restores the backup and reports `rolled_back` when the health check returns
   false or throws. The backup is removed after a successful apply and after a
   rollback.

`ok` is true only for `noop` and `applied`. A refusal never writes state, and
a rollback leaves the state file exactly as it was before the poll. If no
state file exists yet, the agent starts from an empty state, and a rollback
removes the file it created.

## Rollback drill

`runFleetRollbackDrill({ registry, healthByInstrument, currentRelease,
previousRelease, state, now, appliedAt })` composes the health aggregator,
rollback planner and fail-closed rollback applier into a deterministic offline
drill. Members whose aggregated status is not `healthy` are listed in
`drained_members` (sorted by member ID), the plan is applied to the fixture
update state, and `checks` reports whether the rollback applied, unhealthy
members were drained and all members were restored to the previous release.
Repeated calls produce byte-identical JSON; a refused rollback returns
`ok: false` and leaves the input state unchanged. See `docs/lab/OPS-DEPTH.md`.

## Key custody warning

Ed25519 is the default. Keep private keys out of repositories, release
manifests, logs, member records and chat; inject them at runtime from an
operator-controlled secret store or local key file. Distribute only the SPKI
public key and rotate keys through the offline trust store
(`dirgha.lab.trust-store/1`): mark old keys `retired` while existing releases
remain verifiable, and `revoked` on compromise. The legacy `hmac-sha256-dev`
scheme is a **development-grade integrity check**, not a publisher identity:
anyone holding the shared key can produce a valid seal, and it requires
explicit `allowLegacyHmac: true`. Rotate and re-seal if exposed.

## No OTA to real hardware, no network

Fleet operations stop at local artifacts, local state and plans:

- the registry, reports, manifests, sealed envelopes, update states,
  rollback plans and update-channel indexes are plain JSON values produced
  locally;
- `applyFleetRelease` and `rollbackFleetRelease` update only the local state
  record: they download nothing, contact no member and flash no hardware;
- the update channel is **file-backed transport only**: it reads sealed
  release files from a local directory. It performs no network access and has
  no registry, mirror or remote endpoint. The fleet update agent applies a
  verified release to the local state and health-checks the result; it
  contacts no member;
- no function in this package pushes, publishes or deploys a release;
- real OTA to physical hardware - artifact transfer, installation, reboot and
  post-update verification - is **out of scope and human-gated**, and must go
  through an approved deployment channel with the sealed release, the verified
  key, a confirmed rollback plan and a tested restore path;
- members are never contacted, so a sealed release or an applied state is
  evidence of intent, not proof of deployment.

An operator (or a separate, governed deployment system) must review the sealed
manifest, verify it with the key, apply it to the local state, confirm the
rollback plan and only then deploy through an approved channel.

## Testing

The offline suite covers registry validation and duplicates, health
aggregation with missing/degraded/unavailable drivers, calibration buckets,
seal/verify round trips, tamper rejection, rollback plans and refusals, semver
precedence and malformed input, plus update-state validation, atomic save/load,
apply success and downgrade/workcell refusals, tampered signatures, rollback
success and version mismatch, corrupt-backup restore refusal and crash safety.
The update channel includes tests for semver-descending listing, published
timestamps, fetch and unknown IDs, malformed index/files, duplicate release
IDs, path escapes, invalid versions, empty channels) and fleet-update-agent
tests (highest-release apply, initial state creation, idempotent re-poll,
downgrade and tamper refusals with unchanged state, wrong key, rollback on a
failed or thrown health check, rollback with no previous state, backup
cleanup, empty channel, channel failure, corrupt state and option validation):

```bash
npx vitest run --config vitest.offline.config.ts packages/lab-fleet/tests
npx tsc -p packages/lab-fleet/tsconfig.json --noEmit
```
