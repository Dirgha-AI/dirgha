import hashlib, json, re
from dataclasses import dataclass
from pathlib import Path

from jsonschema import Draft202012Validator

from . import paths
from .db import fail

SCHEMA_PATH = Path(__file__).resolve().parents[2] / "schemas" / "node-v1.json"
NODE_SCHEMA = json.loads(SCHEMA_PATH.read_text(encoding="utf-8"))
_VALIDATOR = Draft202012Validator(NODE_SCHEMA)
NODE_ID_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}$")
EXECUTABLE_KINDS, CONTROL_KINDS, PLACEHOLDER_DIGEST = ("build", "research", "ops"), ("review", "merge"), "0" * 64
GPU_LABEL_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,31}$")
LABEL_KEYS = ("gpu", "gpu_count", "vram_gb", "capabilities")
MAX_GANG_GPUS = 8

def validate_labels(raw, *, role="node"):
    """Validate the optional GPU placement labels of a node or a box."""
    if raw is None: return {}
    if not isinstance(raw, dict): fail("invalid_labels", f"{role} labels must be an object")
    extra = sorted(set(raw) - set(LABEL_KEYS))
    if extra: fail("invalid_labels", f"{role} labels has unknown fields", fields=extra)
    if not raw: return {}
    gpu = raw.get("gpu")
    if not isinstance(gpu, str) or not GPU_LABEL_RE.match(gpu): fail("invalid_labels", f"{role} labels.gpu must match ^[a-z0-9][a-z0-9._-]{{0,31}}$", gpu=gpu)
    count = raw.get("gpu_count", 1)
    if isinstance(count, bool) or not isinstance(count, int) or count < 1 or count > MAX_GANG_GPUS: fail("invalid_labels", f"{role} labels.gpu_count must be an integer in 1..{MAX_GANG_GPUS}", gpu_count=count)
    vram = raw.get("vram_gb")
    if vram is not None and (isinstance(vram, bool) or not isinstance(vram, int) or vram < 1 or vram > 1024): fail("invalid_labels", f"{role} labels.vram_gb must be an integer in 1..1024", vram_gb=vram)
    caps = raw.get("capabilities", [])
    if not isinstance(caps, list) or any(not isinstance(c, str) or not GPU_LABEL_RE.match(c) for c in caps): fail("invalid_labels", f"{role} labels.capabilities must be a list of lowercase slugs", capabilities=caps)
    if len(set(caps)) != len(caps): fail("invalid_labels", f"{role} labels.capabilities has duplicates", capabilities=caps)
    return {"gpu": gpu, "gpu_count": count, **({"vram_gb": vram} if vram is not None else {}), "capabilities": sorted(caps)}

@dataclass(frozen=True)
class Dependency:
    node_id: str
    at_state: str
    artifact: str | None = None

@dataclass(frozen=True)
class NodeSpec:
    id: str
    title: str
    kind: str
    inputs: dict
    depends_on: tuple
    lease_scope_paths: tuple
    owner_kind: str
    priority: str
    wave: str
    execution: dict | None
    expected_outputs: tuple
    labels: dict

    def to_doc(self):
        depends = [{"node_id": d.node_id, "at_state": d.at_state, **({"artifact": d.artifact} if d.artifact is not None else {})} for d in self.depends_on]
        return {
            "id": self.id, "title": self.title, "kind": self.kind, "inputs": dict(self.inputs), "outputs": {},
            "depends_on": depends, "lease_scope_paths": [dict(s) for s in self.lease_scope_paths],
            "owner_kind": self.owner_kind, "priority": self.priority, "wave": self.wave, "state": "queued",
            "execution": None if self.execution is None else dict(self.execution), "expected_outputs": list(self.expected_outputs),
            "labels": dict(self.labels),
        }

def canonical_sha256(obj):
    return hashlib.sha256(json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()

def schema_errors(doc):
    return [{"path": "$." + ".".join(str(p) for p in err.absolute_path), "message": err.message} for err in _VALIDATOR.iter_errors(doc)]

def validate_node_doc(doc, *, strict=True):
    if not isinstance(doc, dict): fail("validation_error", "node document must be a JSON object", path="$")
    errors = schema_errors(doc)
    if errors: fail("validation_error", "node document failed schema validation", errors=errors[:20])
    if doc["state"] != "queued" or doc["outputs"] != {}: fail("validation_error", "imported node must be queued with outputs {}", state=doc["state"], outputs=doc["outputs"])
    kind, execution = doc["kind"], doc["execution"]
    if execution is None and kind not in CONTROL_KINDS: fail("invalid_execution", "execution is required for build, research and ops nodes", path="$.execution")
    if execution is not None:
        if kind in EXECUTABLE_KINDS and not execution["argv"]: fail("invalid_execution", "executable nodes require a non-empty argv", path="$.execution.argv")
        if strict and execution["image_sha256"] == PLACEHOLDER_DIGEST: fail("placeholder_image", "image_sha256 must not be the zero placeholder", path="$.execution.image_sha256")
    scopes, seen_paths = [], set()
    for index, raw in enumerate(doc["lease_scope_paths"]):
        try:
            scope = {"repo_id": paths.normalize_repo_id(raw["repo_id"]), "path": paths.normalize_path(raw["path"])[0]}
        except paths.PathError as exc: fail("invalid_path", str(exc), path=f"$.lease_scope_paths[{index}]", value=raw)
        if (scope["repo_id"], scope["path"]) in seen_paths: fail("invalid_path", "duplicate normalized lease scope", **scope)
        seen_paths.add((scope["repo_id"], scope["path"]))
        scopes.append(scope)
    deps, seen_edges = [], set()
    for index, raw in enumerate(doc["depends_on"]):
        node_id, at_state = raw["node_id"], raw["at_state"]
        if not NODE_ID_RE.match(node_id): fail("validation_error", "dependency node_id is not a valid node id", path=f"$.depends_on[{index}].node_id")
        if node_id == doc["id"]: fail("cycle_detected", "node cannot depend on itself", node_id=node_id)
        if (node_id, at_state) in seen_edges: fail("validation_error", "duplicate dependency edge", path=f"$.depends_on[{index}]", node_id=node_id)
        seen_edges.add((node_id, at_state))
        artifact = raw.get("artifact")
        if artifact is not None and (artifact == "" or artifact not in doc["inputs"]): fail("validation_error", f"dependency artifact {artifact!r} must be named and declared in inputs", path=f"$.depends_on[{index}].artifact")
        deps.append(Dependency(node_id=node_id, at_state=at_state, artifact=artifact))
    labels = validate_labels(doc.get("labels"), role="node")
    return NodeSpec(id=doc["id"], title=doc["title"], kind=kind, inputs=dict(doc["inputs"]), depends_on=tuple(deps), lease_scope_paths=tuple(scopes), owner_kind=doc["owner_kind"], priority=doc["priority"], wave=doc["wave"], execution=None if execution is None else dict(execution), expected_outputs=tuple(doc["expected_outputs"]), labels=labels)

def node_from_row(row):
    return {
        "id": row["id"], "title": row["title"], "kind": row["kind"], "inputs": json.loads(row["inputs_json"]), "outputs": json.loads(row["outputs_json"]),
        "depends_on": json.loads(row["depends_json"]), "lease_scope_paths": json.loads(row["lease_scope_paths_json"]),
        "owner_kind": row["owner_kind"], "priority": row["priority"], "wave": row["wave"], "state": row["state"],
        "execution": json.loads(row["execution_json"]) if row["execution_json"] is not None else None, "expected_outputs": json.loads(row["expected_outputs_json"]),
        "labels": json.loads(row["labels_json"]),
    }
