# Contributing to Dirgha

Thanks for helping. This repository is a TypeScript CLI (`src/`, `bin/`) with a
Rust kernel (`crates/`); the offline test suite must stay green on every change.

## Setup

```bash
git clone https://github.com/Dirgha-AI/dirgha.git
cd dirgha
npm ci
npm run build
```

Node 22 or newer and npm 10 or newer are supported for this release candidate.
Rust stable is needed only for the kernel and the WASM gate.

## Before you open a pull request

Run the same gates as CI:

```bash
npm run lint
npm run typecheck
npm run build
npm test
npm run test:pack
```

`npm test` is offline by design: it must not reach the network, modify `data/`,
or write to the real `~/.dirgha` (tests run with a temporary `HOME`). Put tests
that need live APIs, the npm registry or real symlink privileges in
`*.e2e.test.ts` and run them with `npm run test:e2e`.

Rust changes need `cargo test --workspace`.

## Rules that are not negotiable

1. The LOKAHI gate stays fail-closed: missing, malformed, throwing or unknown
   verdicts must deny. See `docs/safety.md` and `src/safety/policy.ts`.
2. Never weaken a test to make a change pass. If the behaviour changed, change
   the test deliberately and say why in the pull request.
3. Do not add a runtime dependency without a note on why the standard library
   or an existing dependency is insufficient.

## Commit and pull-request conventions

- Conventional-commit subjects (`fix:`, `feat:`, `docs:`, `test:`, `chore:`).
- One logical change per pull request; include the test that proves it.
- Describe the user-visible effect and the commands you ran.

## Release process (maintainers)

1. Bump `package.json` and `package-lock.json` to the same version.
2. Update `CHANGELOG.md` and `changelog/` entries.
3. Tag `vX.Y.Z` and push the tag; `.github/workflows/publish.yml` refuses to
   publish when the tag and `package.json` version differ.
4. The workflow builds the native hosts and the WASM gate first, publishes to
   npm with provenance, then signs the checksums and SBOMs with cosign and
   creates the GitHub release.

## Security

Do not open a public issue for a vulnerability. Follow `SECURITY.md`.
