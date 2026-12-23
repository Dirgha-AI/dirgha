---
name: research-with-citations
description: Run a literature sweep through the Dirgha Science research verb, which fans out to Europe PMC, arXiv and OpenAlex, dedupes by identity, archives the text and verifies every quote, so an answer cites evidence instead of summarising search results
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

`dirgha science research` does **not** reach it. `dirgha science` in this repo is
a launcher for the vendored science-kit snapshot, which carries no `labs/`
directory and no `research` verb; its own help lists init, conformance, run,
verify, pack, paper, import-robin and problems. Run the Python verb from a
`dirgha_science` install, and say so if a caller expects the launcher to work.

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

There is no `--key-file` on `research`. Signing belongs to `dirgha-science run`
and `dirgha-science verify`; `verify <run-dir>` takes `--key-file`,
`--pub-key-file`, `--trust-store`, `--key-id` and `--allow-untrusted` to check an
envelope that `run` wrote. A research run writes `run.json` and is not sealed by
that path, so do not describe a research run as a signed receipt.

## Exit codes: branch on them, never parse the prose

| Code | Meaning | What to do |
|---|---|---|
| 0 | synthesised, every citation verified, map matches the core schema | the sweep is verified; quote from it |
| 1 | bad input: blank question, unreadable or invalid `--synthesis-json`, both synthesis sources, unknown connector, negative `--max-results` | fix the invocation; nothing was collected |
| 2 | `awaiting_synthesis`: sources archived, no synthesizer ran | take `prompt.md` to a model, then re-run with `--synthesis-json` |
| 3 | `synthesis_failed`, unresolved citations after verification, or a map that fails the core schema | report the failure; a retry is a new attempt, not a pass |

The verb prints one JSON document on stdout with `status`, `collection`,
`summary`, `verify_report`, `schema_errors` and `exit_code`, plus
`evidence_map_path` once a map exists. Connector failures are also written to
stderr as `connector <name> failed: <error>`.

## Two-phase run

```bash
dirgha-science research "does sleep restriction raise insulin resistance?" \
  --subquestion "sleep restriction insulin sensitivity trial" \
  --connector europepmc --connector arxiv --connector openalex \
  --out runs/research/sleep
# exit 2, status awaiting_synthesis, prompt.md holds the exact prompt

dirgha-science research "does sleep restriction raise insulin resistance?" \
  --synthesis-json runs/research/sleep/answer.json --out runs/research/sleep
# exit 0 when every quote in the answer verifies against the archived text
```

Read a run before quoting it:

```bash
jq '{status, exit_code, summary, errors: .collection.errors,
     excluded: .collection.excluded}' runs/research/sleep/run.json
jq '{passed, evidence_items_in, kept, corrected, dropped, unresolved_after}' \
  runs/research/sleep/verify-report.json
```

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
7. **Two guarantees are not on the released verb, so do not promise them.** An
   `unconverged-sweep` refusal, which withholds a sweep that never converged, and
   a signed receipt binding a research run to its artifacts, both exist on open
   branches in the science repository and neither is merged to its default
   branch. Check the installed version before describing either as available.

## Artifacts in `--out`

- `run.json` - question, subquestions, connectors, `collection` (queries,
  returned, unique, duplicates_collapsed, errors, excluded), `status`, archived
  sources with their text hashes, the evidence map, the verify report,
  `summary`, `schema_errors` and written output paths.
- `prompt.md` - byte for byte the prompt a synthesizer would have been given,
  written even when synthesis is deferred.
- `evidence-map.json`, `verify-report.json` - only once synthesis happened.

## Rules for the answer you write

1. Cite the paper and its locator, not the run: a run is a sweep, a source is
   evidence.
2. Quote only items the report lists as kept, and place a corrected item where
   the run corrected it.
3. State what the sweep missed: connector errors, `dropped`, `unresolved_after`.
4. Never present exit 2 or exit 3 as a finished research result, and never write
   the word verified for a sweep whose report did not pass.
5. A deck, policy or filing claim carries what the primary source says, not what
   a synthesis summary says about it.
