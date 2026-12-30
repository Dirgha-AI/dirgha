import hashlib, io, sqlite3, sys
from contextlib import closing
from pathlib import Path
import pytest
ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))
from dag_ctl import checker, db, evidence, imports, queue, signals, streamer
from dag_ctl.db import DagError, session
ROOT_ID, NODE, HEAD, HEAD2 = "root-p1-03", "node.check", "a" * 40, "b" * 40
BASE, PATCH, TOOL, IMAGE, ATTEST = ["sha256:" + c * 64 for c in "12345"]
RUNNER_PRIV, RUNNER_PUB = evidence.generate_key()
CHECKER_PRIV, CHECKER_PUB = evidence.generate_key()
OTHER_PRIV, OTHER_PUB = evidence.generate_key()
MAKER_PRIV, MAKER_PUB = evidence.generate_key()
SIGNER_PRIV, SIGNER_PUB = evidence.generate_key()
def expect(code, fn, *args, **kw):
    with pytest.raises(DagError) as exc: fn(*args, **kw)
    assert exc.value.code == code, (exc.value.code, exc.value.message)
def fixture_meta(): return {"source_sha256": BASE, "expected_failing_before": "fails-before", "passing_after": "passes-after"}
def exec_key(head=HEAD):
    return evidence.execution_key_sha256(base_tree_sha256=BASE, head_git_commit=head, patch_sha256=PATCH, toolchain_sha256=TOOL, image_sha256=IMAGE, sandbox_attestation_sha256=ATTEST, command_sha256="sha256:" + evidence.canonical_sha256({"command": "ci-fast"}))
def seal(conn, kind, *, base=BASE, head=HEAD, result="pass", producer="did:key:runner", priv=RUNNER_PRIV, signer="runner-key", data=b"evidence-bytes", node_version=1):
    return evidence.seal_evidence(conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=node_version, attempt_id="attempt-runner", epoch=1, kind=kind, base_tree_sha256=base, head_git_commit=head, patch_sha256=PATCH, toolchain_sha256=TOOL, image_sha256=IMAGE, sandbox_attestation_sha256=ATTEST, command="ci-fast", producer_did=producer, stream=io.BytesIO(data), before_fixture=fixture_meta(), result=result, private_key=priv, signer_key_id=signer)
def run_sast(conn, runner, **kw):
    args = dict(root_dag_id=ROOT_ID, node_id="node.sast", node_version=1, attempt_id="attempt-sast", epoch=1, base_tree_sha256=BASE, head_git_commit=HEAD, patch_sha256=PATCH, toolchain_sha256=TOOL, image_sha256=IMAGE, sandbox_attestation_sha256=ATTEST, pinned_toolchain_sha256=TOOL, pinned_command="ci-fast", producer_did="did:key:runner", private_key=RUNNER_PRIV, signer_key_id="runner-key", before_fixture=fixture_meta())
    args.update(kw); return evidence.run_pinned_sast(conn, runner, **args)
def count(state, table):
    with closing(sqlite3.connect(str(state / "db"))) as c: return c.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
@pytest.fixture()
def state(tmp_path):
    d = tmp_path / "state"; assert db.migrate(d)["schema_version"] == 5; return d
def test_streaming_bounded_chunks_pages_backpressure_and_receipt_failure(state):
    data = b"A" * streamer.MAX_CHUNK_BYTES + b"B" * streamer.MAX_CHUNK_BYTES + b"C" * (512 * 1024)
    with session(state) as conn:
        out = streamer.store_stream(conn, io.BytesIO(data), root_dag_id=ROOT_ID)
        assert [c["bytes"] for c in out["chunks"]] == [1048576, 1048576, 524288] and out["chunk_count"] == 3
        assert out["content_sha256"] == "sha256:" + hashlib.sha256(data).hexdigest() and out["tier_uri"].startswith("tiered://private-durable/")
        assert streamer.read_stream(conn, out["chunks"], offset=1048574, length=4) == data[1048574:1048578] and streamer.read_stream(conn, out["chunks"], offset=len(data) - 4, length=4) == data[-4:]
        expect("invalid_chunk_size", lambda: list(streamer.iter_chunks(io.BytesIO(data), streamer.MAX_CHUNK_BYTES + 1)))
        expect("invalid_page", streamer.read_stream, conn, out["chunks"], offset=0, length=streamer.MAX_CHUNK_BYTES + 1)
        expect("spool_backpressure", streamer.store_stream, conn, io.BytesIO(data), root_dag_id=ROOT_ID, spool_limit=1024)
        def boom(_): raise RuntimeError("receipt sink down")
        expect("receipt_failed", streamer.store_stream, conn, io.BytesIO(b"new-bytes"), root_dag_id=ROOT_ID, receipt_cb=boom)
        assert count(state, "artifacts") == 3
