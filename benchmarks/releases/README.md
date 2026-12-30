# Benchmark releases

Immutable, dated snapshots of the citable benchmark set, one pair per stable
release tag: `<tag>.json` (schema `dirgha.benchmark-release/1`) and `<tag>.md`
(human snapshot). `index.json` is the append-only audit log; `release-manifest.json`
at the repository root points at the latest stable report.

- Written only by `scripts/benchmark-release.mjs` from a citable set
  (`dirgha.citable-set/1`) during release promotion.
- An existing `<tag>.json` or `<tag>.md` is never overwritten with different
  content; a correction ships as a new tag with a dated advisory.
- Every report is self-attested, not an independent audit. Figures carry their
  corpus, configuration, command, date, engine and record link.
- Marketing copy, README and `llms.txt` link to the latest report instead of
  embedding volatile numbers.

## Commands

```bash
node scripts/benchmark-release.mjs --tag vX.Y.Z --preflight
node scripts/benchmark-release.mjs --tag vX.Y.Z --dry-run
node scripts/benchmark-release.mjs --tag vX.Y.Z --sign
node scripts/benchmark-release.mjs --check
```

`--sign` uses keyless Sigstore (`cosign sign-blob --yes`) and writes
`<tag>.json.sig` / `<tag>.json.pem` and `<tag>.md.sig` / `<tag>.md.pem` next to
the report; `--dry-run` never signs and is not publishable.
