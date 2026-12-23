# Dirgha Science Spec v0.1 (P0)

> Historical P0 spec. Current shipped status (agent loop, Ed25519 receipts,
> interop) is tracked in README.md and docs/MILESTONES.md; where this document
> says "planned", later milestones may already have shipped it.

## 1. Task contract
A task is a directory:
- `task.md` — goal, rubric, editable files. Safe for agents to read.
- `evaluate.py` — **sealed evaluator**. Contract: `python evaluate.py <program_dir>`
  prints a JSON line containing `{"score": <float>}`; exit 0 = ran.
  Its sha256 is pinned in the run manifest *before* any agent sees the task
  (Karpathy immutable-eval pattern). Agents never modify it.
- `spec.json` — `{task_id, version, metric, direction: maximize|minimize,
  budgets: {tokens, usd, wallclock_s}, seeds: [int], policy_ref: str|null}`.
- `program_0/` — baseline program (conformance positive control).
- `broken_program/` — negative control: must fail (nonzero exit) or score worse.

Conformance: baseline runs and scores; broken fails or scores worse per direction.
A task whose evaluator cannot distinguish good from bad does not run.

## 2. Run envelope
`runs/<task_id>/<run_id>/` (Sakana v3-compatible naming):
- `manifest.json` — task_id/version, task/evaluator/spec hashes, agent, model,
  kit version, created_at.
- `events.jsonl` — append-only records `{seq, ts, type, payload, prev_hash, hash}`;
  hash = sha256(canonical JSON of record without `hash`). Genesis prev_hash =
  sha256(canonical manifest). Event types (P0): task_loaded, conformance_checked,
  sealed_evaluation, evidence_attached, budget.
- `receipt.json` — `{manifest_sha256, head_hash, last_seq, scheme, signature, issued_at}`.
  P0 scheme `hmac-sha256-dev` (key file or `SCIENCE_KIT_KEY` env); `unsigned-dev`
  when no key. Ed25519 planned pre-release; scheme field makes migration explicit.
- `attempts/`, `evidence/`, `paper/` — phase artifacts.

## 3. Verify (offline, no trust in runner)
`verify_run` recomputes: manifest hash vs receipt; event sequence continuity;
prev_hash chain; per-record hashes; chain head + last_seq vs receipt; HMAC or
Ed25519 signature when a key is supplied. With `task_dir`, it re-hashes
`task.md`, `evaluate.py`, and canonical `spec.json` exactly as `load_task`
pins them and compares against manifest pins. It re-hashes every
`evidence_attached` file whose event records `sha256` + `bytes` (missing,
swapped, truncated, or reordered files fail). Reports include `seal` and
`evidence` status fields (`unchecked` | `verified` | `failed`); pre-digest runs
report `unchecked`. Any mismatch → nonzero exit with named errors. No network.

### 3.1 Canonical receipt + trust store
`dirgha_science.receipts` defines `dirgha.receipt/v1` (schema in
`dirgha_science/schema/receipt.schema.json`) and one offline verifier for
canonical, core, Labs, and ContextDesk receipts. A canonical receipt carries
`schema`, `kind`, `key_id`, `algorithm`, `payload`, `payload_sha256`,
`issued_at`, `nonce`, and `signature`; no public key is embedded. The trust
store (`dirgha_science/trust_store.py`, schema
`dirgha_science/schema/trust-store.schema.json`) resolves `key_id` to a raw
Ed25519 public key and records revocation, which fails verification with
`key_revoked`. The ingest profile (`verify_for_ingest` / `profile="ingest"`)
requires an Ed25519 signature from an active trusted key and rejects
HMAC-only and unsigned/chain-only receipts. Frozen vectors live in
`tests/fixtures/receipts/vectors.json`.

## 4. Evidence pack (VeriQ schema)
Required: `task_id`; `classical_baseline {method, score, hardware, seeds[], wallclock_s}`;
`resources {logical_qubits, t_count, ...}`; `physical {architecture, qec_code, ...}`;
`assumptions[]` each `{name, value, source, sensitivity:[lo,hi]}` — unsourced constants fail;
`limitations[]` non-empty — packs must state where the claim fails;
`claims[]` each `{text, evidence_refs[]}` citing pack sections. Validation is structural:
completeness for third-party checking, not truth.

## 5. CLI
`init <dir> --task-id` scaffold · `conformance <task>` · `run <task> --out --agent --model
--key-file` (P0: sealed baseline evaluation, agent-less budget zeros recorded honestly) ·
`verify <run> [--key-file]` · `pack <input.json> --into <run>|--task-dir` · `paper <run>`
(claims + limitations stub; every claim must carry evidence refs).

## 6. Interop & security
Adopted: Sakana v3 phase/envelope naming; Meta hidden-scoring discipline (evaluator sealed);
MLGym per-instance cost limits (later as Lokahi policy). Evaluators execute local code —
trusted tasks only until sandbox/policy gates land (P2). No network in verify.