def test_evidence_bundle_exact_head_three_kinds_and_maker_isolation(state):
    with session(state) as conn:
        keys = {"runner-key": RUNNER_PUB, "maker-key": MAKER_PUB}
        for kind in evidence.CHECKER_KINDS: seal(conn, kind, priv=RUNNER_PRIV)
        seal(conn, "other", priv=MAKER_PRIV, signer="maker-key", producer="did:key:maker", data=b"maker reasoning and transcript")
        seal(conn, "ci-fast", head=HEAD2, priv=RUNNER_PRIV, data=b"stale ci", node_version=2)
        ctx = checker.checker_context(conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=1, head_git_commit=HEAD, execution_key_sha256=exec_key(), signer_keys=keys, maker_did="did:key:maker", checker_did="did:key:checker")
        assert tuple(sorted(ctx.bundle["evidence"])) == ("arniko-sast", "ci-fast", "git-diff") and ctx.allowed_kinds == evidence.CHECKER_KINDS
        assert ctx.read("git-diff") == b"evidence-bytes" and "maker reasoning" not in repr(ctx.bundle); expect("evidence_not_granted", ctx.read, "other")
        expect("evidence_incomplete", checker.checker_context, conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=2, head_git_commit=HEAD2, execution_key_sha256=exec_key(HEAD2), signer_keys=keys)
        expect("wrong_head", evidence.grant_checker_bundle, conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=1, head_git_commit=HEAD2, execution_key_sha256=exec_key(HEAD2), signer_keys=keys)
        expect("invalid_evidence_signature", evidence.grant_checker_bundle, conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=1, head_git_commit=HEAD, execution_key_sha256=exec_key(), signer_keys={**keys, "runner-key": OTHER_PUB})
        expect("identity_collision", checker.checker_context, conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=1, head_git_commit=HEAD, execution_key_sha256=exec_key(), signer_keys=keys, maker_did="did:key:same", checker_did="did:key:same")
        expect("maker_evidence_contamination", checker.checker_context, conn, root_dag_id=ROOT_ID, node_id=NODE, node_version=1, head_git_commit=HEAD, execution_key_sha256=exec_key(), signer_keys=keys, maker_did="did:key:runner")
def test_review_verdicts_abstain_fail_closed_and_identity(state):
    with session(state) as conn:
        for kind in evidence.CHECKER_KINDS: seal(conn, kind, priv=RUNNER_PRIV)
        base = dict(root_dag_id=ROOT_ID, node_id=NODE, node_version=1, candidate_attempt_id="attempt-maker", checker_attempt_id="attempt-checker", maker_id="maker:1", reviewer_id="checker:1", maker_did="did:key:maker", reviewer_did="did:key:checker", head_git_commit=HEAD, execution_key_sha256=exec_key(), checker_private_key=CHECKER_PRIV, reviewer_public_key_hex=CHECKER_PUB, signer_keys={"runner-key": RUNNER_PUB})
        approved = checker.submit_review(conn, **base, verdict="approve", findings=[{"id": "F-1", "severity": "minor", "path": "src/x.py", "evidence_digest": BASE, "summary": "naming"}])
        assert approved["eligible"] is True and approved["disposition"] == "eligible" and checker.review_eligible(conn, approved["review"]["review_id"]) is True
        abstained = checker.submit_review(conn, **base, verdict="abstain", abstain_reason="fixture unavailable in this sandbox")
        assert abstained["eligible"] is False and abstained["disposition"] == "held" and checker.review_eligible(conn, abstained["review"]["review_id"]) is False
        expect("abstain_reason_required", checker.submit_review, conn, **base, verdict="abstain", abstain_reason="   ")
        assert checker.submit_review(conn, **base, verdict="reject")["eligible"] is False
        expect("blocking_findings", checker.submit_review, conn, **base, verdict="approve", findings=[{"id": "F-2", "severity": "blocker", "path": "src/y.py", "evidence_digest": BASE, "summary": "data loss"}])
        expect("identity_collision", checker.submit_review, conn, **{**base, "reviewer_did": "did:key:maker"}, verdict="approve"); expect("identity_collision", checker.submit_review, conn, **{**base, "reviewer_id": "maker:1"}, verdict="approve")
        expect("attempt_collision", checker.submit_review, conn, **{**base, "checker_attempt_id": "attempt-maker"}, verdict="approve"); expect("invalid_review_signature", checker.submit_review, conn, **{**base, "reviewer_public_key_hex": RUNNER_PUB}, verdict="approve")
        expect("wrong_head", checker.submit_review, conn, **{**base, "head_git_commit": HEAD2}, verdict="approve")
        for kind, res in (("git-diff", "pass"), ("ci-fast", "unknown"), ("arniko-sast", "pass")): seal(conn, kind, priv=RUNNER_PRIV, node_version=2, result=res)
        expect("ci_not_passing", checker.submit_review, conn, **{**base, "node_version": 2}, verdict="approve")
        assert run_sast(conn, lambda h, c: {"result": "pass", "toolchain_sha256": TOOL, "command": c, "output": b"clean"})["result"] == "pass"
        expect("sast_unknown", run_sast, conn, lambda h, c: {"result": "unknown", "toolchain_sha256": TOOL, "command": c, "output": b"?"})
        expect("sast_toolchain_mismatch", run_sast, conn, lambda h, c: {"result": "pass", "toolchain_sha256": TOOL, "command": c, "output": b"x"}, toolchain_sha256="sha256:" + "f" * 64)
        assert count(state, "reviews") == 3
