# Dirgha Lab package extraction

`scripts/lab-extract.mjs` stages one Lab package as a standalone directory: it
copies the code surface, rewrites monorepo-relative imports, writes a standalone
manifest and typechecks the result on request. It is staging tooling only. It
never creates a git repository, never pushes and never publishes.

## Extraction model

For `--package lab-X --out <dir>` the extractor:

1. Refuses unknown packages (only `lab-contracts`, `lab-runtime`, `lab-drivers`
   and `lab-conformance` are extractable) and refuses any `--out` inside the
   repository, or any `--out` that contains the repository.
2. Copies `src/`, `tests/`, `README.md` (when present) and a normalized
   `tsconfig.json` into `<dir>`.
3. Rewrites every `../../lab-Y/src/...` import to `@dirgha/lab-Y`. Each rewrite
   is recorded as `{ package, file, from, to }`. Subpath imports collapse to the
   package entry point, so `src/index.ts` is the published surface.
4. Writes `package.json` with `name` `@dirgha/lab-X`, the source version,
   `license` Apache-2.0, `type` module, `main`/`types` at `dist/index.js` /
   `dist/index.d.ts`, and `typecheck`/`test` scripts. `private: true` keeps an
   accidental publish impossible until a human decides otherwise.
5. Writes a marker, `.dirgha-extract.json`. A non-empty `--out` is only reused
   when the marker names the same package; anything else is refused rather than
   overwritten. The source tree is never deleted or modified.

The generated `tsconfig.json` keeps the package's compiler options but
normalizes `include`/`exclude` to `src/**/*.ts` and `tests/**/*.ts` and removes
monorepo `rootDir`/`outDir` assumptions. With `--check` it adds `baseUrl` and
`paths` so `@dirgha/*` imports resolve to the staged package (with
`--with-dependencies`) or to the repository source (without it), and omits
`rootDir` because the checked program can span both trees.

`--with-dependencies` stages the transitive internal closure under
`<dir>/deps/<package>` and resolves dependencies as `file:` links
(`file:./deps/lab-contracts` from the target, `file:../lab-contracts` between
siblings), mirrored by `node_modules/@dirgha/*` directory links. Without it,
dependencies stay `@dirgha/*` imports and are reported as required externals.

`--check` links the repository's third-party `node_modules` entries (only
`@types` and packages actually imported, such as `vitest`) into the staged
directory, runs the repository's `tsc --noEmit`, and prints:

```json
{
  "ok": true,
  "package": "lab-conformance",
  "out": "D:\\Programs\\Cache\\temp\\dirgha-extract-check",
  "rewritten": [{ "package": "lab-conformance", "file": "./src/index.ts", "from": "../../lab-contracts/src/index.js", "to": "@dirgha/lab-contracts" }],
  "externals": ["lab-contracts", "lab-drivers", "lab-evidence"],
  "errors": []
}
```

Output is deterministic: rewrite records and externals are sorted, and nothing
depends on a clock. Exit codes are `0` for success, `1` for a failed check and
`2` for usage or refusal errors.

## Dependency graph

Internal imports found in `src/` and `tests/`:

| Package | Direct internal imports | `--with-dependencies` closure |
|---|---|---|
| `lab-contracts` | none | none |
| `lab-runtime` | `lab-contracts` | `lab-contracts` |
| `lab-drivers` | `lab-contracts` | `lab-contracts` |
| `lab-conformance` | `lab-contracts`, `lab-drivers`, `lab-evidence` | `lab-contracts`, `lab-drivers`, `lab-evidence` |

`lab-evidence` is not directly extractable yet, but is staged when it is a
dependency; it imports `lab-contracts`. The graph is acyclic.

## Commands

```bash
# Stage only, default --out under D:\Programs\Cache\temp\dirgha-extract\<package>
node scripts/lab-extract.mjs --package lab-runtime

# Stage and typecheck, reporting externals instead of staging them
node scripts/lab-extract.mjs --package lab-conformance --out D:\Programs\Cache\temp\dirgha-extract-check --check

# Stage the dependency closure as sibling packages and typecheck everything
node scripts/lab-extract.mjs --package lab-conformance --out D:\Programs\Cache\temp\dirgha-extract-deps --check --with-dependencies
```

## Verified results

Verified 16 December 2026 on Windows with Node v24.12.0 and the repository's
TypeScript 5.9.3. `--check` commands used the repository `node_modules` through
directory links created in the staged directory; nothing was installed.

| Command | Result |
|---|---|
| `node scripts/lab-extract.mjs --package lab-conformance --out D:\Programs\Cache\temp\dirgha-extract-check --check` | `ok: true`, 4 rewrites, 3 externals, 0 errors |
| `node scripts/lab-extract.mjs --package lab-contracts --out D:\Programs\Cache\temp\dirgha-extract-lab-contracts --check` | `ok: true`, 0 rewrites, 0 externals |
| `node scripts/lab-extract.mjs --package lab-runtime --out D:\Programs\Cache\temp\dirgha-extract-lab-runtime --check` | `ok: true`, 2 rewrites, 1 external (`lab-contracts`) |
| `node scripts/lab-extract.mjs --package lab-drivers --out D:\Programs\Cache\temp\dirgha-extract-lab-drivers --check` | `ok: true`, 4 rewrites, 1 external (`lab-contracts`) |
| `node scripts/lab-extract.mjs --package lab-conformance --out D:\Programs\Cache\temp\dirgha-extract-with-deps --check --with-dependencies` | `ok: true`, 10 rewrites, 0 externals, 3 staged dependencies |
| `node scripts/lab-extract.mjs --package lab-runtime --out D:\Programs\Cache\temp\dirgha-extract-with-deps-runtime --check --with-dependencies` | `ok: true`, 2 rewrites, 0 externals |
| `node scripts/lab-extract.mjs --package lab-drivers --out D:\Programs\Cache\temp\dirgha-extract-with-deps-drivers --check --with-dependencies` | `ok: true`, 4 rewrites, 0 externals |
| `node scripts/lab-extract.mjs --package lab-contracts --out D:\Programs\Cache\temp\dirgha-extract-with-deps-contracts --check --with-dependencies` | `ok: true`, 0 rewrites, 0 externals |

Guard rails:

| Command | Result |
|---|---|
| `--package lab-sdk` | refused, exit 2: `unknown package` |
| `--out D:\Programs\Capy\workspace\worktrees\dirgha-lab-foundation\staged` | refused, exit 2: `refusing --out inside the repository` |
| `--out` pointing at a non-empty directory without the marker | refused, exit 2; existing user file was left untouched |
| Re-running the conformance acceptance command into the same `--out` | `ok: true`; the marker allows a deterministic restage |
| Two `--with-dependencies` extractions into different directories | byte-identical trees (`33` files compared by SHA-256) |

## Boundary

Extraction produces a staging directory, not a repository. Creating a
standalone repository, choosing its remote, and pushing or publishing it is
human-gated: the tool runs no git command, makes no network request and
installs nothing. `--out` must be outside the repository so a staged tree can
never be committed by accident.
