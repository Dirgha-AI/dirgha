# Migration notes

The Lab work is additive. No existing CLI verb, contract field or exported
symbol from earlier `@dirgha/code` releases was removed.

## What changed

- New CLI surface under `dirgha lab` (alias `dirgha wetlab`): `init`, `demo`,
  `check`, `compile`, `simulate`, `shadow`, `supervise`, `assay`, `campaign`,
  `verify`, `conformance`, `schedule`, `bench`, `protocols`, `pack`, `certify`,
  `registry` and `fleet`.
- New packages: `@dirgha/lab-*` (contracts, compiler, sim, runtime, evidence,
  drivers, ops, shadow, assay, supervised, optimize, bench, campaign, conformance,
  packs, protocols, fleet, console, sdk).
- Subcommand `--help` now prints usage and exits 0 without creating files.
- `@dirgha/code` remains the install unit; the Lab SDK ships inside it.

## Compatibility

- Existing workcell, protocol, experiment, observation, outcome and capability
  documents keep their schemas.
- New report schemas are versioned independently (`dirgha.lab.*-report/1`,
  `dirgha.lab.driver-conformance/1`, `dirgha.lab.protocol-pack/1`,
  `dirgha.lab.fleet-*/1`).
- Python bytecode is excluded from the package.

## Upgrading

```bash
npm i -g @dirgha/code@<approved-version>
dirgha lab demo ./demo-workcell
```

If you pin an older version, the Lab commands may be absent or older; check
`dirgha lab --help` after upgrading.
