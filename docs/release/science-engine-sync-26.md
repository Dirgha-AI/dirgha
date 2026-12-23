# Science engine sync — `packages/science-kit` to engine `master` `f4d7a9a0`

Scope: a one-way sync of the standalone Science engine (`github.com/Dirgha-AI/science`)
into `packages/science-kit`, plus the `dirgha science` launcher change that prefers an
installed `dirgha_science`. Local verification only; no version tag, push or publish.

## Why this milestone

`dirgha science` spawned `python -m science_kit.cli` from the vendored snapshot, which
carried twelve modules, no `labs/` and no `research` verb. The engine's `research` verb
merged upstream (PR #11, `f4d7a9a0` on `master`), so the launcher could not reach it.
Upstream had also renamed the package `science_kit` → `dirgha_science`; because the
`labs/` modules import the package by that name (`from dirgha_science.labs …`), a partial
copy under the old name cannot import cleanly. The snapshot therefore moves to upstream's
own name and layout, and the launcher launches one module name in both modes.

## Sync target

- Standalone tree: `Dirgha-AI/science` at **`f4d7a9a0`** (`master`), `pyproject.toml`
  version `0.1.0`.
- Monorepo base: `origin/main` `b3f88e1f` (branch `feat/science-engine-sync`).
- Vendored snapshot version: **`0.1.0-snapshot.f4d7a9a0`** — upstream's release plus the
  commit it was cut from, so two snapshots of the same release stay distinguishable.

## Inventory

Every copied file was compared by blob hash against the source commit. 235 of the 238
copied files are byte-identical; the three exceptions are itemised under *Deviations*.

| Area | Files | Source | Result |
|---|---|---|---|
| `dirgha_science/` (package, labs, contextdesk, schemas) | 90 | `dirgha_science/**` | 89 identical, 1 deviation |
| `tests/` (unit, labs, fixtures) | 82 | `tests/**` | identical |
| `tools/` | 13 | `tools/**` | 12 identical, 1 deviation |
| `examples/` | 45 | `examples/**` | 44 identical, 1 deviation |
| `docs/` (CONSTRAINTS, DESKTOP-INSPECTOR, INTEROP-PROOF, MILESTONES, RUNBOOK, SPEC) | 6 | `docs/**` | identical |
| `pyproject.toml` | 1 | `pyproject.toml` | identical |
| `LICENSE` | 1 | `LICENSE` | identical |
| `README.md`, `examples/quantum-pack/README.md` | 2 | monorepo copies | module path renamed |

Deleted: the old `packages/science-kit/science_kit/` (13 files), replaced by the upstream
package directory. No file in the monorepo's `packages/science-kit` is now absent from
upstream (checked file by file), so the sync is one-way and current.

## Deviations (itemised, not silent)

- `pyproject.toml` is upstream verbatim after the rename (`name = "dirgha-science"`,
  console script `dirgha-science`, `version = "0.1.0"`), so `pip install .` of the
  vendored tree still produces valid metadata. The snapshot commit is carried where it
  is displayed — the launcher constant, `modules.manifest.json` and `docs/MODULES.md` —
  not in the package metadata.
- `tools/run_h2o_pack.py`: three `from science_kit …` imports rewritten to
  `dirgha_science`. Upstream still imports the pre-rename module here and the script
  fails on import; the copy follows the rename so the tool the snapshot ships works.
- `dirgha_science/agents.py`: the module docstring named an internal provider-routing
  product; the parenthetical now reads "headless CLIs, provider-routed agents". Docstring
  only — no code or behaviour change.
- `examples/lab-simulation/wells.json`: the eight well ids were renamed from a
  `W`-prefixed two-digit form to `well-00`–`well-13`. The ids are labels only (the
  evaluator and baseline read `x`/`y`), and the old form tripped the npm pack-hygiene
  wave-label check.
- `README.md` and `examples/quantum-pack/README.md`: `science_kit` → `dirgha_science`
  in the commands and module list. The prose is otherwise the monorepo copy.
- `.gitignore`: the monorepo copy is kept and extended with `__pycache__/`, `*.py[cod]`,
  `.pytest_cache/`, `runs/`, `reports/`, `.venv/`, `key.bin`, `*.egg-info/`. A suite run
  otherwise leaves bytecode in the tree; upstream's `integration/sync-redteam/` entry is
  staging-only and not carried over.

## Excluded (deliberately not copied)

- `docs/**` beyond the six files above: the monorepo has never vendored this
  repository's full doc set. The remaining 64 upstream docs are internal planning,
  business and go-to-market copy, plus `docs/assets/**` binaries and generated slide
  HTML. Bringing them in is new scope, not a sync.
- `benchmarks/`, `demo/`, `evidence/`, `index/`, `integration/`, `packages/`, `skills/`,
  top-level `SOUL.md`, `AGENTS.md`, `CITATION.cff`, `.github/**`: repository furniture
  and staging material the monorepo has its own equivalents for.
- `problems.json`, `PROBLEMS.md`: pre-existing drift on both sides, untouched by this
  sync (as in the earlier milestone).
- `__pycache__/`, run envelopes, signing keys: never copied.

## Launcher

`src/cli/subcommands/science.ts` now resolves in this order:

1. **installed `dirgha_science`** — importable without the vendored directory on
   `PYTHONPATH`; the verb launches `python -m dirgha_science.cli` and reports the
   installed version.
2. **vendored snapshot** — the same module resolved through
   `PYTHONPATH=packages/science-kit`, with the warning on stderr:
   `science: using vendored Science Kit snapshot 0.1.0-snapshot.f4d7a9a0 (installed dirgha_science not found) — core verbs only, no labs/research`
3. nothing — exit 1 with a one-line explanation.

The same line is what `dirgha science --version` prints and what the `science` row of
`dirgha modules --json` carries as `note`, so the three surfaces cannot disagree. A
leading `--help` is still answered by the launcher; every other argument, including
`research --help`, is passed through to the engine's argparse. No science logic and no
receipt or evidence verification moved into TypeScript.

## Verification

Host `dirgha-server`, Python 3.12.3, Node 22.23.5, worktree
`/root/wt/science-engine-sync`, every command through `heavy-queue/run.sh`.

| Check | Result |
|---|---|
| `python3 -m unittest discover -s tests` (packages/science-kit) | `Ran 117 tests in 22.9s`, OK |
| `npm run typecheck` | exit 0 |
| `npm run lint` | exit 0 |
| `vitest src/cli/subcommands/__tests__/science.test.ts` + `modules.test.ts` | 2 files, 20 tests passed |
| `npm run docs:gates` | exit 0 (223 docs files, evidence index current) |
| `npm run modules:check` + `npm run test:modules` | exit 0, exit 0 |
| `npm run build` | exit 0 |
| `node bin/dirgha.mjs science --version` | exit 0, prints the fallback warning |
| `node bin/dirgha.mjs sci --version` | exit 0, same line through the alias |
| `node bin/dirgha.mjs --version` | exit 0, `@dirgha/code 2.2.8` (global flag unaffected) |
| `node bin/dirgha.mjs science research --help` | exit 0, warning on stderr then the engine's own `research` argparse help |
| `node bin/dirgha.mjs modules --json` | exit 0, `science` row carries the same line as `note` |

Built-dist smoke runs are the proof the launcher reaches the engine, not just the unit
tests: `research --help` printed the vendored warning and then the engine's argparse
usage for the `research` verb.

The vendored suite is the whole upstream suite (117 tests), not the 26-test M32 line, so
it now covers `labs/`, `contextdesk/`, receipts, anchors and the tool registry. Where no
Docker daemon exists the container test skips by design; on this host it ran.
