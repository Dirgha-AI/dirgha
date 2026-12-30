"""ELN archive (.eln) / RO-Crate export, validation and import.

An exported ``.eln`` is a deterministic zip archive containing:

* ``ro-crate-metadata.json`` — RO-Crate JSON-LD (``@context`` + ``@graph``)
  with a root Dataset entity, the metadata descriptor and one File entity per
  payload/anchor file carrying ``sha256``, ``contentSize`` and media type.
* ``payload/...`` — the run envelope files (``manifest.json``, ``events.jsonl``,
  ``receipt.json``) plus evidence/paper/attempt artifacts, byte-for-byte.
* ``anchor-proof.json`` — optional offline anchor proof binding the payload
  bundle hash (see :mod:`dirgha_science.anchor`).

Export and import are offline and stdlib-only. The bundle hash is a
content-addressed digest over the sorted payload entries, so export -> import
-> export is byte-identical and yields the same bundle hash. The validator is a
local structural check of RO-Crate shape and file hashes, not a remote schema
service.
"""
from __future__ import annotations

import hashlib
import json as _json
import re
import zipfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping

from .anchor import AnchorVerifyResult, verify_anchor_proof
from .envelope import verify_run
from .task import canonical_json, sha256_bytes

RO_CRATE_VERSION = "1.1"
RO_CRATE_CONTEXT = "https://w3id.org/ro/crate/1.1/context"
RO_CRATE_CONFORMS_TO = "https://w3id.org/ro/crate/1.1"
METADATA_NAME = "ro-crate-metadata.json"
PAYLOAD_PREFIX = "payload/"
ANCHOR_NAME = "anchor-proof.json"

_HEX64_RE = re.compile(r"^[a-f0-9]{64}$")
_SAFE_ID_RE = re.compile(r"^[A-Za-z0-9._/-]+$")
_MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
_MAX_ARCHIVE_ENTRIES = 10000
_FIXED_ZIP_TIME = (1980, 1, 1, 0, 0, 0)
_SKIP_DIRS = {"__pycache__", ".git"}
_SKIP_SUFFIXES = {".pyc", ".pyo"}

_MEDIA_TYPES = {
    ".json": "application/json",
    ".jsonl": "application/x-ndjson",
    ".md": "text/markdown",
    ".txt": "text/plain",
    ".py": "text/x-python",
    ".csv": "text/csv",
    ".html": "text/html",
    ".npy": "application/octet-stream",
    ".zip": "application/zip",
}


def _media_type(path: str) -> str:
    lower = path.lower()
    for suffix, media in _MEDIA_TYPES.items():
        if lower.endswith(suffix):
            return media
    return "application/octet-stream"


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def collect_payload_files(run_dir: str | Path) -> dict[str, bytes]:
    """Collect run files as ``{relative_posix_path: bytes}`` deterministically."""
    root = Path(run_dir)
    if not root.is_dir():
        raise FileNotFoundError(f"run dir not found: {root}")
    for required in ("manifest.json", "events.jsonl", "receipt.json"):
        if not (root / required).is_file():
            raise FileNotFoundError(f"run dir missing {required}: {root}")
    files: dict[str, bytes] = {}
    for path in sorted(root.rglob("*"), key=lambda p: p.relative_to(root).as_posix()):
        if not path.is_file():
            continue
        rel = path.relative_to(root)
        if any(part in _SKIP_DIRS for part in rel.parts):
            continue
        if path.suffix.lower() in _SKIP_SUFFIXES:
            continue
        rel_posix = rel.as_posix()
        files[rel_posix] = path.read_bytes()
    return files


def bundle_hash(payload_files: Mapping[str, bytes]) -> str:
    """Deterministic content-addressed hash over sorted payload entries."""
    entries = [
        {"path": rel, "sha256": _sha256(data), "bytes": len(data)}
        for rel, data in sorted(payload_files.items(), key=lambda item: item[0])
    ]
    return sha256_bytes(canonical_json(entries))


def _bundle_hash_from_archive_files(files: Mapping[str, bytes]) -> str | None:
    payload = {
        name[len(PAYLOAD_PREFIX):]: data
        for name, data in files.items()
        if name.startswith(PAYLOAD_PREFIX)
    }
    if not payload:
        return None
    return bundle_hash(payload)


