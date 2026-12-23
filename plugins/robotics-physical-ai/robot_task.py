"""Named robot task specs and licence-checked model bundles.

A *task spec* is a small JSON file in `data/robots/tasks/` that names one
replayable job: the dataset, the episode inside it, the MuJoCo model to run it
on, and the BLAKE3 trace the recording must reproduce. `dirgha robot replay
--task <id>` reads one of these instead of a pile of flags, so "replay the
ribbon-cable episode" is a name in the repository rather than a command someone
has to remember.

A *model bundle* is a directory in `data/robots/models/<name>/` holding the
MuJoCo XML, a `LICENSE` and a `provenance.json` that records the licence id, the
source the model came from and the SHA-256 of every file. Loading a model
without them is refused with a named reason (`model_licence_missing`,
`model_provenance_missing`) rather than replayed on unclear terms.

Both readers are strict about unknown keys, so a typo in a spec is an error and
not a silently ignored field. The reasons are stable machine tokens; the detail
strings are for humans.
"""

from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

TASK_SCHEMA = "dirgha.robot_task/v1"
MODEL_SCHEMA = "dirgha.robot_model/v1"

TASK_ID_PATTERN = re.compile(r"^[a-z][a-z0-9_]{0,63}$")
HEX64_PATTERN = re.compile(r"^[0-9a-f]{64}$")
LICENCE_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9.+-]{0,63}$")

TASK_FIELDS = {"schema", "id", "description", "dataset", "episode", "robot", "expected_trace", "acceptance"}
TASK_REQUIRED = {"schema", "id", "description", "dataset", "episode", "robot", "expected_trace"}
ROBOT_FIELDS = {"model", "model_path"}
EXPECTED_FIELDS = {"algorithm", "encoding", "frames", "hash"}
ACCEPTANCE_FIELDS = {"trace_match", "state_match", "max_abs_state_error_max"}

MODEL_FIELDS = {"schema", "name", "licence", "source", "imported_at", "files"}
MODEL_REQUIRED = {"schema", "name", "licence", "source", "imported_at", "files"}
MODEL_FILE_FIELDS = {"path", "sha256"}

LICENCE_FILE_NAMES = ("LICENSE", "LICENSE.txt", "LICENSE.md", "COPYING")
PROVENANCE_FILE_NAME = "provenance.json"
MODEL_FILE_NAMES = ("model.xml", "model.mjcf", "robot.xml")
MODEL_FILE_SUFFIXES = (".xml", ".mjcf")


class SpecError(Exception):
    """A named refusal: `reason` is a stable token, `detail` is for humans."""

    def __init__(self, reason: str, detail: str = "") -> None:
        super().__init__(detail or reason)
        self.reason = reason
        self.detail = detail or reason


def _invalid(reason: str, detail: str) -> SpecError:
    return SpecError(reason, detail)


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _read_json_object(path: Path, reason: str) -> dict:
    try:
        text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise _invalid(reason, f"{path}: {exc}") from exc
    try:
        value = json.loads(text)
    except ValueError as exc:
        raise _invalid(reason, f"{path}: {exc}") from exc
    if not isinstance(value, dict):
        raise _invalid(reason, f"{path}: expected a JSON object")
    return value


def _check_keys(value: dict, allowed: set, required: set, label: str, reason: str) -> None:
    unknown = sorted(set(value) - allowed)
    if unknown:
        raise _invalid(reason, f"{label} has unknown field(s): {', '.join(unknown)}")
    missing = sorted(required - set(value))
    if missing:
        raise _invalid(reason, f"{label} is missing required field(s): {', '.join(missing)}")


def _non_empty_string(value, label: str, reason: str) -> str:
    if not isinstance(value, str) or not value.strip():
        raise _invalid(reason, f"{label} must be a non-empty string")
    return value.strip()


def _non_negative_int(value, label: str, reason: str) -> int:
    if isinstance(value, bool) or not isinstance(value, int) or value < 0:
        raise _invalid(reason, f"{label} must be a non-negative integer")
    return value


