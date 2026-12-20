# Lab error catalog

Every stable error code the Dirgha Lab packages can emit, with its source
package, meaning and remedy.

**Method.** Codes were grepped from `packages/lab-*/src` in this checkout;
nothing here is inferred from a message alone. A class whose `code` field is a
closed union is exhaustive. A class whose `code` is typed `string` is an open
set: only the codes the source throws today are listed. Message text is never
stable; branch on `code`, not on `message`.

## At a glance

| Error | Package | `code` type | Closed set? |
| --- | --- | --- | --- |
| `LabOpsError` | `@dirgha/lab-ops` | `LabOpsErrorCode` | Yes |
| `FleetError` | `@dirgha/lab-fleet` | `FleetErrorCode` | Yes |
| `ProtocolCatalogError` | `@dirgha/lab-protocols` | `ProtocolCatalogErrorCode` | Yes |
| `ProtocolPackLoadError` | `@dirgha/lab-packs` | `ProtocolPackLoadErrorCode` | Yes |
| `ElnError` | `@dirgha/lab-eln` | `ElnErrorCode` | Yes |
| `HttpJsonTransportError` | `@dirgha/lab-drivers` | inline union | Yes |
| `LabSdkError` | `@dirgha/lab-sdk` | `string` | No |
| `OpentronsValidationError` | `@dirgha/lab-drivers` | no code | n/a |
| `ThermostabilityAssayInputError` | `@dirgha/lab-assay` | no code | n/a |

