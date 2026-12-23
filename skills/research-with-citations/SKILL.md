---
name: research-with-citations
description: Run a literature sweep through the Dirgha Science research verb, which fans out to Europe PMC, arXiv and OpenAlex, dedupes by identity, archives the text, verifies every quote and can sign the run, so an answer cites evidence instead of summarising search results
version: 1.0.0
platforms: [cli, daemon, gateway, acp]
triggers:
  keywords: [deep research, literature review, research with citations, citation verification, evidence map, awaiting_synthesis, europe pmc, arxiv, openalex, systematic sweep]
---

# Research with citations

Use this skill when a task needs a literature sweep whose claims can be checked
afterwards: a question that should come back with sources, verbatim quotes and a
per-quote verdict, rather than a summary a reader has to trust.

The verb does the collection, dedupe, archiving and verification. It does not do
the thinking: it hands a synthesizer a prompt and then checks what came back.

## Where the verb lives

The verb is `research` in the Dirgha Science CLI: `dirgha-science research`, or
`python -m dirgha_science.cli research` from a checkout. It is implemented by
`research_cli.py` driving the deep-research loop in the science package's `labs/`.

`dirgha science` is a launcher that prefers an installed `dirgha_science` engine
and falls back to the vendored snapshot at `f4d7a9a0` when none is installed.
That snapshot carries the `research` verb (science#11) but predates science#12
(signed receipt), science#13 (retraction awareness), science#14 (convergence
block) and science#15 (verified metering): a snapshot-backed run has no
`--key-file`, no `manifest.json` or `receipt.json`, no retraction dropping and
no convergence block. Install the engine from the science repository, or run
`dirgha-science` from a checkout, when the run needs the full interface.

## Flow

```text
question + subquestions
  -> fan out to connectors (Europe PMC / arXiv / OpenAlex)
  -> identity dedupe (sha256 over DOI, else title + year + first author)
  -> drop retracted and paratext sources, record the exclusion
  -> archive the text by sha256, keep provenance
  -> build the citation prompt
  -> synthesise now (--synthesis-json / --synth-cmd) or defer
  -> verify every quote against the archived text
  -> check the map against the core schema
  -> pin every artifact in manifest.json; sign it into receipt.json with --key-file
```

## Flags

| Flag | Meaning |
|---|---|
| `"QUESTION"` | positional and required; a blank question exits 1 |
| `--connector NAME` | live connector, repeatable: `europepmc`, `arxiv`, `openalex`; omit for all three |
| `--subquestion TEXT` | search this text instead of the question itself, repeatable |
| `--synthesis-json PATH` | use this file's JSON as the synthesizer output |
| `--synth-cmd COMMAND` | run COMMAND with the prompt on stdin, read raw JSON from stdout |
| `--out DIR` | artifact directory, default `runs/research` |
| `--max-results N` | results per connector per subquestion, default 5 |
| `--mailto ADDRESS` | contact address for the OpenAlex polite pool |
| `--connector-timeout SECONDS` | per-request timeout for live connectors, default 30 |
| `--synth-timeout SECONDS` | wall-clock limit for `--synth-cmd`, default 300 |
| `--key-file PATH` | Ed25519 private key (PEM or 32 raw bytes): pin every artifact in `manifest.json` and sign it into `receipt.json` |

An unreadable or unusable `--key-file` exits 1 before anything is collected.

## Exit codes: branch on them, never parse the prose

| Code | Meaning | What to do |
|---|---|---|
| 0 | synthesised, every citation verified, map matches the core schema | the sweep is verified; quote from it |
| 1 | bad input: blank question, unreadable or invalid `--synthesis-json`, both synthesis sources, unknown connector, negative `--max-results`, unreadable or unusable `--key-file` | fix the invocation; nothing was collected |
| 2 | `awaiting_synthesis`: sources archived, no synthesizer ran | take `prompt.md` to a model, then re-run with `--synthesis-json` |
| 3 | `synthesis_failed`, unresolved citations after verification, or a map that fails the core schema | report the failure; a retry is a new attempt, not a pass |

The verb prints one JSON document on stdout with `status`, `collection`,
`summary`, `verify_report`, `schema_errors` and `exit_code`, plus
`evidence_map_path`, `manifest` and `receipt` once those files exist. Connector
failures are written to stderr as `connector <name> failed: <error>`; an
unsigned run prints `UNSIGNED` on stderr and carries a `manifest_note`.

## Two-phase run

```bash
dirgha-science research "does sleep restriction raise insulin resistance?" \
  --subquestion "sleep restriction insulin sensitivity trial" \
  --connector europepmc --connector arxiv --connector openalex \
  --out runs/research/sleep
# exit 2, status awaiting_synthesis, prompt.md holds the exact prompt

dirgha-science research "does sleep restriction raise insulin resistance?" \
  --synthesis-json runs/research/sleep/answer.json --out runs/research/sleep \
  --key-file key.bin
# exit 0 when every quote in the answer verifies against the archived text;
# manifest.json pins the artifacts and receipt.json carries the signature
```

Read a run before quoting it:

