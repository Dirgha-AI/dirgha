import json, sqlite3, sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "src"))

from dag_ctl import db, imports, leases, queue, sandbox  # noqa: E402
from dag_ctl.db import DagError  # noqa: E402

REPO = "00000000-0000-4000-8000-000000000001"
IMAGE = "a" * 64
POLICY = {
    "schema": "dirgha.sandbox-policy/v1", "policy_version": "gpu-test-1", "image_sha256": IMAGE,
    "rootfs": {"read_only": True, "source": "pinned-image"},
    "mounts": [{"type": "cow", "target": "/work/gpu", "writable": True}],
    "credentials": {"host_credentials": "stripped", "docker_socket": False, "env": [], "private_did": "ephemeral"},
    "network": {"egress": "deny", "allowlist": []},
}
A100_40 = {"gpu": "a100", "gpu_count": 1, "vram_gb": 40, "capabilities": ["bf16", "cuda"]}


def node_doc(node_id, labels=None, path=None):
    doc = {
        "id": node_id, "title": node_id, "kind": "build", "inputs": {}, "outputs": {}, "depends_on": [],
        "lease_scope_paths": [{"repo_id": REPO, "path": path or f"gpu/{node_id}/"}], "owner_kind": "crew",
        "priority": "P1", "wave": "A", "state": "queued", "expected_outputs": ["diff"],
        "execution": {"image_sha256": IMAGE, "argv": ["train"], "egress_allowlist": []},
    }
    if labels is not None:
        doc["labels"] = labels
    return doc


@pytest.fixture()
def conn(tmp_path):
    state = tmp_path / "state"
    db.migrate(state)
    c = db.connect(state)
    sandbox.record_preflight(c, box_id="a100-box", filesystem=str(tmp_path), measured_free_bytes=16 * 1024 ** 3, ttl_s=3600)
    yield c
    c.close()


def claim(c, node_id, **kw):
    return leases.claim(
        c, owner_kind="crew", worker_id=kw.pop("worker", "w1"), claim_class="execution", node_id=node_id,
        box_id=kw.pop("box", "a100-box"), policy=POLICY, box_labels=kw.pop("box_labels", A100_40), **kw,
    )


def code_of(fn):
    with pytest.raises(DagError) as exc:
        fn()
    return exc.value.code


def test_import_persists_and_validates_node_gpu_labels(conn, tmp_path):
    f = tmp_path / "gpu.json"
    f.write_text(json.dumps(node_doc("gpu.node", {"gpu": "a100", "vram_gb": 40, "capabilities": ["cuda", "bf16"]})))
    added = imports.import_node(conn, node_doc("gpu.node", {"gpu": "a100", "vram_gb": 40, "capabilities": ["cuda", "bf16"]}), strict=True)
    assert added["node"]["labels"] == {"gpu": "a100", "gpu_count": 1, "vram_gb": 40, "capabilities": ["bf16", "cuda"]}
    shown = imports.show_node(conn, "gpu.node")
    assert shown["node"]["labels"]["gpu"] == "a100" and shown["node"]["labels"]["gpu_count"] == 1
    cpu = imports.import_node(conn, node_doc("cpu.node"), strict=True)
    assert cpu["node"]["labels"] == {}

    for bad in ({"gpu": "A100!"}, {"gpu": "a100", "gpu_count": 0}, {"gpu": "a100", "gpu_count": 9},
                {"gpu": "a100", "vram_gb": 0}, {"gpu": "a100", "capabilities": ["CUDA"]}, {"gpu": "a100", "tier": "gold"}):
        assert code_of(lambda bad=bad: imports.import_node(conn, node_doc("bad.node", bad), strict=True)) in ("validation_error", "invalid_labels")


