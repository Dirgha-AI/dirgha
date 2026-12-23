"""Workflow/reproducibility metadata interchange (SC4).

Import and export deterministic metadata envelopes for four external workflow
and experiment-tracking metadata formats:

* dataflow config (``nextflow.config`` + embedded metadata comment)
* rule-file metadata (``Snakefile`` + embedded metadata comment)
* data-versioning pipeline metadata (``dvc.yaml`` + ``dvc.lock``)
* experiment-run JSON (run info/data/tags/inputs/outputs)

Every envelope pins the git commit, container digest, environment fingerprint
(python/node versions + lockfile hash), and input/output SHA-256 hashes.
Imported metadata is always labelled ``recorded``: it is a record of what an
external tool said, not proof that the run was re-executed here. The
``reproduced`` label is only assignable through :func:`record_reexecution`,
which requires an observed metadata envelope that matches on every pinned
field (and, optionally, on-disk digest re-checks).

Stdlib only; no runtime dependencies; no network access.
"""
from __future__ import annotations

import copy
import hashlib
import json
import re
from pathlib import Path

SCHEMA = "dirgha.science.workflow-metadata.v1"
FORMATS = ("nextflow", "snakemake", "dvc", "mlflow")

LABEL_RECORDED = "recorded"
LABEL_REEXECUTED = "re-executed"
LABEL_REPRODUCED = "reproduced"
LABELS = (LABEL_RECORDED, LABEL_REEXECUTED, LABEL_REPRODUCED)

REQUIRED_REEXECUTION_CHECKS = (
    "container.digest",
    "environment.fingerprint",
    "git.commit",
    "inputs",
    "outputs",
)

_HEX64 = re.compile(r"^[0-9a-f]{64}$")
_GIT_RE = re.compile(r"^[0-9a-f]{7,64}$")
_DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_FINGERPRINT_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
_METADATA_LINE = re.compile(r"^\s*(?://|#)\s*dirgha-metadata:\s*(\{.*\})\s*$")


class WorkflowInteropError(Exception):
    """Base class for workflow metadata interop failures."""


class EnvelopeSchemaError(WorkflowInteropError):
    """Envelope does not match the pinned metadata schema."""


class UnsupportedFormatError(WorkflowInteropError):
    """Unknown workflow metadata format."""


class LabelHonestyError(WorkflowInteropError):
    """Reproduction label is not backed by a re-execution record."""


class ReproductionMismatchError(WorkflowInteropError):
    """A pinned reproduction field differs between recorded and observed."""

    def __init__(self, field: str, recorded, observed, message: str | None = None):
        self.field = field
        self.recorded = recorded
        self.observed = observed
        detail = message or f"{field} mismatch: recorded={recorded!r} observed={observed!r}"
        super().__init__(f"{type(self).__name__}: {detail}")


class GitCommitMismatchError(ReproductionMismatchError):
    pass


class ContainerDigestMismatchError(ReproductionMismatchError):
    pass


class EnvironmentFingerprintMismatchError(ReproductionMismatchError):
    pass


class DigestMismatchError(ReproductionMismatchError):
    pass


class InputHashMismatchError(DigestMismatchError):
    pass


class OutputHashMismatchError(DigestMismatchError):
    pass


class DigestRecheckError(DigestMismatchError):
    pass


def _canonical_text(obj) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: str | Path) -> str:
    return _sha256_bytes(Path(path).read_bytes())


def compute_env_fingerprint(
    python_version: str,
    node_version: str,
    lockfile_path: str,
    lockfile_sha256: str,
) -> str:
    """Deterministic environment fingerprint over pinned runtime fields."""
    payload = {
        "python_version": python_version,
        "node_version": node_version,
        "lockfile": {"path": lockfile_path, "sha256": lockfile_sha256},
    }
    return "sha256:" + _sha256_bytes(_canonical_text(payload).encode("utf-8"))