def _file_entity(path: str, data: bytes) -> dict:
    return {
        "@id": path,
        "@type": "File",
        "name": path.rsplit("/", 1)[-1],
        "encodingFormat": _media_type(path),
        "contentSize": len(data),
        "sha256": _sha256(data),
    }


def build_rocrate_metadata(
    payload_files: Mapping[str, bytes],
    *,
    anchor_proof: dict | None = None,
) -> dict:
    """Build RO-Crate JSON-LD metadata for payload files and optional anchor."""
    manifest_bytes = payload_files.get("manifest.json")
    if manifest_bytes is None:
        raise ValueError("payload missing manifest.json")
    manifest = _json.loads(manifest_bytes.decode("utf-8"))
    receipt_bytes = payload_files.get("receipt.json")
    receipt = _json.loads(receipt_bytes.decode("utf-8")) if receipt_bytes else {}
    bundle = bundle_hash(payload_files)
    task_id = str(manifest.get("task_id") or "unknown-task")
    head_hash = str(receipt.get("head_hash") or "")
    scheme = str(receipt.get("scheme") or "unknown")

    archive_files: dict[str, bytes] = {
        PAYLOAD_PREFIX + rel: data for rel, data in payload_files.items()
    }
    if anchor_proof is not None:
        archive_files[ANCHOR_NAME] = (
            _json.dumps(anchor_proof, indent=2, sort_keys=True) + "\n"
        ).encode("utf-8")

    file_ids = sorted(archive_files)
    graph: list[dict] = [
        {
            "@id": "./",
            "@type": "Dataset",
            "name": f"{task_id} run {head_hash[:12]}" if head_hash else f"{task_id} run",
            "description": f"Dirgha Science run envelope and evidence for task {task_id}",
            "identifier": task_id,
            "conformsTo": {"@id": RO_CRATE_CONFORMS_TO},
            "hasPart": [{"@id": path} for path in file_ids],
            "additionalProperty": [
                {"@type": "PropertyValue", "name": "bundle_sha256", "value": bundle},
                {"@type": "PropertyValue", "name": "receipt_head", "value": head_hash},
                {"@type": "PropertyValue", "name": "receipt_scheme", "value": scheme},
            ],
        },
        {
            "@id": METADATA_NAME,
            "@type": "CreativeWork",
            "about": {"@id": "./"},
            "conformsTo": {"@id": RO_CRATE_CONFORMS_TO},
            "encodingFormat": "application/json",
        },
    ]
    for path in file_ids:
        graph.append(_file_entity(path, archive_files[path]))
    if manifest.get("created_at"):
        graph[0]["datePublished"] = manifest["created_at"]

    return {
        "@context": RO_CRATE_CONTEXT,
        "@graph": graph,
    }


def _is_safe_rel_id(value: str) -> bool:
    if not value or value.startswith("/") or "\\" in value:
        return False
    if ":" in value.split("/", 1)[0]:
        return False
    if not _SAFE_ID_RE.match(value):
        return False
    return ".." not in value.split("/")