def test_placement_refuses_a_box_that_does_not_match_the_gpu_labels(conn):
    imports.import_node(conn, node_doc("gpu.node", A100_40), strict=True)
    assert code_of(lambda: claim(conn, "gpu.node", box_labels=None)) == "gpu_label_missing"
    assert code_of(lambda: claim(conn, "gpu.node", box_labels={**A100_40, "gpu": "l4"})) == "gpu_label_mismatch"
    assert code_of(lambda: claim(conn, "gpu.node", box_labels={**A100_40, "vram_gb": 24})) == "vram_insufficient"
    assert code_of(lambda: claim(conn, "gpu.node", box_labels={**A100_40, "capabilities": ["cuda"]})) == "capability_missing"


def test_gang_acquisition_is_all_or_nothing(conn):
    imports.import_node(conn, node_doc("gang.node", {**A100_40, "gpu_count": 2}), strict=True)
    assert code_of(lambda: claim(conn, "gang.node", box_labels={**A100_40, "gpu_count": 1})) == "gpu_gang_unavailable"
    lease = claim(conn, "gang.node", box_labels={**A100_40, "gpu_count": 2})
    assert lease["gpu"] == {"gpu_type": "a100", "gpu_count": 2, "vram_gb": 40}


def test_one_gpu_lease_at_a_time_until_release(conn):
    imports.import_node(conn, node_doc("gpu.one", A100_40, path="gpu/a/"), strict=True)
    imports.import_node(conn, node_doc("gpu.two", A100_40, path="gpu/b/"), strict=True)
    first = claim(conn, "gpu.one")
    assert first["gpu"] == {"gpu_type": "a100", "gpu_count": 1, "vram_gb": 40}
    rows = [dict(r) for r in conn.execute("SELECT * FROM gpu_leases").fetchall()]
    assert rows == [{"lease_id": first["lease_id"], "node_id": "gpu.one", "box_id": "a100-box", "gpu_type": "a100", "gpu_count": 1, "vram_gb": 40, "status": "active", "created_at_ms": first["acquired_at_ms"], "released_at_ms": None}]
    assert code_of(lambda: claim(conn, "gpu.two", worker="w2")) == "gpu_lease_busy"
    assert imports.show_node(conn, "gpu.two")["node"]["state"] == "queued"

    queue.release_claim(conn, first["lease_id"], fence_token=first["fence_token"], node_state="review")
    stored = conn.execute("SELECT status, released_at_ms FROM gpu_leases WHERE lease_id=?", (first["lease_id"],)).fetchone()
    assert stored["status"] == "released" and stored["released_at_ms"] is not None
    second = claim(conn, "gpu.two", worker="w2")
    assert second["gpu"]["gpu_type"] == "a100"


def test_an_expired_lease_frees_the_gpu_for_the_next_claim(conn):
    imports.import_node(conn, node_doc("gpu.one", A100_40, path="gpu/a/"), strict=True)
    imports.import_node(conn, node_doc("gpu.two", A100_40, path="gpu/b/"), strict=True)
    first = claim(conn, "gpu.one", ttl_s=1)
    conn.execute("UPDATE leases SET acquired_at_ms=0, heartbeat_at_ms=0, expires_at_ms=1 WHERE lease_id=?", (first["lease_id"],))
    conn.execute("UPDATE gpu_leases SET created_at_ms=0 WHERE lease_id=?", (first["lease_id"],))
    second = claim(conn, "gpu.two", worker="w2")
    expired = conn.execute("SELECT status, released_at_ms FROM gpu_leases WHERE lease_id=?", (first["lease_id"],)).fetchone()
    assert expired["status"] == "expired" and expired["released_at_ms"] is not None
    assert second["gpu"]["gpu_type"] == "a100"


def test_auto_selection_skips_gpu_nodes_the_box_cannot_place(conn):
    imports.import_node(conn, node_doc("gpu.node", A100_40, path="gpu/a/"), strict=True)
    imports.import_node(conn, node_doc("cpu.node", None, path="cpu/b/"), strict=True)
    picked = leases.claim(conn, owner_kind="crew", worker_id="w1", claim_class="execution", box_id="a100-box", policy=POLICY, box_labels={**A100_40, "gpu": "l4"})
    assert picked["node_id"] == "cpu.node" and "gpu" not in picked