def _require_str(value, field: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise EnvelopeSchemaError(f"{field} must be a non-empty string")
    return value


def _check_exact_keys(obj, keys: tuple[str, ...], field: str) -> None:
    if not isinstance(obj, dict):
        raise EnvelopeSchemaError(f"{field} must be an object")
    got = set(obj)
    want = set(keys)
    if got != want:
        missing = sorted(want - got)
        extra = sorted(got - want)
        raise EnvelopeSchemaError(
            f"{field} keys mismatch (missing={missing}, extra={extra})")


def _safe_relpath(value, field: str) -> str:
    path = _require_str(value, field)
    p = Path(path)
    if p.is_absolute() or ".." in p.parts or path.startswith("~"):
        raise EnvelopeSchemaError(f"{field} must be a relative path without '..': {path!r}")
    return p.as_posix()


def _validate_hash_list(items, field: str) -> list[dict]:
    if not isinstance(items, list):
        raise EnvelopeSchemaError(f"{field} must be a list")
    seen: set[str] = set()
    out: list[dict] = []
    for i, item in enumerate(items):
        _check_exact_keys(item, ("path", "sha256"), f"{field}[{i}]")
        path = _safe_relpath(item["path"], f"{field}[{i}].path")
        digest = item["sha256"]
        if not isinstance(digest, str) or not _HEX64.match(digest):
            raise EnvelopeSchemaError(f"{field}[{i}].sha256 must be 64 lowercase hex chars")
        if path in seen:
            raise EnvelopeSchemaError(f"{field} has duplicate path: {path}")
        seen.add(path)
        out.append({"path": path, "sha256": digest})
    return sorted(out, key=lambda x: x["path"])


def _validate_reexecution(env: dict) -> None:
    label = env.get("label")
    if label not in LABELS:
        raise LabelHonestyError(f"unknown label {label!r}; expected one of {list(LABELS)}")
    reexec = env.get("reexecution")
    if label == LABEL_RECORDED:
        if reexec is not None:
            raise LabelHonestyError("label 'recorded' must not carry a reexecution record")
        return
    if not isinstance(reexec, dict):
        raise LabelHonestyError(f"label {label!r} requires a reexecution record")
    _check_exact_keys(
        reexec,
        ("executed", "matched", "checks", "digest_rechecked"),
        "reexecution",
    )
    if reexec["executed"] is not True:
        raise LabelHonestyError(f"label {label!r} requires reexecution.executed=true")
    if not isinstance(reexec["matched"], bool):
        raise EnvelopeSchemaError("reexecution.matched must be a bool")
    if not isinstance(reexec["digest_rechecked"], bool):
        raise EnvelopeSchemaError("reexecution.digest_rechecked must be a bool")
    checks = reexec["checks"]
    if (not isinstance(checks, list)
            or not all(isinstance(c, str) for c in checks)
            or checks != sorted(set(checks))):
        raise EnvelopeSchemaError("reexecution.checks must be a sorted unique string list")
    if reexec["digest_rechecked"] and "digests.rechecked" not in checks:
        raise EnvelopeSchemaError(
            "reexecution.digest_rechecked=true requires 'digests.rechecked' in checks")
    if label == LABEL_REEXECUTED:
        if reexec["matched"] is not False:
            raise LabelHonestyError(
                "label 're-executed' requires reexecution.matched=false "
                "(use 'reproduced' when all fields matched)")
        return
    # label == reproduced
    if reexec["matched"] is not True:
        raise LabelHonestyError("label 'reproduced' requires reexecution.matched=true")
    missing = sorted(set(REQUIRED_REEXECUTION_CHECKS) - set(checks))
    if missing:
        raise LabelHonestyError(
            f"label 'reproduced' requires checks covering all pinned fields; missing={missing}")


def validate_envelope(envelope: dict) -> dict:
    """Validate an envelope and return its canonical deep copy.

    Raises EnvelopeSchemaError for structural problems and LabelHonestyError
    for reproduction labels that are not backed by a re-execution record.
    """
    _check_exact_keys(
        envelope,
        (
            "schema", "format", "workflow", "git", "container",
            "environment", "inputs", "outputs", "parameters",
            "label", "reexecution",
        ),
        "envelope",
    )
    if envelope["schema"] != SCHEMA:
        raise EnvelopeSchemaError(
            f"unsupported schema {envelope['schema']!r}; expected {SCHEMA!r}")
    if envelope["format"] not in FORMATS:
        raise UnsupportedFormatError(
            f"unsupported format {envelope['format']!r}; expected one of {list(FORMATS)}")

    wf = envelope["workflow"]
    _check_exact_keys(wf, ("name", "version", "steps"), "workflow")
    name = _require_str(wf["name"], "workflow.name")
    version = _require_str(wf["version"], "workflow.version")
    steps = wf["steps"]
    if not isinstance(steps, list) or not all(isinstance(s, str) and s for s in steps):
        raise EnvelopeSchemaError("workflow.steps must be a list of non-empty strings")

    git = envelope["git"]
    _check_exact_keys(git, ("commit",), "git")
    commit = _require_str(git["commit"], "git.commit")
    if not _GIT_RE.match(commit):
        raise EnvelopeSchemaError("git.commit must be 7-64 lowercase hex chars")

    container = envelope["container"]
    _check_exact_keys(container, ("image", "digest"), "container")
    image = _require_str(container["image"], "container.image")
    digest = _require_str(container["digest"], "container.digest")
    if not _DIGEST_RE.match(digest):
        raise EnvelopeSchemaError("container.digest must look like 'sha256:<64 hex>'")

    env = envelope["environment"]
    _check_exact_keys(
        env,
        ("python_version", "node_version", "lockfile", "fingerprint"),
        "environment",
    )
    python_version = _require_str(env["python_version"], "environment.python_version")
    node_version = _require_str(env["node_version"], "environment.node_version")
    lock = env["lockfile"]
    _check_exact_keys(lock, ("path", "sha256"), "environment.lockfile")
    lock_path = _safe_relpath(lock["path"], "environment.lockfile.path")
    lock_sha = _require_str(lock["sha256"], "environment.lockfile.sha256")
    if not _HEX64.match(lock_sha):
        raise EnvelopeSchemaError("environment.lockfile.sha256 must be 64 lowercase hex chars")
    fingerprint = _require_str(env["fingerprint"], "environment.fingerprint")
    if not _FINGERPRINT_RE.match(fingerprint):
        raise EnvelopeSchemaError("environment.fingerprint must look like 'sha256:<64 hex>'")
    expected_fp = compute_env_fingerprint(
        python_version, node_version, lock_path, lock_sha)
    if fingerprint != expected_fp:
        raise EnvelopeSchemaError(
            "environment.fingerprint does not match pinned python/node/lockfile fields")

    inputs = _validate_hash_list(envelope["inputs"], "inputs")
    outputs = _validate_hash_list(envelope["outputs"], "outputs")
    parameters = envelope["parameters"]
    if not isinstance(parameters, dict):
        raise EnvelopeSchemaError("parameters must be an object")

    canonical = {
        "schema": SCHEMA,
        "format": envelope["format"],
        "workflow": {"name": name, "version": version, "steps": list(steps)},
        "git": {"commit": commit},
        "container": {"image": image, "digest": digest},
        "environment": {
            "python_version": python_version,
            "node_version": node_version,
            "lockfile": {"path": lock_path, "sha256": lock_sha},
            "fingerprint": fingerprint,
        },
        "inputs": inputs,
        "outputs": outputs,
        "parameters": copy.deepcopy(parameters),
        "label": envelope["label"],
        "reexecution": copy.deepcopy(envelope["reexecution"]),
    }
    _validate_reexecution(canonical)
    return canonical


def canonical_envelope(envelope: dict) -> dict:
    """Validate + canonicalize (sorted hashes, sorted keys on serialization)."""
    return validate_envelope(envelope)


def envelope_json(envelope: dict) -> str:
    return json.dumps(validate_envelope(envelope), indent=2, sort_keys=True) + "\n"


def envelope_digest(envelope: dict) -> str:
    return _sha256_bytes(_canonical_text(validate_envelope(envelope)).encode("utf-8"))


def build_envelope(
    *,
    format: str,
    workflow: dict,
    git_commit: str,
    container_image: str,
    container_digest: str,
    python_version: str,
    node_version: str,
    lockfile_path: str,
    lockfile_sha256: str,
    inputs: list[dict],
    outputs: list[dict],
    parameters: dict | None = None,
    label: str = LABEL_RECORDED,
    reexecution: dict | None = None,
) -> dict:
    """Build and validate a metadata envelope, computing the env fingerprint."""
    envelope = {
        "schema": SCHEMA,
        "format": format,
        "workflow": workflow,
        "git": {"commit": git_commit},
        "container": {"image": container_image, "digest": container_digest},
        "environment": {
            "python_version": python_version,
            "node_version": node_version,
            "lockfile": {"path": lockfile_path, "sha256": lockfile_sha256},
            "fingerprint": compute_env_fingerprint(
                python_version, node_version, lockfile_path, lockfile_sha256),
        },
        "inputs": inputs,
        "outputs": outputs,
        "parameters": parameters or {},
        "label": label,
        "reexecution": reexecution,
    }
    return validate_envelope(envelope)


def label_for_reexecution(*, executed: bool, matched: bool) -> str:
    """Honest label decision table: no execution -> recorded; no match -> re-executed."""
    if not isinstance(executed, bool) or not isinstance(matched, bool):
        raise EnvelopeSchemaError("executed and matched must be bools")
    if not executed:
        if matched:
            raise LabelHonestyError("cannot claim matched=true without re-execution")
        return LABEL_RECORDED
    return LABEL_REPRODUCED if matched else LABEL_REEXECUTED


def with_label(envelope: dict, label: str, *, reexecution: dict | None = None) -> dict:
    """Return a copy with an explicit label; rejects unsupported claims."""
    out = validate_envelope(envelope)
    out["label"] = label
    out["reexecution"] = copy.deepcopy(reexecution)
    return validate_envelope(out)


def recheck_digests(envelope: dict, root: str | Path) -> dict:
    """Re-hash referenced input/output files under root and compare pins."""
    env = validate_envelope(envelope)
    base = Path(root)
    checked: list[dict] = []
    for kind in ("inputs", "outputs"):
        for item in env[kind]:
            target = base / item["path"]
            if not target.is_file():
                raise DigestRecheckError(
                    item["path"], item["sha256"], "missing",
                    f"{kind} artifact missing under {base}: {item['path']}")
            actual = sha256_file(target)
            if actual != item["sha256"]:
                raise DigestRecheckError(item["path"], item["sha256"], actual)
            checked.append({"kind": kind, "path": item["path"], "sha256": actual})
    return {"ok": True, "checked": len(checked), "files": checked}


def _hash_map(items: list[dict]) -> dict[str, str]:
    return {item["path"]: item["sha256"] for item in items}


def compare_reproduction(
    recorded: dict,
    observed: dict,
    *,
    recheck_digests: bool = False,
    root: str | Path | None = None,
) -> dict:
    """Compare recorded vs observed envelopes; first mismatch raises a named error."""
    rec = validate_envelope(recorded)
    obs = validate_envelope(observed)

    if rec["git"]["commit"] != obs["git"]["commit"]:
        raise GitCommitMismatchError(
            "git.commit", rec["git"]["commit"], obs["git"]["commit"])
    if rec["container"]["digest"] != obs["container"]["digest"]:
        raise ContainerDigestMismatchError(
            "container.digest", rec["container"]["digest"], obs["container"]["digest"])
    if rec["environment"]["fingerprint"] != obs["environment"]["fingerprint"]:
        raise EnvironmentFingerprintMismatchError(
            "environment.fingerprint",
            rec["environment"]["fingerprint"],
            obs["environment"]["fingerprint"])

    for kind, err_cls in (
        ("inputs", InputHashMismatchError),
        ("outputs", OutputHashMismatchError),
    ):
        rec_map = _hash_map(rec[kind])
        obs_map = _hash_map(obs[kind])
        for path in sorted(set(rec_map) | set(obs_map)):
            if rec_map.get(path) != obs_map.get(path):
                raise err_cls(
                    f"{kind}.{path}", rec_map.get(path), obs_map.get(path))

    checks = [
        "container.digest",
        "environment.fingerprint",
        "git.commit",
        "inputs",
        "outputs",
    ]
    if recheck_digests:
        if root is None:
            raise EnvelopeSchemaError("root is required when recheck_digests=True")
        recheck_digests_on_disk(rec, root)
        recheck_digests_on_disk(obs, root)
        checks.append("digests.rechecked")
    return {
        "ok": True,
        "matched": True,
        "checks": sorted(checks),
        "digest_rechecked": bool(recheck_digests),
    }


def recheck_digests_on_disk(envelope: dict, root: str | Path) -> dict:
    return recheck_digests(envelope, root)


def record_reexecution(
    recorded: dict,
    observed: dict,
    *,
    recheck_digests: bool = False,
    root: str | Path | None = None,
) -> dict:
    """Mark an envelope reproduced only after a matching re-execution comparison."""
    report = compare_reproduction(
        recorded, observed, recheck_digests=recheck_digests, root=root)
    out = validate_envelope(recorded)
    out["label"] = LABEL_REPRODUCED
    out["reexecution"] = {
        "executed": True,
        "matched": True,
        "checks": report["checks"],
        "digest_rechecked": report["digest_rechecked"],
    }
    return validate_envelope(out)


# ---------------------------------------------------------------------------
# Native format adapters
# ---------------------------------------------------------------------------

def _extract_metadata_line(text: str) -> dict | None:
    for line in text.splitlines():
        m = _METADATA_LINE.match(line)
        if m:
            try:
                obj = json.loads(m.group(1))
            except json.JSONDecodeError as exc:
                raise EnvelopeSchemaError(f"invalid dirgha-metadata JSON: {exc}") from exc
            return obj
    return None


def _metadata_comment(prefix: str, envelope: dict) -> str:
    return f"{prefix} dirgha-metadata: {_canonical_text(validate_envelope(envelope))}"


def _require_format(envelope: dict, fmt: str) -> dict:
    env = validate_envelope(envelope)
    if env["format"] != fmt:
        raise EnvelopeSchemaError(
            f"envelope format is {env['format']!r}, expected {fmt!r} for this adapter")
    return env


def _write_text(path: str | Path, text: str) -> Path:
    p = Path(path)
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text, encoding="utf-8")
    return p