def load_task_spec(spec_path: Path) -> dict:
    """Read and validate one task spec; raises `SpecError` with a named reason."""
    spec = _read_json_object(spec_path, "task_spec_invalid")
    _check_keys(spec, TASK_FIELDS, TASK_REQUIRED, str(spec_path), "task_spec_invalid")

    schema = spec.get("schema")
    if schema != TASK_SCHEMA:
        raise _invalid("task_spec_invalid", f"{spec_path}: schema must be {TASK_SCHEMA!r}, found {schema!r}")

    task_id = spec.get("id")
    if not isinstance(task_id, str) or not TASK_ID_PATTERN.match(task_id):
        raise _invalid("task_spec_invalid", f"{spec_path}: id must match {TASK_ID_PATTERN.pattern}")
    if task_id != spec_path.stem:
        raise _invalid("task_spec_invalid", f"{spec_path}: id {task_id!r} does not match the file name")

    _non_empty_string(spec.get("description"), "description", "task_spec_invalid")
    _non_empty_string(spec.get("dataset"), "dataset", "task_spec_invalid")
    _non_negative_int(spec.get("episode"), "episode", "task_spec_invalid")

    robot = spec.get("robot")
    if not isinstance(robot, dict):
        raise _invalid("task_spec_invalid", f"{spec_path}: robot must be an object")
    _check_keys(robot, ROBOT_FIELDS, {"model"}, f"{spec_path}: robot", "task_spec_invalid")
    _non_empty_string(robot.get("model"), "robot.model", "task_spec_invalid")
    model_path = robot.get("model_path")
    if model_path is not None:
        _non_empty_string(model_path, "robot.model_path", "task_spec_invalid")

    expected = spec.get("expected_trace")
    if not isinstance(expected, dict):
        raise _invalid("task_spec_invalid", f"{spec_path}: expected_trace must be an object")
    _check_keys(expected, EXPECTED_FIELDS, EXPECTED_FIELDS - {"encoding"}, f"{spec_path}: expected_trace", "task_spec_invalid")
    if expected.get("algorithm") != "blake3":
        raise _invalid("task_spec_invalid", f"{spec_path}: expected_trace.algorithm must be 'blake3'")
    trace_hash = expected.get("hash")
    if not isinstance(trace_hash, str) or not HEX64_PATTERN.match(trace_hash):
        raise _invalid("task_spec_invalid", f"{spec_path}: expected_trace.hash must be 64 lowercase hex characters")
    frames = expected.get("frames")
    if isinstance(frames, bool) or not isinstance(frames, int) or frames < 1:
        raise _invalid("task_spec_invalid", f"{spec_path}: expected_trace.frames must be a positive integer")

    acceptance = spec.get("acceptance")
    if acceptance is not None:
        if not isinstance(acceptance, dict):
            raise _invalid("task_spec_invalid", f"{spec_path}: acceptance must be an object")
        _check_keys(acceptance, ACCEPTANCE_FIELDS, set(), f"{spec_path}: acceptance", "task_spec_invalid")
        for key in ("trace_match", "state_match"):
            if key in acceptance and not isinstance(acceptance[key], bool):
                raise _invalid("task_spec_invalid", f"{spec_path}: acceptance.{key} must be a boolean")
        limit = acceptance.get("max_abs_state_error_max")
        if limit is not None and (isinstance(limit, bool) or not isinstance(limit, (int, float)) or limit < 0):
            raise _invalid("task_spec_invalid", f"{spec_path}: acceptance.max_abs_state_error_max must be a non-negative number")

    return {
        "id": task_id,
        "description": spec["description"].strip(),
        "dataset": spec["dataset"].strip(),
        "episode": spec["episode"],
        "robot": robot["model"].strip(),
        "model_path": model_path.strip() if isinstance(model_path, str) else None,
        "expected_trace_hash": trace_hash,
        "expected_trace_frames": frames,
        "acceptance": acceptance or {},
        "spec_path": spec_path,
    }


def task_ids(tasks_dir: Path) -> list:
    """Every task id the directory offers, sorted; an unreadable directory is empty."""
    if not tasks_dir.is_dir():
        return []
    return sorted(path.stem for path in tasks_dir.glob("*.json") if path.is_file())


def find_task(task_id: str, tasks_dir: Path) -> Path:
    """Resolve a task id to its spec file, refusing unknown or unsafe ids."""
    if not isinstance(task_id, str) or not TASK_ID_PATTERN.match(task_id):
        raise _invalid("task_spec_invalid", f"task id {task_id!r} must match {TASK_ID_PATTERN.pattern}")
    spec_path = tasks_dir / f"{task_id}.json"
    if not spec_path.is_file():
        available = task_ids(tasks_dir)
        hint = ", ".join(available) if available else "none"
        raise _invalid("task_not_found", f"no task {task_id!r} in {tasks_dir} (available: {hint})")
    return spec_path


def load_task(task_id: str, tasks_dir: Path, repo_root: Path) -> dict:
    """Load a named task and resolve its dataset path against the repository root."""
    spec = load_task_spec(find_task(task_id, tasks_dir))
    dataset = (repo_root / spec["dataset"]).resolve()
    spec["dataset_path"] = dataset
    return spec


def _licence_file(bundle_dir: Path):
    for name in LICENCE_FILE_NAMES:
        candidate = bundle_dir / name
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate
    return None


def _model_file(bundle_dir: Path, declared: dict):
    for name in MODEL_FILE_NAMES:
        candidate = bundle_dir / name
        if candidate.is_file():
            return candidate
    candidates = sorted(
        path for path in bundle_dir.iterdir() if path.is_file() and path.suffix.lower() in MODEL_FILE_SUFFIXES
    )
    if len(candidates) == 1:
        return candidates[0]
    return None


