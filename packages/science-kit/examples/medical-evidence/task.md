# medical-evidence-mini

Build a cited evidence map for `dossier.json` (a fictional composite)
against `corpus.jsonl` (synthetic records). A program in `program_0/`
prints one JSON line: `{"evidence_map": {...}}` whose `evidence_items`
each carry `paper_id`, `record_id`, `section`, and a `quote` that must be
a verbatim span of the cited record.

Higher evidence score is better. The sealed evaluator scores citation
validity and quote fidelity: an item counts only if its identifiers
resolve to a corpus record **and** its quote appears verbatim in that
record (whitespace-normalised). Fabricated quotes and unresolvable ids
score zero for that item. `evaluate.py` is sealed: agents may read
`task.md` and program dirs, never modify the evaluator.

This is the Labs/Context Desk evidence contract in miniature — the same
citation discipline the whole-corpus pipeline enforces at scale
(see `dirgha_science/labs/contextdesk/`).