Driver execute failures are also returned as data (`DriverExecuteResult.error.code`,
typed `string`) rather than thrown; see [Driver execute-result codes](#driver-execute-result-codes).

---

## `LabOpsError` (`@dirgha/lab-ops`)

Exported with its code union from `packages/lab-ops/src/errors.ts`. Carries
`code` and a `details` object.

| Code | Meaning | Remedy |
| --- | --- | --- |
| `INVALID_INPUT` | A store method received malformed input: missing string, non-finite or negative number, unknown inventory kind, invalid timestamp, bad entitlement options. | Validate against the frozen contract before calling; fix the field named in `details`. |
| `CALIBRATION_NOT_FOUND` | No calibration record exists for the instrument. | Record calibration first with `CalibrationStore`. |
| `CALIBRATION_INVALID` | The record fails `validateCalibrationRecord`, or its `instrument_id` does not match. | Fix the record fields or re-record it for the right instrument. |
| `CALIBRATION_EXPIRED` | `valid_until` is in the past relative to the check time. | Recalibrate; do not extend a date without evidence. |
| `RESERVATION_NOT_FOUND` | Unknown reservation ID. | Check the ID; list active reservations before releasing. |
| `RESERVATION_CONFLICT` | The instrument is already reserved for an overlapping window. | Choose another window or instrument; reservations are non-overlapping. |
| `RESERVATION_INVALID` | Reservation is not an object, or `ends_at` is not after `starts_at`. | Fix the interval. |
| `RESERVATION_NOT_ACTIVE` | The reservation is not held/active, or the operation is outside its active interval. | Activate or re-book the reservation; do not work outside the window. |
| `ITEM_NOT_FOUND` | Unknown inventory item. | Register the item or correct the ID. |
| `ITEM_ALREADY_EXISTS` | A stock item with that ID is already registered. | Use the existing record or a new ID. |
| `DUPLICATE_SAMPLE` | A sample with that ID is already registered. | Reuse the registered sample; never overwrite its identity. |
| `INSUFFICIENT_STOCK` | Requested quantity exceeds available stock. | Reduce the request or restock. |
| `INVENTORY_RESERVATION_NOT_FOUND` | Unknown inventory reservation. | Check the reservation ID. |
| `INVENTORY_RESERVATION_RELEASED` | The reservation was already released. | Do not release twice; treat as done. |
| `UNKNOWN_INSTRUMENT` | The workcell registry has no driver for that instrument ID. | Register the driver first. |
| `DRIVER_ALREADY_REGISTERED` | The instrument ID is already in the registry. | Reuse the registered driver or use a distinct instrument ID. |
| `DRIVER_UNAVAILABLE` | Identity/health is invalid, or a driver method threw. | Fix the driver; check `details.method` and `details.errors`. |
| `INSTRUMENT_UNHEALTHY` | `health()` is not `healthy`. | Take the instrument out of service and repair it. |
| `INSTRUMENT_UNCALIBRATED` | Calibration is missing, invalid or expired. | Recalibrate before use. |
| `TENANT_NOT_FOUND` | Unknown tenant. | Create or correct the tenant. |
| `TENANT_ALREADY_EXISTS` | Tenant ID already registered. | Use the existing tenant. |
| `SITE_NOT_FOUND` | Unknown site. | Create or correct the site. |
| `SITE_ALREADY_EXISTS` | Site ID already registered. | Use the existing site. |
| `TENANT_ACCESS_DENIED` | The site does not belong to the tenant in context. | Use the owning tenant or a permitted site. |
| `INSTRUMENT_ALREADY_ASSIGNED` | Instrument is already assigned to a site. | Reassign deliberately or use another instrument. |
| `ENTITLEMENT_DENIED` | The requested feature is not enabled for the context. | Check the entitlement provider/context; do not bypass it. |
| `AUDIT_EXPORT_INVALID` | Audit entries or options are malformed, or a value is not JSON. | Fix the entries; only finite numbers and plain JSON objects are accepted. |

---

## `FleetError` (`@dirgha/lab-fleet`)

Exported with its code union from `packages/lab-fleet/src/errors.ts`.

| Code | Meaning | Remedy |
| --- | --- | --- |
| `INVALID_INPUT` | A malformed argument: timestamp, member array, path, HMAC key, horizon, or `healthByInstrument`/`calibrationByInstrument` object. | Fix the named field in `details.field`. |
| `INVALID_MEMBER` | A fleet member record fails `validateFleetMember`. | Correct the member fields before adding it. |
| `INVALID_REGISTRY` | The registry fails `validateFleetRegistry`. | Fix structure/members; `details.errors` lists the diagnostics. |
| `DUPLICATE_MEMBER` | `member_id` is already registered. | Use the existing member or a unique ID. |
| `DUPLICATE_WORKCELL` | `workcell_id` is already registered. | One workcell per fleet entry. |
| `MEMBER_NOT_FOUND` | Unknown `member_id`. | Check the ID against the registry. |
| `INVALID_RELEASE` | A release manifest, sealed release or rollback source fails validation or verification. | Re-seal the release; never apply a manifest that fails verification. |
| `INVALID_SEMVER` | Version is not semver. | Use `MAJOR.MINOR.PATCH` with optional prerelease/build. |
| `ROLLBACK_REFUSED` | Rollback preconditions failed (for example, the target is not an earlier verified release). | Fix the release set; do not force a rollback. |
| `INVALID_ROLLBACK_PLAN` | The rollback plan fails `validateFleetRollbackPlan`. | Recompute the plan from valid manifests. |
| `INVALID_UPDATE_STATE` | Update state is malformed, or an operation would produce an invalid state. | Restore a verified backup; `details.errors` lists the reason. |
| `UPDATE_STATE_IO` | Reading or writing the state file failed. | Check the path and permissions; do not continue a partial apply. |

---

## `ProtocolCatalogError` (`@dirgha/lab-protocols`)

| Code | Meaning | Remedy |
| --- | --- | --- |
| `UNKNOWN_PROTOCOL` | `getProtocol` found no entry for the ID (and optional version). | List the catalog; fix the ID/version. |
| `DUPLICATE_PROTOCOL` | Two entries share a `catalog_id`, or a `(protocol_id, version)` identity. | Give each entry a unique identity; never reuse a published version. |
| `INVALID_MANIFEST` | An entry is malformed, or its protocol fails `validateProtocol`; `errors` holds indexed diagnostics. | Fix the entry; keep the family taxonomy closed. |

Messages are prefixed with the code and may append diagnostics; only `code`
and `errors` are stable.

---

## `ProtocolPackLoadError` (`@dirgha/lab-packs`)

Thrown by `loadProtocolPack`. Carries `path` and indexed `errors` (never file
contents).

| Code | Meaning | Remedy |
| --- | --- | --- |
| `FILE_NOT_FOUND` | The path does not exist (`ENOENT`). | Fix the path. |
| `READ_FAILED` | The path exists but cannot be read as a file. | Check permissions and that it is a file, not a directory. |
| `MALFORMED_JSON` | `JSON.parse` failed. | Fix the JSON; the parser message is in `errors`. |
| `INVALID_MANIFEST` | Manifest structure or an embedded protocol failed validation. | Fix the indexed diagnostics in `errors`. |

---

## `ElnError` (`@dirgha/lab-eln`)

Exported with its closed code union from `packages/lab-eln/src/errors.ts`.
Carries `code` and a `details` object.

| Code | Meaning | Remedy |
| --- | --- | --- |
| `INVALID_INPUT` | Malformed record, sample, actor, option or argument. | Fix the named field. |
| `INVALID_JSON` | Record content or metadata is not valid JSON. | Supply plain JSON values. |
| `INVALID_TIMESTAMP` | Clock or supplied timestamp is not ISO-8601 UTC. | Use `Date#toISOString()` output. |
| `INVALID_COMPONENTS` | E-signature ceremony did not receive two distinct non-empty components. | Supply two distinct signing components. |
| `ROLE_DENIED` | Actor lacks the required ELN role or permission, or has an unknown role. | Use a permitted author/reviewer/approver actor. |
| `SEPARATION_OF_DUTIES` | Author tried to review/approve, or reviewer tried to approve/reject, the same record. | Use a distinct actor for each step. |
| `RECORD_NOT_FOUND` / `RECORD_EXISTS` | Record id missing or already registered. | Check the record id. |
| `INVALID_STATE` | Operation not allowed in the current approval state (for example, amending an approved record). | Follow the draft → in_review → approved/rejected flow. |
| `STALE_VERSION` | Signature targeted a non-head version. | Sign the current head version. |
| `DUPLICATE_SIGNATURE` | Same actor/meaning already signed that version. | Do not repeat the ceremony. |
| `SIGNATURE_REPLAY` | Signature or ceremony id already used. | Use a fresh ceremony. |
| `SAMPLE_NOT_FOUND` / `SAMPLE_EXISTS` | Sample id missing or already registered. | Check the sample id. |
| `SAMPLE_CLOSED` | Custody transfer attempted after consumed/disposed. | Register a new sample. |
| `INVALID_EXPORT` | Audit export or ZIP archive is invalid or unsafe. | Validate the underlying events/entries first. |

---

## `LabSdkError` (`@dirgha/lab-sdk`)

`code` is typed `string`, so this is an open set. Codes thrown by the current
source:

| Code | Meaning | Remedy |
| --- | --- | --- |
| `USAGE` | Wrong command, arity or option; missing required environment key. | Run `node bin/dirgha.mjs lab --help`. CLI exit code 2. |
| `UNKNOWN_COMMAND` | The CLI command is not implemented. | Use a listed command. CLI exit code 2. |
| `INVALID_INPUT` | Loaded JSON failed a contract validator, or an API argument is invalid. | Fix the input; the message lists validator errors. |
| `FILE_READ_FAILED` | A request file could not be read. | Fix the path. CLI exit code 2. |
| `INVALID_JSON` | A request file is not valid JSON. | Fix the file. CLI exit code 2. |
| `INIT_FAILED` | `initWorkcell` could not write the starter files (for example, a file already exists). | Use an empty directory or a new path. CLI exit code 2. |
| `OFFLINE_ONLY` | A real (`provenance: "real"`) workcell was passed to the offline supervised runner. | Use a simulated workcell; hardware needs a separately reviewed runtime. |
| `COMPILATION_FAILED` | `simulateProtocol` could not compile the protocol. | Fix the compiler errors first. |
| `COMMAND_FAILED` | CLI envelope fallback for a non-`LabSdkError` exception; not thrown by the SDK itself. | Inspect the message; fix the underlying error. |

`code` is a plain string, so there may be codes outside this table. The
source currently throws only the codes above; a bad `dir` argument is
`INVALID_INPUT`, and a write refusal is `INIT_FAILED`. Treat any other code as
unverified until you find it in `packages/lab-sdk/src`.

---

## `HttpJsonTransportError` (`@dirgha/lab-drivers`)

Thrown by the guarded JSON transport. Carries optional `status` and sanitized
`metadata`.

| Code | Meaning | Remedy |
| --- | --- | --- |
| `INSECURE_URL` | URL is not absolute; contains credentials, query or fragment; or is plain HTTP to a non-loopback host. | Use HTTPS (or loopback HTTP for local instruments) and remove secrets from the URL. |
| `TIMEOUT` | The request timed out. | Check instrument/network latency; retry deliberately. |
| `NETWORK_ERROR` | The connection failed or the body could not be read. | Check reachability; do not retry in a tight loop. |
| `HTTP_ERROR` | Non-success HTTP status; `status` carries the code. | Fix the endpoint/request; inspect `status`. |
| `INVALID_JSON` | The response body was not valid JSON. | Fix the instrument service or the requested endpoint. |
| `RESPONSE_TOO_LARGE` | The response exceeded the 1 MiB limit. | Request a smaller page or fix the service. |

---

## Driver execute-result codes

These are not exceptions. `DriverExecuteResult.error.code` is a non-empty
`string` returned with `status: "failed"` (or `"unknown"`).

### Simulated drivers (`@dirgha/lab-drivers`)

| Code | Condition |
| --- | --- |
| `INVALID_ACTION` | Action id is missing or empty. |
| `INSTRUMENT_MISMATCH` | Action `instrument_id` differs from the driver's. |
| `UNSUPPORTED_CAPABILITY` | The action name is not declared by the driver. |
| `CAPABILITY_METADATA_MISMATCH` | Effect, risk or reversibility differs from the declaration. |
| `INVALID_PARAMETERS` | Parameters are not an object. |
| `SAMPLE_ID_REQUIRED` | `sample_id` is missing or empty. |
| `VOLUME_UL_INVALID` | `volume_ul` is not a finite number. |
| `VOLUME_UL_OUT_OF_RANGE` | `volume_ul` is outside the liquid handler limits (0.1–1000 µL). |
| `EXPERIMENT_ID_INVALID` | Plate-reader `experiment_id` is not a non-empty string. |
| `REPLICATE_INVALID` | `replicate` is not an integer in 1–1000. |
| `TM_C_INVALID` | `tm_c` is not a finite number. |
| `UNKNOWN_SAMPLE` | No configured `sample_tm` and no `tm_c` supplied for the sample. |

### `OfflineDriver` (`@dirgha/lab-sdk`)

| Code | Condition |
| --- | --- |
| `INSTRUMENT_MISMATCH` | Action instrument differs from the driver. |
| `UNSUPPORTED_CAPABILITY` | Action is not declared. |
| `CAPABILITY_METADATA_MISMATCH` | Effect/risk/reversibility mismatch. |
| `SAMPLE_ID_REQUIRED` | Missing sample ID. |
| `VOLUME_UL_INVALID` | Non-finite volume. |
| `VOLUME_UL_OUT_OF_RANGE` | Volume outside the declared limits. |
| `TM_C_REQUIRED` | No finite `tm_c` or configured `sample_tm` for a measurement. |
| `REPLICATE_INVALID` | Replicate is not a positive integer within the limit. |
| `INVALID_OBSERVATION` | A generated observation failed contract validation. |

### `OpentronsDriver` (`@dirgha/lab-drivers`)

| Code | Condition |
| --- | --- |
| `RUN_PROTOCOL_UNSUPPORTED` | `run_protocol` execution is not supported in the supervised MVP. |
| `UNSUPPORTED_CAPABILITY` | Supervised execution supports only `safety_stop`. |
| `CAPABILITY_METADATA_MISMATCH` | `safety_stop` is not safety/low-risk/reversible. |
| `INSTRUMENT_MISMATCH` | Action instrument differs from the configured robot. |
| `RUN_ID_REQUIRED` | No path-safe `run_id` parameter or configured run ID. |
| `TRANSPORT_ERROR` | Fallback when a transport failure carries no code. |
| transport codes | `HTTP_ERROR`, `TIMEOUT`, `NETWORK_ERROR`, etc. are passed through from `HttpJsonTransportError`. |

`status` is `"unknown"` for `TIMEOUT`/`NETWORK_ERROR` transport failures and
`"failed"` otherwise, so a caller never treats an unknown outcome as success.

---

## Compiler diagnostics (`@dirgha/lab-compiler`)

`compileProtocol` returns `CompilationResult` and does not throw for malformed
input. Error strings are prefixed with a stable token; they are diagnostics,
not an enum type.

| Token | Meaning | Fix |
| --- | --- | --- |
| `INVALID_PROTOCOL` | `validateProtocol` failed. | Fix the protocol contract errors that follow. |
| `INVALID_WORKCELL` | `validateWorkcell` failed. | Fix the workcell. |
| `INVALID_CAPABILITY` | An instrument capability failed validation. | Fix the named instrument. |
| `DUPLICATE_INSTRUMENT` | Two instruments share an `instrument_id`. | Make IDs unique. |
| `INVALID_PROTOCOL_CONTENT` | The protocol is not canonical JSON (non-finite numbers, cycles, non-JSON values). | Remove the offending value. |
| `UNKNOWN_INSTRUMENT` | A step names an instrument the workcell lacks. | Fix the name or add the instrument. |
| `UNKNOWN_ACTION` | The action is not declared on the candidate instrument(s). | Fix the action name. |
| `AMBIGUOUS_CAPABILITY` | The action matches more than one instrument and the step omits `instrument`. | Name the instrument. |
| `INVALID_PARAMETERS` | Step parameters are not canonical JSON. | Fix the parameters. |
| `INVALID_PARAMETER_LIMIT` | A declared `min`/`max` is non-numeric or inverted. | Fix the capability declaration. |
| `MISSING_PARAMETER` | A declared parameter is absent from the step. | Supply every declared parameter. |
| `INVALID_PARAMETER` | A bounded parameter is not a finite number. | Use a finite number. |
| `PARAMETER_OUT_OF_RANGE` | A bounded parameter is outside inclusive `min`/`max`. | Adjust the value. |
| `PHYSICAL_LOW_RISK` | A physical action is declared low risk. | Raise the risk to `moderate` or higher. |
| `COMPILATION_FAILED` | An unexpected runtime value escaped; caught by the compiler's outer guard. | Treat as a bug in the input or compiler; inspect the message. |

Warnings use `DEFAULT_DURATION` when a step omits `max_duration_s`.

## Protocol library compilation (`@dirgha/lab-protocols`)

`compileProtocolEntry` first checks `required_capabilities`, then calls the
compiler:

| Diagnostic | Meaning | Fix |
| --- | --- | --- |
| `MISSING_CAPABILITY` | The workcell does not provide an `instrument_id:action` the entry declares. | Add the instrument/action or change the entry. |

## Runtime command results (`@dirgha/lab-runtime`)

`LabCommandResult.error.code` is typed `string`, not a closed union. The mock
runtime currently returns:

`INVALID_WORKCELL`, `RUNTIME_STOPPED`, `INVALID_COMMAND`,
`INVALID_ARGUMENTS_DIGEST`, `UNKNOWN_INSTRUMENT`, `UNKNOWN_CAPABILITY`,
`PHYSICAL_LOW_RISK`, `CAPABILITY_METADATA_MISMATCH`, `APPROVAL_REQUIRED`,
`INSTRUMENT_UNAVAILABLE`, `INJECTED_ACTION_FAILURE`.

The remedies mirror the conditions: fix the workcell or command, supply a
64-character lowercase SHA-256 digest, a valid approval for physical actions,
or remove an injected failure before retrying.

## Uncoded errors and refusal messages

These errors deliberately have no `code`. Do not string-match their messages in
production logic; use the accompanying structured fields where available.

| Error | Package | What it carries | Typical causes |
| --- | --- | --- | --- |
| `OpentronsValidationError` | `@dirgha/lab-drivers` | `message`, optional sanitized `metadata` | Robot identity mismatch, invalid identity/health, invalid runs/run response. |
| `ThermostabilityAssayInputError` | `@dirgha/lab-assay` | `errors: string[]` | Input that cannot produce a contract-valid assay result. |
| Certification errors | `@dirgha/lab-conformance` | `TypeError`/`Error` message | Invalid or failing report, missing instrument/kind, skipped physical checks, unknown level, non-canonical report, duplicate registry identity. |
| Registry verification | `@dirgha/lab-conformance` | `DriverRegistryVerificationReport` with `checks[].status` | Malformed registry, invalid records, duplicate certification IDs or `(driver, instrument, level)` tuples. |

For conformance, prefer the report over exceptions:
`validateDriverConformanceReport(report)` returns `string[]` diagnostics and
`verifyDriverRegistry(raw)` returns a deterministic verification report with
stable check IDs (`structure`, `certification_records`,
`certification_ids_unique`, `driver_instrument_levels_unique`) rather than
throwing.

## Not verified as codes

The following appear in prose or fallback messages and are **not** typed codes:

- `READ_FAILED` and `UNKNOWN` are message fallbacks in the simulated plate
  reader and the supervised runner.
- `COMMAND_FAILED` is the CLI envelope fallback, not a thrown `LabSdkError`.
- `TRANSPORT_ERROR` is an Opentrons execute-result fallback.

If a code is not in this catalog, treat it as unverified: search
`packages/lab-*/src` before relying on it, and add it here when you do.
