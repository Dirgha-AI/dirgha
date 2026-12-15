# @dirgha/receipt-conformance

An **acceptance wrapper** around a third party's receipt conformance harness. It
verifies that the harness we obtained is the one we expected, runs it, and turns
the result into an exit code CI can gate on.

**This is a wrapper, not a verifier.** It checks no receipt itself. The vectors
and the verifier are `draft-gruszka-audit-decision-receipts-12`'s own — a Go
verifier written from the draft using the standard library only, deliberately
sharing no code with `proofbundle`, plus `run_vectors.py`, which drives it.

> Why this exists: our own tests can never be the acceptance criterion for a
> format we did not write. Someone else's published test vectors are. This
> package is how we make them ours to *run*, without owning them. See
> `research/dirgha-simulation-lab/40-receipt-standard-gap-analysis.md`.

## What it runs

| | |
| :--- | :--- |
| Test vectors | **617**, from `draft-gruszka-audit-decision-receipts-12` |
| Verifier | Go, standard library only, built locally |
| Runner | `run_vectors.py` (Python standard library only) |
| Network | **none — it runs offline.** Go is built with `GOPROXY=off`; Python does no I/O beyond the local tree. |
| Recorded result | **617 of 617** vectors meet their expected result; **617 of 617** verifier outputs are **byte-equal** to the recorded output |

## Where the harness lives

- Tarball: `research/reference/draft-gruszka-audit-decision-receipts-12-test-vectors.tar.gz`
  - **SHA-256 `baedffe6afc20c48ee8430ba57e76e73ac0d904cfde4a74ed416c979160c64d0`**
- Extracted tree: `research/reference/gruszka-vectors/draft-gruszka-audit-decision-receipts-12-test-vectors/`

`check.mjs` verifies the tarball's SHA-256 against the value above **before**
running anything. If the hash does not match it refuses to run (exit 1). If the
extracted tree is missing it extracts it from the tarball into `.work/` first.

## Run it

```sh
cd packages/receipt-conformance

# verify the tarball, build the verifier if needed, run the 617 vectors, gate
node check.mjs
# or
npm run check          # same thing
```

> The full suite takes a few minutes. It is not a fast unit test; run it in CI or
> before a release, not on every save.

### Flags

| Flag | Effect |
| :--- | :--- |
| `--rebuild` | Force a rebuild of the Go verifier even if one is cached in `.build/`. |
| `--keep-going` | Continue even if the tarball SHA-256 is unexpected (for inspecting a new drop). |

### Environment overrides

| Variable | Effect |
| :--- | :--- |
| `GRUSZKA_TARBALL` | Path to the `.tar.gz` (default: the workspace path above). |
| `GRUSZKA_DIR` | Path to an already-extracted vectors tree. |
| `PYTHON` | A Python 3 interpreter to use (default: auto-detect `py -3`, the uv 3.12.6, `python`, `python3`). |

## Exit codes

| Code | Meaning |
| :--- | :--- |
| `0` | **PASS** — 617/617 vectors met their expected result *and* 617/617 outputs were byte-equal. |
| `1` | Tarball SHA-256 mismatch (refused to run). |
| `2` | Tarball or vectors tree not found. |
| `3` | `go` or a Python 3 interpreter not found, or extraction failed. |
| `4` | The Go verifier failed to build. |
| `5` | `run_vectors.py` reported fewer than 617 accepted vectors, exited non-zero, or its summary was missing/unparseable. |
| `6` | Vectors passed, but the verifier output is no longer byte-equal to the recorded output. |

Codes `5` and `6` are the two that matter for a producer: they are what fires when
our receipts stop being accepted, or when a verifier change moves an output.

## Running it in CI

Pin the toolchain, then gate on the exit code. The build itself is offline, so the
job needs no network once the repository is checked out.

**GitHub Actions**

```yaml
- name: Receipt conformance (617 vectors, draft-gruszka-12)
  run: node packages/receipt-conformance/check.mjs
```

```yaml
# Node comes from the runner; add Go and Python explicitly:
- uses: actions/setup-go@v5
  with:
    go-version: '1.24'          # match verifier/BUILD.txt if you pin the binary hash
- uses: actions/setup-python@v5
  with:
    python-version: '3.13'
- name: Receipt conformance
  run: node packages/receipt-conformance/check.mjs
```

**Gitea Actions** — same, using the `gitea` runner's `setup-go` / `setup-python`
equivalents, or a `golang:1.24` container with Python added.

**A pinned, offline runner** (this machine's pattern):

```powershell
# Go 1.25.5 and Python 3.13 are already installed; nothing is fetched.
node packages/receipt-conformance/check.mjs
if ($LASTEXITCODE -ne 0) { throw "receipt conformance failed" }
```

### A note on byte-equality

The package README says other Go toolchains *may* produce different binary hashes
or output. On this machine, Go 1.25.5 reproduces the recorded output exactly
(617/617 byte-equal). If you run CI on a different toolchain and only exit code
`6` fires, the vectors still passed — the toolchain's output formatting drifted.
Pin the toolchain from `verifier/BUILD.txt` if you need reproducibility rather
than just acceptance.

## What this is *not*

- It is **not** a reimplementation of the verifier. Do not add receipt-checking
  logic here; fix it upstream or file it against the draft.
- It does **not** modify the vectors. The tree under `research/reference/` is
  third-party material, kept byte-for-byte as obtained.
- It does **not** verify our own producer. Turning *our* receipts into the
  draft's predicate is a separate job; this package is the acceptance criterion
  that job is measured against.

## Licence

Apache-2.0, matching the rest of the Dirgha workspace. The vectors and verifier
are third-party material; see the workspace `NOTICE` and the package's own
`README.md` / `LICENSE`-equivalent notices.