def load_model_bundle(bundle_dir: Path, verify_hashes: bool = True) -> dict:
    """Load a model bundle, refusing one whose licence or provenance is not on record."""
    if not bundle_dir.is_dir():
        raise _invalid("model_not_found", f"model bundle directory not found: {bundle_dir}")

    provenance_path = bundle_dir / PROVENANCE_FILE_NAME
    if not provenance_path.is_file():
        raise _invalid(
            "model_provenance_missing",
            f"{bundle_dir} has no {PROVENANCE_FILE_NAME}; record the licence id, the source and the "
            f"file hashes before the model is used",
        )
    provenance = _read_json_object(provenance_path, "model_provenance_invalid")
    _check_keys(provenance, MODEL_FIELDS, MODEL_REQUIRED, str(provenance_path), "model_provenance_invalid")
    if provenance.get("schema") != MODEL_SCHEMA:
        raise _invalid("model_provenance_invalid", f"{provenance_path}: schema must be {MODEL_SCHEMA!r}")
    name = _non_empty_string(provenance.get("name"), "name", "model_provenance_invalid")
    licence = _non_empty_string(provenance.get("licence"), "licence", "model_provenance_invalid")
    if not LICENCE_ID_PATTERN.match(licence):
        raise _invalid("model_provenance_invalid", f"{provenance_path}: licence must be an SPDX identifier")
    source = _non_empty_string(provenance.get("source"), "source", "model_provenance_invalid")
    imported_at = _non_empty_string(provenance.get("imported_at"), "imported_at", "model_provenance_invalid")

    declared_files = provenance.get("files")
    if not isinstance(declared_files, list) or not declared_files:
        raise _invalid("model_provenance_invalid", f"{provenance_path}: files must be a non-empty array")
    for entry in declared_files:
        if not isinstance(entry, dict):
            raise _invalid("model_provenance_invalid", f"{provenance_path}: every files entry must be an object")
        _check_keys(entry, MODEL_FILE_FIELDS, MODEL_FILE_FIELDS, f"{provenance_path}: files entry", "model_provenance_invalid")
        relative = _non_empty_string(entry.get("path"), "files[].path", "model_provenance_invalid")
        if Path(relative).is_absolute() or ".." in Path(relative).parts:
            raise _invalid("model_provenance_invalid", f"{provenance_path}: {relative!r} must stay inside the bundle")
        digest = entry.get("sha256")
        if not isinstance(digest, str) or not HEX64_PATTERN.match(digest):
            raise _invalid("model_provenance_invalid", f"{provenance_path}: {relative!r} has no sha256")

    licence_file = _licence_file(bundle_dir)
    if licence_file is None:
        raise _invalid(
            "model_licence_missing",
            f"{bundle_dir} has no non-empty {'/'.join(LICENCE_FILE_NAMES)}; provenance claims {licence!r}, "
            f"but the licence text is not in the bundle",
        )

    model_file = _model_file(bundle_dir, provenance)
    if model_file is None:
        raise _invalid(
            "model_bundle_incomplete",
            f"{bundle_dir} holds no single MuJoCo model ({', '.join(MODEL_FILE_NAMES)} or one *.xml/*.mjcf)",
        )

    if verify_hashes:
        for entry in declared_files:
            target = bundle_dir / entry["path"]
            if not target.is_file():
                raise _invalid("model_provenance_invalid", f"{target} is listed in provenance but missing")
            actual = sha256_file(target)
            if actual != entry["sha256"]:
                raise _invalid(
                    "model_provenance_invalid",
                    f"{target.name} sha256 is {actual}, provenance records {entry['sha256']}",
                )

    return {
        "name": name,
        "licence": licence,
        "source": source,
        "imported_at": imported_at,
        "bundle": str(bundle_dir),
        "model_xml": str(model_file),
        "model_xml_sha256": sha256_file(model_file),
        "licence_file": str(licence_file),
        "provenance_file": str(provenance_path),
        "files": [dict(entry) for entry in declared_files],
    }


def describe_task(spec: dict) -> dict:
    """The task block a replay report carries."""
    return {
        "id": spec["id"],
        "spec": str(spec["spec_path"]),
        "description": spec["description"],
        "dataset": str(spec["dataset_path"]),
        "episode": spec["episode"],
        "robot": spec["robot"],
        "model_path": spec["model_path"],
        "expected_trace_hash": spec["expected_trace_hash"],
        "expected_trace_frames": spec["expected_trace_frames"],
    }


def describe_bundle(bundle: dict) -> dict:
    """The model-bundle block a replay report carries."""
    return {
        "name": bundle["name"],
        "bundle": bundle["bundle"],
        "licence": bundle["licence"],
        "source": bundle["source"],
        "imported_at": bundle["imported_at"],
        "model_xml": bundle["model_xml"],
        "model_xml_sha256": bundle["model_xml_sha256"],
        "licence_file": bundle["licence_file"],
        "provenance_file": bundle["provenance_file"],
    }