def _quote(value: str) -> str:
    return json.dumps(value, ensure_ascii=True)


def _json_tag(obj) -> str:
    return _canonical_text(obj)


# -- Nextflow config --------------------------------------------------------

def import_nextflow_config(path: str | Path) -> dict:
    """Parse a nextflow.config (or workflow metadata comment) into an envelope."""
    text = Path(path).read_text(encoding="utf-8")
    meta = _extract_metadata_line(text)
    if meta is not None:
        return _require_format(meta, "nextflow")

    manifest = _parse_braced_block(text, "manifest")
    params = _parse_braced_block(text, "params")
    process = _parse_braced_block(text, "process")

    def param(key: str, default=None):
        return params.get(key, default)

    container_image = param("container_image")
    container_digest = param("container_digest")
    container_ref = process.get("container", "")
    if container_ref and (not container_image or not container_digest):
        if "@sha256:" in container_ref:
            img, dig = container_ref.rsplit("@", 1)
            container_image = container_image or img
            container_digest = container_digest or dig
    if not container_image or not container_digest:
        raise EnvelopeSchemaError(
            "nextflow.config missing container image/digest metadata")

    def json_param(key: str, default):
        raw = param(key)
        if raw is None:
            return default
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise EnvelopeSchemaError(f"nextflow.config params.{key} invalid JSON: {exc}") from exc

    env = build_envelope(
        format="nextflow",
        workflow={
            "name": manifest.get("name") or param("workflow_name") or "",
            "version": manifest.get("version") or param("workflow_version") or "",
            "steps": json_param("steps_json", []),
        },
        git_commit=param("git_commit", ""),
        container_image=container_image,
        container_digest=container_digest,
        python_version=param("python_version", ""),
        node_version=param("node_version", ""),
        lockfile_path=param("lockfile_path", ""),
        lockfile_sha256=param("lockfile_sha256", ""),
        inputs=json_param("inputs_json", []),
        outputs=json_param("outputs_json", []),
        parameters=json_param("parameters_json", {}),
    )
    recorded_fp = param("env_fingerprint")
    if recorded_fp is not None and recorded_fp != env["environment"]["fingerprint"]:
        raise EnvelopeSchemaError(
            "nextflow.config params.env_fingerprint does not match pinned fields")
    return env