def validate_rocrate(crate: Any, files: Mapping[str, bytes] | None = None) -> list[str]:
    """Validate RO-Crate structure locally; when ``files`` is supplied also
    check that every file is described and every sha256/contentSize matches.

    ``files`` is the archive file mapping excluding ``ro-crate-metadata.json``
    (a metadata entry is ignored if present).
    """
    errors: list[str] = []
    if not isinstance(crate, dict):
        return ["ro-crate metadata must be a JSON object"]
    context = crate.get("@context")
    contexts = context if isinstance(context, list) else [context]
    if not any(isinstance(c, str) and "w3id.org/ro/crate/" in c for c in contexts):
        errors.append("ro-crate metadata missing RO-Crate @context")
    graph = crate.get("@graph")
    if not isinstance(graph, list) or not graph:
        return errors + ["ro-crate metadata @graph must be a non-empty list"]

    by_id: dict[str, dict] = {}
    for i, entity in enumerate(graph):
        if not isinstance(entity, dict):
            errors.append(f"@graph[{i}] must be an object")
            continue
        eid = entity.get("@id")
        if not isinstance(eid, str) or not eid:
            errors.append(f"@graph[{i}] missing @id")
            continue
        if eid in by_id:
            errors.append(f"duplicate @id: {eid}")
        by_id[eid] = entity
        types = entity.get("@type")
        if isinstance(types, str):
            types = [types]
        if not isinstance(types, list) or not types:
            errors.append(f"entity {eid} missing @type")

    root = by_id.get("./")
    if root is None:
        errors.append("missing root dataset entity @id './'")
    else:
        rtypes = root.get("@type")
        if isinstance(rtypes, str):
            rtypes = [rtypes]
        if not isinstance(rtypes, list) or "Dataset" not in rtypes:
            errors.append("root entity './' must have @type Dataset")
        if not isinstance(root.get("hasPart"), list):
            errors.append("root entity './' must have hasPart list")

    descriptor = by_id.get(METADATA_NAME)
    if descriptor is None:
        errors.append(f"missing metadata descriptor entity {METADATA_NAME}")
    else:
        dtypes = descriptor.get("@type")
        if isinstance(dtypes, str):
            dtypes = [dtypes]
        if not isinstance(dtypes, list) or "CreativeWork" not in dtypes:
            errors.append(f"{METADATA_NAME} must have @type CreativeWork")
        about = descriptor.get("about")
        if not isinstance(about, dict) or about.get("@id") != "./":
            errors.append(f"{METADATA_NAME} must have about {{'@id': './'}}")

    file_entities: dict[str, dict] = {}
    for eid, entity in by_id.items():
        if eid in ("./", METADATA_NAME):
            continue
        types = entity.get("@type")
        if isinstance(types, str):
            types = [types]
        if not isinstance(types, list):
            types = []
        if "File" not in types:
            continue
        if not _is_safe_rel_id(eid):
            errors.append(f"unsafe file entity @id: {eid!r}")
        file_entities[eid] = entity
        digest = entity.get("sha256")
        if not isinstance(digest, str) or not _HEX64_RE.match(digest):
            errors.append(f"file entity {eid} has invalid sha256")
        size = entity.get("contentSize")
        if not isinstance(size, int) or isinstance(size, bool) or size < 0:
            errors.append(f"file entity {eid} has invalid contentSize")

    if root is not None and isinstance(root.get("hasPart"), list):
        part_ids = []
        for i, part in enumerate(root["hasPart"]):
            if not isinstance(part, dict) or not isinstance(part.get("@id"), str):
                errors.append(f"root hasPart[{i}] must be an object with @id")
                continue
            part_ids.append(part["@id"])
        if len(part_ids) != len(set(part_ids)):
            errors.append("root hasPart contains duplicate @id entries")
        for pid in part_ids:
            if pid not in file_entities:
                errors.append(f"root hasPart references unknown file entity: {pid}")
        for fid in file_entities:
            if fid not in part_ids:
                errors.append(f"file entity not listed in root hasPart: {fid}")

    if files is not None:
        actual = {k: v for k, v in files.items() if k != METADATA_NAME}
        for fid in file_entities:
            if fid not in actual:
                errors.append(f"file entity {fid} has no archive payload")
        for name, data in sorted(actual.items()):
            entity = file_entities.get(name)
            if entity is None:
                errors.append(f"archive file not described in RO-Crate: {name}")
                continue
            if entity.get("sha256") != _sha256(data):
                errors.append(f"sha256 mismatch for {name}")
            if entity.get("contentSize") != len(data):
                errors.append(f"contentSize mismatch for {name}")

        computed_bundle = _bundle_hash_from_archive_files(actual)
        if root is not None and computed_bundle is not None:
            props = root.get("additionalProperty")
            if isinstance(props, list):
                declared = None
                for prop in props:
                    if isinstance(prop, dict) and prop.get("name") == "bundle_sha256":
                        declared = prop.get("value")
                if declared is not None and declared != computed_bundle:
                    errors.append("declared bundle_sha256 does not match payload contents")

    return errors


@dataclass
class ElnValidationReport:
    ok: bool
    errors: list[str] = field(default_factory=list)
    files: int = 0
    bundle_sha256: str | None = None
    anchor_present: bool = False
    anchor_ok: bool | None = None

    def to_dict(self) -> dict:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "files": self.files,
            "bundle_sha256": self.bundle_sha256,
            "anchor_present": self.anchor_present,
            "anchor_ok": self.anchor_ok,
        }


