# @dirgha/lab-fleet

Deterministic, offline fleet operations for Dirgha Lab: an immutable registry
of workcell members, member-level health aggregation, calibration expiry
sweeps, Ed25519-sealed release manifests, semver-gated rollback planning, and a
file-backed update channel with a health-checked update agent.

The package imports the frozen types and validators in `../lab-contracts` and
the canonical JSON helper in `../lab-evidence`. It has no runtime dependencies
and performs no network, OTA or hardware I/O. Every operation takes an injected
`now` or explicit timestamp, so reports are reproducible.

## Registry

```ts
const fleet = createFleetRegistry([
  {
    member_id: "member-a",
    workcell_id: "workcell-a",
    site: "site-a",
    software_version: "1.2.0",
    drivers: [{ instrument_id: "spectrometer-1", kind: "spectrometer" }],
    registered_at: "2026-12-16T00:00:00.000Z",
  },
], { registry_id: "fleet-1", updated_at: "2026-12-16T00:00:00.000Z" });

const grown = addFleetMember(fleet, member, "2026-12-17T00:00:00.000Z");
const shrunk = removeFleetMember(grown, "member-a", "2026-12-18T00:00:00.000Z");
```

`validateFleetRegistry` checks the schema, every member and both fleet-wide
uniqueness rules (member IDs and workcell IDs). Members are stored sorted by
member ID. Mutations return a new registry and never change the input.

## Health and calibration

`aggregateFleetHealth(registry, healthByInstrument, now)` reports each member
as `healthy`, `degraded`, `unavailable` or `unknown` with precedence
`unavailable > degraded > unknown > healthy`. Missing, malformed or
future-dated health is `unknown` and never counted healthy; the report passes
only when every member is healthy.

`calibrationExpirySweep(registry, calibrationByInstrument, now, horizonDays)`
buckets every instrument into `expired`, `expiring`, `valid` or `missing`.
Unattributable or absent records are missing; expired, invalid, malformed or
unprovable records are expired. Entries are sorted by member then instrument.

## Releases and rollback

```ts
const sealed = sealFleetRelease(manifest, { privateKey, keyId: "2026-q4" });
const { ok, errors } = verifyFleetRelease(sealed, { publicKey });
// or: verifyFleetRelease(sealed, { trustStore, keyId: "2026-q4" })
const plan = planRollback(currentRelease, previousRelease);
```

Sealing uses Ed25519 over domain-separated canonical JSON and is the default
and required scheme. Verification accepts a public key or an offline trust
store (`dirgha.lab.trust-store/1`) with key rotation/revocation, is fail-closed
and never throws. Legacy `hmac-sha256-dev` releases require explicit
`allowLegacyHmac: true` and are development-only. A rollback plan is refused
unless the previous release version is strictly semver-lower and both releases
describe exactly the same members and workcells. See
`docs/lab/FLEET-OPERATIONS.md` and `docs/lab/TRUST-AND-VERIFICATION.md` for the
full policy and key-custody guidance.

## Update channel and agent

```ts
const channel = new FileUpdateChannel({ directory: "/srv/fleet-channel" });
const agent = new FleetUpdateAgent({ channel, publicKey, statePath, healthCheck });
const report = await agent.poll();
// { action: "noop" | "applied" | "rolled_back" | "refused", ... }
```

`FileUpdateChannel` reads sealed release files plus `index.json` from a local
directory: the index is validated (schema, unique release IDs, relative paths
that stay inside the directory) and releases are listed semver-descending.
`FleetUpdateAgent` selects the highest release, no-ops when it is already
applied, verifies the Ed25519 signature and manifest before touching state, and rolls back
to a saved backup when the optional health check fails or throws. The channel
is file-backed transport only - there is no network access and no OTA.