```bash
jq '{status, exit_code, summary, errors: .collection.errors,
     excluded: .collection.excluded}' runs/research/sleep/run.json
jq '{passed, evidence_items_in, kept, corrected, dropped, unresolved_after}' \
  runs/research/sleep/verify-report.json
```

## Signing and verification

`--key-file` makes the run tamper-evident. The verb writes `manifest.json`
(`kind: dirgha-science/research-run`, `run_id`, `status`, and every artifact
pinned by its sha256 and byte count) and signs it into `receipt.json` with the
shared Ed25519 writer in `labs/receipts.py` (canonical JSON, sorted keys, base64
signature and public key; there is no second signing format).

```bash
dirgha-science verify runs/research/sleep --key-file key.bin     # 0 intact, 1 tampered
dirgha-science verify runs/research/sleep --pub-key-file key.pub
```

A run is intact only when three things agree: `manifest.json` is the payload
that was signed, the signature verifies under the key you supply, and every
pinned artifact still hashes to its pinned digest. `verify` names which broke:
`manifest mismatch`, `wrong key: ...`, `signature invalid`, `missing artifact`,
`size mismatch`, `sha256 mismatch: ...`. The embedded public key is never
trusted on its own: without `--key-file` or `--pub-key-file` verification fails
with `no verification key`.

Without `--key-file` the run stays unsigned: `manifest.json` is still written
(digests only), no `receipt.json` appears, and the verb prints `UNSIGNED` on
stderr. An unsigned run verifies as `missing receipt.json` rather than passing.

## What the run will not claim, and what you may not claim either

1. **A quote is verified only where the evidence map says so.**
   `verify-report.json` carries `passed`, `kept`, `corrected`, `dropped` and
   `unresolved_after`. An invented quote is removed from the map rather than
   flagged beside it, so `dropped > 0` means the synthesizer produced a citation
   the archived text does not contain. Only `passed` licenses the word verified.
2. **A retracted source is dropped at ingest and named in `collection.excluded`.**
   Each entry carries the url, title, doi, `reason` and the connectors that
   returned it. It never enters the corpus, so no quote of it can verify; a
   synthesizer working from an older prompt gets
   `record is withheld at ingest: retracted (...)` instead of a bare
   `does not resolve`.
3. **A correction is flagged, not dropped.** The notice rides on the archived
   source as `correction`, appears in the prompt header and in `run.json`, and a
   claim drawn from that record has to be qualified. Never present amended work
   as untouched, and never silently discard it either.
4. **A connector that fails is recorded, not retried.** `collection.errors` holds
   `{connector, error, status}` and the fan-out continues. A sweep that lost a
   connector read less of the literature: name the connector, and do not call the
   sweep complete.
5. **Dedupe is identity-based, not text-based.** Two hits are one work when the
   DOI matches, else lowercased title + year + first author compared as the
   connector reported them. `"Lovelace A"` and `"Ada Lovelace"` stay two records,
   so a duplicate can survive as two rows; `duplicates_collapsed` counts what
   merged.
6. **Abstracts only.** One request per connector per subquestion, capped by
   `--max-results`, no full text, no pagination, no retry or backoff on a 429. A
   sweep that returns nothing is a thin question, not an empty literature.
7. **An unsigned run is not tamper-evident.** `manifest.json` without
   `receipt.json` pins digests but proves nothing against a rewrite: a later
   machine cannot tell the digests from a rewritten copy, and `verify` reports
   `missing receipt.json`. Only a run signed with `--key-file` and checked with
   `verify` may be called signed or tamper-evident.
8. **An unconverged sweep is refused, not scored.** The `run` verb's sealed
   evaluator may report a convergence block (`converged`, `criterion`,
   `iterations`, `residual`). `converged: false` is a refusal: the number is
   dropped, `refusal_reason` is `unconverged-sweep` (or
   `convergence-block-invalid` for a malformed block), `dirgha-science run`
   records `evaluator_refused` and exits 3, and the run manifest declares
   `run_schema: dirgha.science.run/v2`. The `research` verb has no convergence
   block; do not attribute that refusal to a research sweep.

## Artifacts in `--out`

- `run.json` - question, subquestions, connectors, `collection` (queries,
  returned, unique, duplicates_collapsed, errors, excluded), `status`, archived
  sources with their text hashes, the evidence map, the verify report,
  `summary`, `schema_errors` and written output paths.
- `prompt.md` - byte for byte the prompt a synthesizer would have been given,
  written even when synthesis is deferred.
- `evidence-map.json`, `verify-report.json` - only once synthesis happened.
- `manifest.json` - always written last, after every artifact exists; pins each
  artifact by sha256 and byte count.
- `receipt.json` - only with `--key-file`; the signed manifest.

## Rules for the answer you write

1. Cite the paper and its locator, not the run: a run is a sweep, a source is
   evidence.
2. Quote only items the report lists as kept, and place a corrected item where
   the run corrected it.
3. State what the sweep missed: connector errors, `dropped`, `unresolved_after`.
4. Never present exit 2 or exit 3 as a finished research result, and never write
   the word verified for a sweep whose report did not pass.
5. Before calling a run signed or tamper-evident, run `dirgha-science verify`
   and read its exit code; an unsigned run is not.
6. A deck, policy or filing claim carries what the primary source says, not what
   a synthesis summary says about it.