def _read_archive(path: str | Path) -> dict[str, bytes]:
    src = Path(path)
    if not src.is_file():
        raise FileNotFoundError(f"eln archive not found: {src}")
    files: dict[str, bytes] = {}
    total = 0
    try:
        with zipfile.ZipFile(src, "r") as zf:
            infos = zf.infolist()
            if len(infos) > _MAX_ARCHIVE_ENTRIES:
                raise ValueError("eln archive has too many entries")
            for info in infos:
                name = info.filename
                if info.is_dir():
                    continue
                if (
                    not name
                    or name.startswith("/")
                    or "\\" in name
                    or ".." in name.split("/")
                    or ":" in name.split("/", 1)[0]
                ):
                    raise ValueError(f"unsafe archive path: {name!r}")
                if name in files:
                    raise ValueError(f"duplicate archive entry: {name}")
                if info.flag_bits & 0x1:
                    raise ValueError(f"encrypted archive entry not supported: {name}")
                total += info.file_size
                if total > _MAX_ARCHIVE_BYTES:
                    raise ValueError("eln archive exceeds size limit")
                files[name] = zf.read(info)
    except zipfile.BadZipFile as exc:
        raise ValueError(f"invalid .eln zip archive: {exc}") from exc
    return files


def _validate_archive_files(
    files: Mapping[str, bytes],
    *,
    require_anchor: bool = False,
) -> ElnValidationReport:
    errors: list[str] = []
    metadata_bytes = files.get(METADATA_NAME)
    if metadata_bytes is None:
        return ElnValidationReport(False, [f"missing {METADATA_NAME}"], files=len(files))
    try:
        crate = _json.loads(metadata_bytes.decode("utf-8"))
    except (UnicodeDecodeError, _json.JSONDecodeError) as exc:
        return ElnValidationReport(False, [f"invalid {METADATA_NAME}: {exc}"],
                                   files=len(files))
    crate_files = {k: v for k, v in files.items() if k != METADATA_NAME}
    errors.extend(validate_rocrate(crate, crate_files))

    for name in sorted(crate_files):
        if name != ANCHOR_NAME and not name.startswith(PAYLOAD_PREFIX):
            errors.append(f"unexpected top-level archive entry: {name}")
    for required in ("manifest.json", "events.jsonl", "receipt.json"):
        if PAYLOAD_PREFIX + required not in files:
            errors.append(f"archive missing {PAYLOAD_PREFIX}{required}")

    computed_bundle = _bundle_hash_from_archive_files(crate_files)
    anchor_present = ANCHOR_NAME in files
    anchor_ok: bool | None = None
    if anchor_present and computed_bundle is not None:
        try:
            proof = _json.loads(files[ANCHOR_NAME].decode("utf-8"))
        except (UnicodeDecodeError, _json.JSONDecodeError) as exc:
            errors.append(f"invalid {ANCHOR_NAME}: {exc}")
            anchor_ok = False
        else:
            result: AnchorVerifyResult = verify_anchor_proof(proof, computed_bundle)
            anchor_ok = result.ok
            if not result.ok:
                errors.extend(f"anchor: {e}" for e in result.errors)
    elif require_anchor and not anchor_present:
        errors.append("anchor proof required but absent")

    return ElnValidationReport(
        ok=not errors,
        errors=errors,
        files=len(files),
        bundle_sha256=computed_bundle,
        anchor_present=anchor_present,
        anchor_ok=anchor_ok,
    )


def validate_eln(path: str | Path, *, require_anchor: bool = False) -> ElnValidationReport:
    """Validate an ``.eln`` archive: zip safety, RO-Crate shape, hashes,
    payload presence and optional anchor proof binding."""
    try:
        files = _read_archive(path)
    except (FileNotFoundError, ValueError) as exc:
        return ElnValidationReport(False, [str(exc)])
    return _validate_archive_files(files, require_anchor=require_anchor)


def _deterministic_zip_bytes(files: Mapping[str, bytes]) -> bytes:
    import io

    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_STORED) as zf:
        for name in sorted(files):
            info = zipfile.ZipInfo(filename=name, date_time=_FIXED_ZIP_TIME)
            info.compress_type = zipfile.ZIP_STORED
            info.create_system = 3
            info.external_attr = 0o100644 << 16
            zf.writestr(info, files[name])
    return buf.getvalue()