def _extract_braced_block(text: str, name: str) -> str | None:
    match = re.search(rf"\b{re.escape(name)}\s*\{{", text)
    if not match:
        return None
    i = match.end()
    depth = 1
    quote: str | None = None
    escaped = False
    while i < len(text):
        ch = text[i]
        if quote is not None:
            if escaped:
                escaped = False
            elif ch == "\\":
                escaped = True
            elif ch == quote:
                quote = None
        elif ch in ("'", '"'):
            quote = ch
        elif ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                return text[match.end():i]
        i += 1
    raise EnvelopeSchemaError(f"unterminated {name} block in config")


def _parse_braced_block(text: str, name: str) -> dict[str, str]:
    block = _extract_braced_block(text, name)
    if block is None:
        return {}
    out: dict[str, str] = {}
    for key, raw in re.findall(r"([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(\"(?:\\.|[^\"\\])*\"|'(?:\\.|[^'\\])*')", block):
        if raw.startswith('"'):
            value = json.loads(raw)
        else:
            value = raw[1:-1].replace("\\'", "'").replace("\\\\", "\\")
        out[key] = value
    return out


def export_nextflow_config(envelope: dict, path: str | Path) -> Path:
    """Emit a deterministic nextflow.config carrying a metadata comment."""
    env = _require_format(envelope, "nextflow")
    wf = env["workflow"]
    lines = [
        "// Dirgha Science workflow metadata export (deterministic)",
        "manifest {",
        f"    name = {_quote(wf['name'])}",
        f"    version = {_quote(wf['version'])}",
        "}",
        "params {",
        f"    git_commit = {_quote(env['git']['commit'])}",
        f"    container_image = {_quote(env['container']['image'])}",
        f"    container_digest = {_quote(env['container']['digest'])}",
        f"    python_version = {_quote(env['environment']['python_version'])}",
        f"    node_version = {_quote(env['environment']['node_version'])}",
        f"    lockfile_path = {_quote(env['environment']['lockfile']['path'])}",
        f"    lockfile_sha256 = {_quote(env['environment']['lockfile']['sha256'])}",
        f"    env_fingerprint = {_quote(env['environment']['fingerprint'])}",
        f"    steps_json = {_quote(_json_tag(wf['steps']))}",
        f"    inputs_json = {_quote(_json_tag(env['inputs']))}",
        f"    outputs_json = {_quote(_json_tag(env['outputs']))}",
        f"    parameters_json = {_quote(_json_tag(env['parameters']))}",
        "}",
        "process {",
        f"    container = {_quote(env['container']['image'] + '@' + env['container']['digest'])}",
        "}",
        _metadata_comment("//", env),
    ]
    return _write_text(path, "\n".join(lines) + "\n")