def test_signed_signals_version_lease_policy_evidence_replay(state):
    with session(state) as conn:
        imports.import_node(conn, {"id": NODE, "title": "t", "kind": "review", "inputs": {}, "outputs": {}, "depends_on": [], "lease_scope_paths": [{"repo_id": "00000000-0000-4000-8000-000000000001", "path": "p/"}], "owner_kind": "crew", "priority": "P1", "wave": "A", "state": "queued", "expected_outputs": ["review"], "execution": None})
        queue.enqueue(conn, root_dag_id=ROOT_ID, node_id=NODE, queue_name="checker")
        claim = queue.claim_next(conn, root_dag_id=ROOT_ID, queue_name="checker", owner_kind="crew", worker_id="c1")
        ev = [seal(conn, kind, priv=RUNNER_PRIV) for kind in evidence.CHECKER_KINDS]; ev_base = seal(conn, "git-diff", base="sha256:" + "9" * 64)
        payload = {"head_git_commit": HEAD, "evidence_ids": [e["evidence_id"] for e in ev]}
        signals.register_issuer(conn, issuer="issuer:neon", public_key_hex=SIGNER_PUB, allowed_types=["authorize", "renew"], policy_version="policy-v1")
        signals.register_issuer(conn, issuer="issuer:renew", public_key_hex=RUNNER_PUB, allowed_types=["renew"], policy_version="policy-v1")
        fields = dict(root_dag_id=ROOT_ID, signal_type="approval", subject_type="node", subject_id=NODE, expected_subject_version=1, expected_lease_epoch=claim["fence_token"], expected_policy_version="policy-v1", issuer="issuer:neon", actor_identity="actor:salik", payload=payload, nonce="n1", expires_at_ms=db.now_ms(conn) + 60000)
        sig = signals.sign_signal(SIGNER_PRIV, **fields); applied = signals.submit_signal(conn, **fields, signature=sig, signer_keys={"runner-key": RUNNER_PUB})
        assert applied["disposition"] == "applied" and applied["signal_type"] == "authorize" and applied["receipt_seq"] >= 1
        expect("signal_replayed", signals.submit_signal, conn, **fields, signature=sig)
        def attempt(code, *, sign=None, keys=None, **over):
            f = {**fields, **over}; s = sign if sign is not None else signals.sign_signal(SIGNER_PRIV, **f)
            expect(code, signals.submit_signal, conn, **f, signature=s, signer_keys=keys or {"runner-key": RUNNER_PUB})
            c = sqlite3.connect(str(state / "db")); c.row_factory = sqlite3.Row; row = c.execute("SELECT disposition, disposition_reason FROM durable_signals WHERE root_dag_id=? AND nonce=?", (ROOT_ID, f["nonce"])).fetchone(); c.close()
            assert row["disposition"] == "rejected" and row["disposition_reason"] == code
        attempt("signal_expired", nonce="n-exp", expires_at_ms=1); attempt("stale_signal_version", nonce="n-ver", expected_subject_version=0)
        attempt("lease_epoch_required", nonce="n-nolease", expected_lease_epoch=None); attempt("stale_lease_epoch", nonce="n-lease", expected_lease_epoch=99); attempt("policy_mismatch", nonce="n-pol", expected_policy_version="policy-v0")
        attempt("signal_evidence_mismatch", nonce="n-ev", payload={**payload, "head_git_commit": HEAD2}); attempt("signal_evidence_mismatch", nonce="n-ev2", payload={**payload, "evidence_ids": payload["evidence_ids"][:2]})
        attempt("signal_evidence_mismatch", nonce="n-evkey", keys={"runner-key": OTHER_PUB}); attempt("signal_evidence_mismatch", nonce="n-evbase", payload={**payload, "evidence_ids": [ev_base["evidence_id"], payload["evidence_ids"][1], payload["evidence_ids"][2]]})
        attempt("unknown_issuer", nonce="n-unk", issuer="issuer:ghost")
        attempt("issuer_not_allowed", nonce="n-type", issuer="issuer:renew", sign=signals.sign_signal(RUNNER_PRIV, **{**fields, "issuer": "issuer:renew", "nonce": "n-type"}))
        attempt("invalid_signal_signature", nonce="n-sig", sign=signals.sign_signal(OTHER_PRIV, **{**fields, "nonce": "n-sig"}))