def export_eln(
    run_dir: str | Path,
    out_path: str | Path | None = None,
    *,
    anchor_provider=None,
) -> dict:
    """Export a run envelope and its evidence as a deterministic ``.eln``.

    If ``anchor_provider`` is supplied it must implement
    :class:`dirgha_science.anchor.AnchorProvider`; its proof is stored as
    ``anchor-proof.json`` and binds the payload bundle hash.
    """
    payload = collect_payload_files(run_dir)
    bundle = bundle_hash(payload)
    anchor_proof = None
    if anchor_provider is not None:
        anchor_proof = anchor_provider.create(bundle)
        verification = anchor_provider.verify(anchor_proof, bundle)
        if not verification.ok:
            raise ValueError("anchor provider produced an invalid proof: "
                             + "; ".join(verification.errors))

    metadata = build_rocrate_metadata(payload, anchor_proof=anchor_proof)
    archive_files: dict[str, bytes] = {
        PAYLOAD_PREFIX + rel: data for rel, data in payload.items()
    }
    if anchor_proof is not None:
        archive_files[ANCHOR_NAME] = (
            _json.dumps(anchor_proof, indent=2, sort_keys=True) + "\n"
        ).encode("utf-8")
    metadata_bytes = (_json.dumps(metadata, indent=2, sort_keys=True) + "\n").encode("utf-8")
    archive_files[METADATA_NAME] = metadata_bytes

    errors = validate_rocrate(metadata, {k: v for k, v in archive_files.items()
                                         if k != METADATA_NAME})
    if errors:
        raise ValueError("generated RO-Crate metadata invalid: " + "; ".join(errors))

    if out_path is not None:
        dest = Path(out_path)
    else:
        run_path = Path(run_dir)
        dest = run_path.parent / (run_path.name + ".eln")
    dest.parent.mkdir(parents=True, exist_ok=True)
    archive_bytes = _deterministic_zip_bytes(archive_files)
    dest.write_bytes(archive_bytes)
    return {
        "path": str(dest),
        "bundle_sha256": bundle,
        "archive_sha256": _sha256(archive_bytes),
        "entries": sorted(archive_files),
        "anchor_scheme": anchor_proof.get("scheme") if anchor_proof else None,
        "anchor_proof": anchor_proof,
    }


def import_eln(
    eln_path: str | Path,
    dest_run_dir: str | Path,
    *,
    overwrite: bool = False,
    require_valid_chain: bool = True,
    require_anchor: bool = False,
) -> dict:
    """Import an ``.eln`` archive back into a run directory and records.

    Validates the archive before writing anything; fails closed on tampered
    hashes, unsafe zip paths, an invalid anchor proof or (by default) a broken
    envelope hash chain. Returns structured run/evidence records alongside the
    extracted run directory.
    """
    files = _read_archive(eln_path)
    report = _validate_archive_files(files, require_anchor=require_anchor)
    if not report.ok:
        raise ValueError("invalid .eln archive: " + "; ".join(report.errors))

    dest = Path(dest_run_dir)
    if dest.exists() and any(dest.iterdir()) and not overwrite:
        raise FileExistsError(f"destination is not empty: {dest}")
    dest.mkdir(parents=True, exist_ok=True)

    for name, data in sorted(files.items()):
        if not name.startswith(PAYLOAD_PREFIX):
            continue
        rel = name[len(PAYLOAD_PREFIX):]
        target = dest / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)

    chain = verify_run(dest)
    if require_valid_chain and not chain.ok:
        raise ValueError("imported run chain invalid: " + "; ".join(chain.errors))

    manifest = _json.loads((dest / "manifest.json").read_text(encoding="utf-8"))
    receipt = _json.loads((dest / "receipt.json").read_text(encoding="utf-8"))
    events = [
        _json.loads(line)
        for line in (dest / "events.jsonl").read_text(encoding="utf-8").splitlines()
        if line.strip()
    ]
    evidence = [
        {"path": rel[len(PAYLOAD_PREFIX):], "sha256": _sha256(data), "bytes": len(data)}
        for rel, data in sorted(files.items())
        if rel.startswith(PAYLOAD_PREFIX + "evidence/")
    ]
    anchor_proof = None
    if ANCHOR_NAME in files:
        anchor_proof = _json.loads(files[ANCHOR_NAME].decode("utf-8"))
    return {
        "run_dir": str(dest),
        "bundle_sha256": report.bundle_sha256,
        "run": {
            "task_id": manifest.get("task_id"),
            "agent": manifest.get("agent"),
            "model": manifest.get("model"),
            "created_at": manifest.get("created_at"),
            "head_hash": receipt.get("head_hash"),
            "scheme": receipt.get("scheme"),
            "chain_verified": chain.ok,
            "trust": chain.trust,
        },
        "events": events,
        "evidence": evidence,
        "anchor_proof": anchor_proof,
    }