# -- Snakemake rule file -----------------------------------------------------

def import_snakemake(path: str | Path) -> dict:
    """Parse a Snakefile metadata comment into an envelope."""
    text = Path(path).read_text(encoding="utf-8")
    meta = _extract_metadata_line(text)
    if meta is not None:
        return _require_format(meta, "snakemake")
    raise EnvelopeSchemaError(
        "Snakefile has no '# dirgha-metadata:' envelope comment; "
        "cannot recover pinned git/container/environment hashes")


def export_snakemake(envelope: dict, path: str | Path) -> Path:
    """Emit a deterministic Snakefile carrying a metadata comment."""
    env = _require_format(envelope, "snakemake")
    wf = env["workflow"]
    lines = [
        "# Dirgha Science workflow metadata export (deterministic)",
        _metadata_comment("#", env),
        "rule all:",
        "    input:",
    ]
    if env["outputs"]:
        for i, item in enumerate(env["outputs"]):
            comma = "," if i < len(env["outputs"]) - 1 else ""
            lines.append(f"        {_quote(item['path'])}{comma}")
    else:
        lines.append("        []")
    for i, step in enumerate(wf["steps"]):
        safe_step = re.sub(r"[^A-Za-z0-9_]", "_", step) or f"step_{i}"
        lines += [
            "",
            f"rule {safe_step}:",
            f"    container: {_quote('docker://' + env['container']['image'] + '@' + env['container']['digest'])}",
            "    input:",
        ]
        if env["inputs"]:
            for j, item in enumerate(env["inputs"]):
                comma = "," if j < len(env["inputs"]) - 1 else ""
                lines.append(f"        {_quote(item['path'])}{comma}")
        else:
            lines.append("        []")
        lines += ["    output:", f"        {_quote(f'outputs/{safe_step}.done')}", "    shell:", f"        {_quote('true')}"]
    return _write_text(path, "\n".join(lines) + "\n")


