# G12 - Licence register

Date: 2026-12-10  Machine: DESKTOP-JD31HB0  Tip: 245ae27 (branch `gap/L8-security-2026-12-10`)  
Lane: L8  Worker: Flint (free opencode model)  Verifier: not independent (same-model)

## Command

Read-only evidence gathering (no network research; Context.dev credits are exhausted by standing policy):

```
node -e "require('<path>/package.json")"   # per package: licence metadata field + version
< LICENSE file read>                       # node_modules/@walletconnect/sign-client/LICENSE.md, @safe-global/protocol-kit/LICENSE, @safe-global/safe-deployments/LICENSE, @gnosis.pm/safe-contracts/LICENSE, @gnosis.pm/zodiac/LICENSE
< doc read>                               # abundance docs/SANCTIONS.md, ROADMAP.md, docker-compose.yml, src/walletconnect/service.ts
```

The register itself is at `swarm/2026-12-10-gap-closure/L8-LICENCE-REGISTER.md` (written during this lane).

## Raw output (summary)

- `@walletconnect/sign-client` 2.26.0: package.json licence `SEE LICENSE IN LICENSE.md`; LICENSE file = "WALLETCONNECT COMMUNITY LICENSE AGREEMENT" (Reown Inc., 20 Aug 2025). Declared `^2.17.1`, imported by `src/walletconnect/service.ts` (Abundance), activation gated on `WALLETCONNECT_PROJECT_ID`.
- `@safe-global/protocol-kit` 8.0.12: licence MIT (package.json + LICENSE file agree).
- `@safe-global/safe-deployments` 1.37.67: licence MIT (package.json + LICENSE file agree).
- `@gnosis.pm/safe-contracts` 1.3.0: package.json `GPL-3.0`, LICENSE file LGPL-3.0 (metadata/LICENse disagreement).
- `@gnosis.pm/zodiac` 3.4.1: package.json `LGPL-3.0+`, LICENSE file LGPL-3.0.
- OpenSanctions: yente code MIT (per abundance docs); dataset CC-BY-NC on the free tier; commercial use needs a paid data licence (docs/SANCTIONS.md, ROADMAP.md).
- Rust side (dirgha worktree): workspace crates Apache-2.0; `deny.toml` allow-list contains only permissive atoms (MIT, Apache-2.0, Apache-2.0 WITH LLVM-exception, BSD-1-Clause, BSD-3-Clause, CC0-1.0, MIT-0, Unicode-3.0, Unlicense, Zlib); no copyleft in the baseline graph (per docs/SUPPLY-CHAIN.md).

## Decisions

| §6 item | Decision | Effect |
|---|---|---|
| Reown / WalletConnect | exclude (custom Reown community licence; commercial use requires a Reown licence) | not shipped in the default profile; opt-in only (WALLETCONNECT_PROJECT_ID gate) |
| OpenSanctions data | exclude (CC-BY-NC; commercial use needs a paid data licence) | not shipped in the default profile; default compose uses the civic (non-commercial) manifest |
| `@safe-global/*` | ship (MIT, metadata agrees) | runtime dependencies of Abundance |
| `@gnosis.pm/safe-contracts`, `@gnosis.pm/zodiac` | record actual licence (LGPL-3.0); do not ship in the default profile | devDependencies only |
| Rust kernels / WASM | ship (Apache-2.0, permissive allow-list) | subject to cargo-deny validation (not installed) |

## Distribution-rule violations

1. `@walletconnect/sign-client` — licence unsettled (custom Reown agreement); currently declared in Abundance `dependencies` and imported by `src/walletconnect/service.ts`.
2. OpenSanctions dataset (CC-BY-NC) — not shipped in the default profile (default compose uses the civic manifest).
3. `@gnosis.pm/safe-contracts` metadata/LICENse disagreement (GPL-3.0 vs LGPL-3.0).

## Interpretation

Every §6 row now has a decision and a distribution effect; the dirgha repo itself has no direct dependency on any of these packages.

## Limitations

Decisions are recorded from local evidence only; no external licence lookup was performed (Context.dev is exhausted; no Firecrawl/Parallel/Tavily research was run in this lane). The `@gnosis.pm/*` metadata disagreement needs a legal read to confirm the authoritative licence text.
