# Desktop Science inspector — design (M2, post-merge)

Status: DESIGN DRAFT. Implementation lands in the Dirgha desktop app
(`desktop/`) after the M29 monorepo merge; standalone fallback is
`science-kit inspect` CLI output + MCP `science_inspect` tool (shipped).

## Views
1. **Runs list** — task_id, run_id, agent/model, best score vs baseline,
   receipt scheme + head (short), verified badge (chain result, live).
2. **Envelope browser** — manifest (hashes, budgets), events.jsonl timeline
   rendered as phase list (task_loaded → conformance → attempts →
   ablations → posthoc → budget), attempts with per-step scores.
3. **Evidence viewer** — solver-result.json, ablations.json, posthoc.json,
   external evidence pack (VeriQ) rendered with assumptions/limitations;
   claims list each linking to their evidence refs.
4. **Verify action** — button runs offline verification against a configured
   Ed25519 trust root (never a pubkey inside the run dir) and re-hashes pinned
   evidence files; result dialog shows named errors verbatim and `seal` /
   `evidence` status, never a bare pass/fail colour.

## Design assets
Reuse private dirgha_science_v1 Liquid Reader/Carbon system (salvage
components; mock data replaced by real envelope JSON). No new UI stack:
existing Tauri+React desktop app, new `science` route only.

## Data contract
Read-only over `runs/<task>/<run_id>/` dirs via the existing control-plane
artifacts surface (post-merge) or local folder picker (standalone).
The inspector never writes envelopes; runs are produced by CLI/MCP only.