# -- DVC pipeline ------------------------------------------------------------

def import_dvc(yaml_path: str | Path) -> dict:
    """Parse dvc.yaml (+ optional dvc.lock) into an envelope."""
    path = Path(yaml_path)
    text = path.read_text(encoding="utf-8")
    meta = _extract_metadata_line(text)
    if meta is not None:
        return _require_format(meta, "dvc")
    raise EnvelopeSchemaError(
        "dvc.yaml has no '# dirgha-metadata:' envelope comment; "
        "cannot recover pinned git/container/environment hashes")


def export_dvc(envelope: dict, yaml_path: str | Path) -> Path:
    """Emit deterministic dvc.yaml + dvc.lock pair."""
    env = _require_format(envelope, "dvc")
    yaml_lines = [
        "# Dirgha Science workflow metadata export (deterministic)",
        _metadata_comment("#", env),
        "stages:",
        "  workflow:",
        "    cmd: python -m dirgha_science.workflow_interop",
    ]
    if env["inputs"]:
        yaml_lines.append("    deps:")
        for item in env["inputs"]:
            yaml_lines.append(f"    - {item['path']}")
    else:
        yaml_lines.append("    deps: []")
    if env["outputs"]:
        yaml_lines.append("    outs:")
        for item in env["outputs"]:
            yaml_lines.append(f"    - {item['path']}")
    else:
        yaml_lines.append("    outs: []")
    lock_lines = [
        "schema: '2.0'",
        "stages:",
        "  workflow:",
        "    cmd: python -m dirgha_science.workflow_interop",
    ]
    if env["inputs"]:
        lock_lines.append("    deps:")
        for item in env["inputs"]:
            lock_lines += [
                f"    - path: {item['path']}",
                "      hash: sha256",
                f"      sha256: {item['sha256']}",
            ]
    else:
        lock_lines.append("    deps: []")
    if env["outputs"]:
        lock_lines.append("    outs:")
        for item in env["outputs"]:
            lock_lines += [
                f"    - path: {item['path']}",
                "      hash: sha256",
                f"      sha256: {item['sha256']}",
            ]
    else:
        lock_lines.append("    outs: []")
    out = _write_text(yaml_path, "\n".join(yaml_lines) + "\n")
    _write_text(Path(yaml_path).with_name("dvc.lock"), "\n".join(lock_lines) + "\n")
    return out


