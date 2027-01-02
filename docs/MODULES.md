# Dirgha modules

> Every agent action gets a rule, an owner, and a receipt.

security, control and payment infrastructure for enterprise agents and robots.

**Dirgha** is the single product name. Every other product is a module of
Dirgha; its repository name remains as the implementation alias for provenance
and community continuity.

The canonical source of truth is [`modules.manifest.json`](../modules.manifest.json)
(validated against [`design/modules.schema.json`](../design/modules.schema.json)).
Run `dirgha modules` (or `dirgha --modules`) to list modules, versions,
licences and honest local presence; `dirgha modules --json` emits the same data
as one JSON envelope. `npm run modules:check` validates the manifest and
cross-checks recorded versions against this repository.

## Module map

| ID | Module | Repo alias | Status | Version | Licence | Install hint |
|---|---|---|---|---|---|---|
| `dirgha` | Dirgha | `dirgha` | built-in | 2.2.10 | Apache-2.0 | `npm install -g @dirgha/code` |
| `avatars` | Dirgha Avatars | `dirgha` | built-in | 2.2.10 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha avatar --help`, `dirgha team --help`) |
| `guard` | Dirgha Guard (Lokahi) | `lokahi` | bundled | 1.3.4 | Apache-2.0 | Pinned gate WASM in `@dirgha/code`; standalone source `github.com/Dirgha-AI/lokahi` (PyPI `lokahi` 1.3.4) |
| `witness` | Dirgha Witness (Hetu) | `hetu` | separate | 0.1.0 | Apache-2.0 | Source install from `github.com/Dirgha-AI/Hetu` (`dirgha-witness` CLI; no package index install published; PyPI `hetu` is unrelated) |
| `receipts` | Dirgha Receipts | `dirgha` | built-in | 2.2.10 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha evidence verify`) |
| `jobs` | Dirgha Jobs | `dirgha` | built-in | 2.2.10 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha jobs --help`, `dirgha wallet --help`, `dirgha market --help`, `dirgha receipts --help`) |
| `pay` | Dirgha Pay (Abundance) | `abundance` | separate | 0.1.1 | Apache-2.0 | Source install from `github.com/Dirgha-AI/abundance` (`abundance` CLI; `@dirgha/abundance` not yet published) |
| `mail` | Dirgha Mail (Machine Mail / MIMP) | `machine-mail` | separate | 0.1.1 | MIT OR Apache-2.0 | Source install from `github.com/Dirgha-AI/machine-mail` (`postboxd`; no public package) |
| `scan` | Dirgha Scan (Arniko) | `arniko` | separate | 0.4.1 | Apache-2.0 OR MPL-2.0 | Source install from `github.com/Dirgha-AI/arniko` (`pnpm link --global`); `@dirgha/arniko` 0.4.1 published on npm |
| `computer-use` | Dirgha Computer Use (Savvy) | `savvy` | separate | 0.2.1 | Apache-2.0 | `dirgha computer setup` (installs `dirgha-savvy` 0.2.1, records the model, enables, smoke tests) |
| `health` | Dirgha Health (Sancho) | `sancho` | separate | 0.2.2 | Apache-2.0 | Source install from `github.com/Dirgha-AI/sancho` (vertical showcase; package private) |
| `science` | Dirgha Science | `science` | separate | 0.1.0-snapshot.f4d7a9a0 | Apache-2.0 | Source install from `github.com/Dirgha-AI/science` (`dirgha-science` CLI, `python -m dirgha_science.cli`); `dirgha science` prefers the installed engine and falls back to the vendored `packages/science-kit` snapshot with a warning |
| `lab` | Dirgha Lab | `dirgha` | built-in | 0.1.0 | Apache-2.0 | Bundled with `@dirgha/code` (`dirgha lab --help`; `@dirgha/lab-sdk` is bundled, not separately published) |

Status values:

- **built-in**: implemented and shipped inside `@dirgha/code`.
- **bundled**: an upstream module artifact is pinned and shipped inside
  `@dirgha/code` while the standalone repository continues separately.
- **separate**: installed independently from its repository or package; Dirgha
  does not auto-install or start it.

`unknown` means no version is verified in this repository; the manifest records
`version: null` and `source: null` rather than guessing. A recorded version
always carries its `source` and `verifiedAt` date. No module version drift is
recorded as of 1 January 2027: Dirgha Guard 1.3.4 is tagged v1.3.4 and on PyPI
as `lokahi` 1.3.4, Dirgha Scan 0.4.1 agrees across `package.json`, `Cargo.toml`,
tag v0.4.1 and npm `@dirgha/arniko` 0.4.1, and Dirgha Computer Use 0.2.1 matches
tag v0.2.1 and PyPI `dirgha-savvy` 0.2.1. PyPI names `hetu`, `abundance` and `savvy` belong to
unrelated packages; Dirgha publishes under its own names (`dirgha-*`, `lokahi`) or
scoped npm names. The tested combination lives in
[`docs/compatibility/README.md`](compatibility/README.md).

How these modules compose is a separate question from what is installed:
[`architecture/SECURITY-ARCHITECTURE.md`](architecture/SECURITY-ARCHITECTURE.md)
records the one security plane they plug into as adapters (design goal, with
the implemented-vs-planned gaps listed honestly).

## Job and marketplace routes

The `jobs` module is the Dirgha side of the zero-rake agentic marketplace
(`docs/jobs-protocol.md`). It adds no peer registry: canonical `compute`
provider registration stays with the GPU provider registry, and evidence
ownership stays with `receipts`. The taxonomy roles and routes:

| Surface | Taxonomy role | CLI | Service routes |
|---|---|---|---|
| Jobs/Orders | `workflow` for ordered work, invoking `compute`/`service` executors | `dirgha jobs post\|list\|show\|bid\|accept\|fund\|deliver\|verify\|pay\|dispute`; adapter for `dirgha gpu` | `/api/v1/jobs`, `/api/v1/jobs/{job}`, `/api/v1/jobs/{job}/publish`, `/api/v1/jobs/{job}/bids`, `/api/v1/jobs/{job}/bids/{bid}/accept`, `/api/v1/jobs/{job}/fund`, `/api/v1/jobs/{job}/deliveries`, `/api/v1/jobs/{job}/milestones/{ms}/verify`, `/api/v1/jobs/{job}/milestones/{ms}/release`, `/api/v1/jobs/{job}/milestones/{ms}/dispute`, `/api/v1/jobs/{job}/milestones/{ms}/refund` |
| Worker marketplace | `control` for admission and worker catalog; `compute` remains provider registration | `dirgha market workers\|providers\|worker show\|reputation` | `/api/v1/workers`, `/api/v1/workers/{worker}`, `/api/v1/workers/{worker}/reputation` |
| Wallet and job mandates | `economics`, with derived `control` budget views | `dirgha wallet balance\|caps\|approvals` | `/api/v1/wallet/balance`, `/api/v1/wallet/caps`, `/api/v1/wallet/approvals`, `/api/v1/wallet/approvals/{id}/approve`, `/api/v1/wallet/approvals/{id}/deny` |
| Receipts | `evidence`, correlated with `economics` events and `compute` execution | `dirgha receipts list\|verify\|export`; `dirgha receipt verify` stays canonical | `/api/v1/jobs/{job}/receipts` |
| Disputes | `workflow` state plus `economics` fund operations; `control` authorization | `dirgha jobs dispute` | `/api/v1/jobs/{job}/milestones/{ms}/dispute`, `/api/v1/jobs/{job}/milestones/{ms}/refund` |
| Reputation | `discovery` credential/attestation projection, never a payment proof | `dirgha market reputation` | `/api/v1/workers/{worker}/reputation` |
| Public discovery | `discovery` allowlist projection | `dirgha jobs list --public` | `/api/v1/public/jobs` |

With no service URL configured, the CLI runs a local simulated adapter and
marks every response `simulated: true`; see `docs/jobs-protocol.md` for the
schema, projections, receipt kinds and exit codes.

## Naming and alias policy

- Public surfaces (READMEs, websites, CLI banners, release notes, grants and
  externally published materials) lead with **Dirgha <Module>**; the repository alias stays in
  URLs, package names and code for continuity.
- Internal references keep aliases in parentheses for one transition cycle
  (for example `Dirgha Guard (Lokahi)`) and then drop them from primary
  surfaces.
- No new brand names. A new capability becomes a module or a feature of an
  existing module.
- `modules.manifest.json` `displayName` values must start with `Dirgha`; new
  repository aliases require a naming-map decision before they are added.
- CLI aliases that predate the naming decision (`dirgha arniko` for
  `dirgha scan`, `dirgha lokahi` for `dirgha policy`) continue to work.
- Never publish under `hetu`, `abundance` or `savvy` on PyPI: those names belong
  to unrelated packages. Use `dirgha-witness`, `dirgha-savvy` and scoped npm
  names such as `@dirgha/abundance`.

## Deprecation policy for old repository and brand names

Old repository names and brand names are aliases, not products. They are
deprecated in place rather than broken:

1. **Announce.** Record the deprecated name and its replacement in
   `CHANGELOG.md` and in this document, naming the first release in which it is
   deprecated and the earliest release in which removal may happen.
2. **Keep working.** The old repository URL, package name, CLI alias or module
   alias keeps working for at least one minor release of the Dirgha release
   train. Where a CLI alias is retired, it warns on stderr and points to the
   replacement instead of failing silently.
3. **Remove only with a replacement.** Removal requires a documented
   replacement, a manifest update, and a `CHANGELOG.md` entry. Never reassign a
   retired repository or brand name to a new capability.
4. **No tag rewriting.** Published tags and releases are immutable; a
   correction is a new patch release.

## Changing the module map

1. Edit `modules.manifest.json` and update this table.
2. Run `npm run modules:check` (structure, unique ids, licence/alias presence,
   known-version drift, docs coverage) and `npm run test:modules`.
3. If a module version is known, record its `source` and today's `verifiedAt`
   date; if it is not verified, keep `version` and `source` as `null`.
4. Add the `CHANGELOG.md` entry and run the release checklist in
   [`docs/RELEASES.md`](RELEASES.md).