# -- MLflow run JSON ---------------------------------------------------------

def import_mlflow_run(path: str | Path) -> dict:
    """Parse an experiment-run JSON record into an envelope."""
    try:
        doc = json.loads(Path(path).read_text(encoding="utf-8"))
    except json.JSONDecodeError as exc:
        raise EnvelopeSchemaError(f"invalid run JSON: {exc}") from exc
    if not isinstance(doc, dict):
        raise EnvelopeSchemaError("run JSON must be an object")
    info = doc.get("info", {})
    data = doc.get("data", {})
    tags = data.get("tags", {})
    if not isinstance(info, dict) or not isinstance(data, dict) or not isinstance(tags, dict):
        raise EnvelopeSchemaError("run JSON info/data/tags must be objects")

    def tag(name: str, default=None):
        value = tags.get(name, default)
        return value

    def json_tag(name: str, default):
        raw = tag(name)
        if raw is None:
            return default
        try:
            return json.loads(raw)
        except json.JSONDecodeError as exc:
            raise EnvelopeSchemaError(f"run tag {name} invalid JSON: {exc}") from exc

    inputs_doc = doc.get("inputs", {}) or {}
    outputs_doc = doc.get("outputs", {}) or {}
    inputs = []
    for entry in inputs_doc.get("dataset_inputs", []) or []:
        dataset = entry.get("dataset", {}) if isinstance(entry, dict) else {}
        if "name" in dataset and "digest" in dataset:
            inputs.append({"path": dataset["name"], "sha256": dataset["digest"]})
    if not inputs:
        inputs = json_tag("dirgha.inputs", [])
    outputs = []
    for entry in outputs_doc.get("model_outputs", []) or []:
        if isinstance(entry, dict) and "name" in entry and "digest" in entry:
            outputs.append({"path": entry["name"], "sha256": entry["digest"]})
    if not outputs:
        outputs = json_tag("dirgha.outputs", [])

    reexec_raw = tag("dirgha.reexecution")
    reexecution = json.loads(reexec_raw) if isinstance(reexec_raw, str) and reexec_raw else None

    env = build_envelope(
        format="mlflow",
        workflow={
            "name": info.get("run_name") or tag("dirgha.workflow.name", ""),
            "version": tag("dirgha.workflow.version", ""),
            "steps": json_tag("dirgha.workflow.steps", []),
        },
        git_commit=tag("mlflow.source.git.commit") or tag("git.commit", ""),
        container_image=tag("dirgha.container.image", ""),
        container_digest=tag("dirgha.container.digest", ""),
        python_version=tag("dirgha.env.python_version", ""),
        node_version=tag("dirgha.env.node_version", ""),
        lockfile_path=tag("dirgha.env.lockfile_path", ""),
        lockfile_sha256=tag("dirgha.env.lockfile_sha256", ""),
        inputs=inputs,
        outputs=outputs,
        parameters=data.get("params", {}) if isinstance(data.get("params", {}), dict) else {},
        label=tag("dirgha.label", LABEL_RECORDED),
        reexecution=reexecution,
    )
    recorded_fp = tag("dirgha.env.fingerprint")
    if recorded_fp is not None and recorded_fp != env["environment"]["fingerprint"]:
        raise EnvelopeSchemaError(
            "run tag dirgha.env.fingerprint does not match pinned fields")
    return env


def export_mlflow_run(envelope: dict, path: str | Path) -> Path:
    """Emit a deterministic experiment-run JSON record."""
    env = _require_format(envelope, "mlflow")
    wf = env["workflow"]
    run_id = "run-" + envelope_digest(env)[:16]
    tags = {
        "mlflow.source.git.commit": env["git"]["commit"],
        "dirgha.container.image": env["container"]["image"],
        "dirgha.container.digest": env["container"]["digest"],
        "dirgha.env.python_version": env["environment"]["python_version"],
        "dirgha.env.node_version": env["environment"]["node_version"],
        "dirgha.env.lockfile_path": env["environment"]["lockfile"]["path"],
        "dirgha.env.lockfile_sha256": env["environment"]["lockfile"]["sha256"],
        "dirgha.env.fingerprint": env["environment"]["fingerprint"],
        "dirgha.workflow.name": wf["name"],
        "dirgha.workflow.version": wf["version"],
        "dirgha.workflow.steps": _json_tag(wf["steps"]),
        "dirgha.inputs": _json_tag(env["inputs"]),
        "dirgha.outputs": _json_tag(env["outputs"]),
        "dirgha.label": env["label"],
    }
    if env["reexecution"] is not None:
        tags["dirgha.reexecution"] = _json_tag(env["reexecution"])
    doc = {
        "info": {
            "run_id": run_id,
            "run_name": wf["name"],
            "status": "FINISHED",
            "lifecycle_stage": "active",
            "artifact_uri": f"runs:/{run_id}/artifacts",
        },
        "data": {
            "params": copy.deepcopy(env["parameters"]),
            "metrics": {},
            "tags": tags,
        },
        "inputs": {
            "dataset_inputs": [
                {"dataset": {"name": item["path"], "digest": item["sha256"]}}
                for item in env["inputs"]
            ]
        },
        "outputs": {
            "model_outputs": [
                {"name": item["path"], "digest": item["sha256"]}
                for item in env["outputs"]
            ]
        },
    }
    return _write_text(path, json.dumps(doc, indent=2, sort_keys=True) + "\n")


# -- Generic dispatch --------------------------------------------------------

_IMPORTERS = {
    "nextflow": import_nextflow_config,
    "snakemake": import_snakemake,
    "dvc": import_dvc,
    "mlflow": import_mlflow_run,
}
_EXPORTERS = {
    "nextflow": export_nextflow_config,
    "snakemake": export_snakemake,
    "dvc": export_dvc,
    "mlflow": export_mlflow_run,
}


def import_workflow_metadata(format: str, path: str | Path) -> dict:
    """Import a native workflow/repro metadata file into a canonical envelope."""
    if format not in _IMPORTERS:
        raise UnsupportedFormatError(
            f"unsupported format {format!r}; expected one of {list(FORMATS)}")
    return _IMPORTERS[format](path)


def export_workflow_metadata(envelope: dict, format: str, path: str | Path) -> Path:
    """Export a canonical envelope into a native metadata format."""
    if format not in _EXPORTERS:
        raise UnsupportedFormatError(
            f"unsupported format {format!r}; expected one of {list(FORMATS)}")
    return _EXPORTERS[format](envelope, path)
