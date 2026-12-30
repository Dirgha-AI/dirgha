"""Content-addressed artifact store and offline provenance export.

A store pins every artifact by ``sha256`` and byte size in a deterministic
``manifest.json``. Payloads live either next to the manifest (``storage:
"file"``) or in an optional content-addressed directory (``storage: "cas"``)
where blobs are named by digest and identical content is stored once.

Verification re-hashes every payload from disk and fails closed on missing,
truncated, swapped, duplicated, or malformed entries. No network is used.

Exports are deterministic: repeated exports of the same store are byte
identical and carry a stable bundle hash. Two interchange formats are
produced without third-party dependencies:

* RO-Crate directory (``ro-crate-metadata.json`` + ``manifest.json`` +
  ``data/`` payloads + ``provenance.jsonld``)
* PROV JSON-LD document (``prov:Entity`` / ``prov:Activity`` /
  ``prov:SoftwareAgent`` graph)

Only the Python standard library is used.
"""
from __future__ import annotations

import hashlib
import json
import mimetypes
import os
import re
import tempfile
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

from . import __version__
from .task import canonical_json, sha256_bytes

__all__ = [
    "ArtifactError",
    "ArtifactStore",
    "ArtifactVerifyReport",
    "DuplicateArtifactError",
    "ManifestError",
    "RocrateValidationReport",
    "MANIFEST_NAME",
    "ROCRATE_CONTEXT",
    "ROCRATE_CONFORMS_TO",
    "SCHEMA",
    "bundle_hash",
    "build_prov_jsonld",
    "export_prov_jsonld",
    "export_rocrate",
    "validate_rocrate",
    "verify_store",
]

SCHEMA = "dirgha-science.artifacts.v1"
MANIFEST_NAME = "manifest.json"
ROCRATE_METADATA_NAME = "ro-crate-metadata.json"
ROCRATE_CONTEXT = "https://w3id.org/ro/crate/1.1/context"
ROCRATE_CONFORMS_TO = "https://w3id.org/ro/crate/1.1"
PROV_CONTEXT = "http://www.w3.org/ns/prov#"
_SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
_ROCRATE_CONTEXT_RE = re.compile(r"^https://w3id\.org/ro/crate/\d+\.\d+/context$")
_ROCRATE_CONFORMS_RE = re.compile(r"^https://w3id\.org/ro/crate/\d+\.\d+$")


class ArtifactError(ValueError):
    """Base error for artifact store and provenance export failures."""


class DuplicateArtifactError(ArtifactError):
    """An artifact id or logical path is already pinned in the manifest."""


class ManifestError(ArtifactError):
    """The on-disk manifest is malformed or violates store invariants."""


def _validate_relpath(path: Any) -> str:
    if not isinstance(path, str) or not path.strip():
        raise ArtifactError("artifact path must be a non-empty string")
    if "\x00" in path or "\\" in path:
        raise ArtifactError(f"invalid artifact path: {path!r}")
    if path.startswith("/"):
        raise ArtifactError(f"artifact path must be relative: {path!r}")
    pure = PurePosixPath(path)
    parts = pure.parts
    if not parts or any(part in ("", ".", "..") for part in parts):
        raise ArtifactError(f"invalid artifact path: {path!r}")
    normalized = pure.as_posix()
    if normalized.startswith("../") or normalized == "..":
        raise ArtifactError(f"artifact path escapes store: {path!r}")
    return normalized


def _validate_sha(value: Any) -> str:
    if not isinstance(value, str) or not _SHA256_RE.match(value):
        raise ArtifactError(f"sha256 must be 64 lowercase hex characters: {value!r}")
    return value


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(dir=str(path.parent), prefix=".tmp-artifact-")
    try:
        with os.fdopen(fd, "wb") as handle:
            handle.write(data)
        os.replace(tmp_name, path)
    except BaseException:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise


def _json_bytes(obj: Any) -> bytes:
    return (json.dumps(obj, indent=2, sort_keys=True, ensure_ascii=True) + "\n").encode("utf-8")


def _normalize_manifest(manifest: dict[str, Any]) -> dict[str, Any]:
    artifacts = manifest.get("artifacts") if isinstance(manifest, dict) else None
    if not isinstance(artifacts, list):
        artifacts = []
    ordered = sorted(
        (entry for entry in artifacts if isinstance(entry, dict)),
        key=lambda entry: (str(entry.get("path", "")), str(entry.get("id", ""))),
    )
    return {"schema": SCHEMA, "artifacts": ordered}


def _manifest_pin(manifest: dict[str, Any]) -> str:
    return sha256_bytes(canonical_json(_normalize_manifest(manifest)))


def _check_manifest(manifest: Any) -> list[str]:
    errors: list[str] = []
    if not isinstance(manifest, dict):
        return ["manifest must be a JSON object"]
    if manifest.get("schema") != SCHEMA:
        errors.append(f"unsupported manifest schema: {manifest.get('schema')!r}")
    artifacts = manifest.get("artifacts")
    if not isinstance(artifacts, list):
        errors.append("manifest.artifacts must be a list")
        return errors
    seen_paths: set[str] = set()
    seen_ids: set[str] = set()
    for index, entry in enumerate(artifacts):
        if not isinstance(entry, dict):
            errors.append(f"artifact[{index}] must be an object")
            continue
        raw_path = entry.get("path")
        try:
            norm_path = _validate_relpath(raw_path)
        except ArtifactError as exc:
            errors.append(f"artifact[{index}]: {exc}")
            norm_path = None
        if norm_path is not None:
            if norm_path in seen_paths:
                errors.append(f"duplicate artifact path: {norm_path}")
            seen_paths.add(norm_path)
        artifact_id = entry.get("id")
        if not isinstance(artifact_id, str) or not artifact_id.strip():
            errors.append(f"artifact[{index}]: id must be a non-empty string")
        elif artifact_id in seen_ids:
            errors.append(f"duplicate artifact id: {artifact_id}")
        else:
            seen_ids.add(artifact_id)
        try:
            _validate_sha(entry.get("sha256"))
        except ArtifactError as exc:
            errors.append(f"artifact[{index}]: {exc}")
        size = entry.get("size")
        if isinstance(size, bool) or not isinstance(size, int) or size < 0:
            errors.append(f"artifact[{index}]: size must be a non-negative integer")
        if "media_type" in entry and not isinstance(entry.get("media_type"), str):
            errors.append(f"artifact[{index}]: media_type must be a string")
        if entry.get("storage") not in ("file", "cas"):
            errors.append(f"artifact[{index}]: storage must be 'file' or 'cas'")
    return errors


@dataclass
class ArtifactVerifyReport:
    ok: bool
    errors: list[str] = field(default_factory=list)
    checked: int = 0
    manifest_sha256: str | None = None

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "errors": self.errors,
            "checked": self.checked,
            "manifest_sha256": self.manifest_sha256,
        }


class ArtifactStore:
    """Manifest-pinned artifact store with an optional content-addressed dir.

    ``root`` holds ``manifest.json`` and, in file mode, the payload files at
    their logical paths. When ``cas_dir`` is supplied payloads are written to
    ``<cas_dir>/sha256/<digest>`` and identical content is deduplicated.
    """

    def __init__(self, root: str | Path, cas_dir: str | Path | None = None) -> None:
        self.root = Path(root)
        self.cas_dir = Path(cas_dir) if cas_dir is not None else None
        self._manifest: dict[str, Any] = {"schema": SCHEMA, "artifacts": []}
        manifest_path = self.root / MANIFEST_NAME
        if manifest_path.is_file():
            try:
                loaded = json.loads(manifest_path.read_text(encoding="utf-8"))
            except (OSError, json.JSONDecodeError) as exc:
                raise ManifestError(f"invalid manifest {manifest_path}: {exc}") from exc
            errors = _check_manifest(loaded)
            if errors:
                raise ManifestError("invalid manifest: " + "; ".join(errors))
            self._manifest = _normalize_manifest(loaded)

    @property
    def manifest_path(self) -> Path:
        return self.root / MANIFEST_NAME

    def manifest(self) -> dict[str, Any]:
        return _normalize_manifest(self._manifest)

    def entries(self) -> list[dict[str, Any]]:
        return [dict(entry) for entry in self.manifest()["artifacts"]]

    def manifest_sha256(self) -> str:
        return _manifest_pin(self._manifest)

    def _save(self) -> None:
        self._manifest = _normalize_manifest(self._manifest)
        _atomic_write_bytes(self.manifest_path, _json_bytes(self._manifest))

    def add_bytes(
        self,
        logical_path: str,
        data: bytes,
        *,
        artifact_id: str | None = None,
        media_type: str | None = None,
    ) -> dict[str, Any]:
        if not isinstance(data, (bytes, bytearray)):
            raise TypeError(f"data must be bytes, got {type(data).__name__}")
        payload = bytes(data)
        norm = _validate_relpath(logical_path)
        ident = norm if artifact_id is None else artifact_id
        if not isinstance(ident, str) or not ident.strip():
            raise ArtifactError("artifact id must be a non-empty string")
        for existing in self._manifest["artifacts"]:
            if existing.get("path") == norm:
                raise DuplicateArtifactError(f"duplicate artifact path: {norm}")
            if existing.get("id") == ident:
                raise DuplicateArtifactError(f"duplicate artifact id: {ident}")
        digest = hashlib.sha256(payload).hexdigest()
        size = len(payload)
        resolved_type = media_type or mimetypes.guess_type(norm)[0] or "application/octet-stream"
        if self.cas_dir is not None:
            storage = "cas"
            blob = self.cas_dir / "sha256" / digest
            if blob.is_file():
                existing_data = blob.read_bytes()
                if hashlib.sha256(existing_data).hexdigest() != digest or len(existing_data) != size:
                    raise ArtifactError(f"existing CAS blob is corrupt: {digest}")
            else:
                _atomic_write_bytes(blob, payload)
        else:
            storage = "file"
            _atomic_write_bytes(self.root / norm, payload)
        entry = {
            "id": ident,
            "path": norm,
            "sha256": digest,
            "size": size,
            "media_type": resolved_type,
            "storage": storage,
        }
        self._manifest["artifacts"].append(entry)
        self._save()
        return dict(entry)

    def add_file(
        self,
        logical_path: str,
        source: str | Path,
        *,
        artifact_id: str | None = None,
        media_type: str | None = None,
    ) -> dict[str, Any]:
        data = Path(source).read_bytes()
        return self.add_bytes(
            logical_path,
            data,
            artifact_id=artifact_id,
            media_type=media_type,
        )


def _resolve_payload(entry: dict[str, Any], root: Path, cas_dir: Path | None) -> Path:
    if entry["storage"] == "cas":
        base = cas_dir if cas_dir is not None else root / "cas"
        return base / "sha256" / entry["sha256"]
    return root / entry["path"]


def verify_store(
    store_dir: str | Path,
    *,
    cas_dir: str | Path | None = None,
    expected_manifest_sha256: str | None = None,
) -> ArtifactVerifyReport:
    """Re-hash every pinned artifact and fail closed on any mismatch."""

    root = Path(store_dir)
    cas = Path(cas_dir) if cas_dir is not None else None
    manifest_path = root / MANIFEST_NAME
    if not manifest_path.is_file():
        return ArtifactVerifyReport(False, ["missing manifest.json"])
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return ArtifactVerifyReport(False, [f"invalid manifest.json: {exc}"])
    errors = _check_manifest(manifest)
    pin: str | None = None
    if isinstance(manifest, dict) and not errors:
        pin = _manifest_pin(manifest)
    elif isinstance(manifest, dict) and isinstance(manifest.get("artifacts"), list):
        # Still expose a pin for diagnostics when entries are structurally valid
        # enough to sort; verification already failed above.
        try:
            pin = _manifest_pin(manifest)
        except Exception:  # noqa: BLE001 - diagnostic only
            pin = None
    if expected_manifest_sha256 is not None:
        if not isinstance(expected_manifest_sha256, str) or not _SHA256_RE.match(expected_manifest_sha256):
            errors.append("expected_manifest_sha256 must be 64 lowercase hex characters")
        elif pin is None:
            errors.append("cannot check manifest pin: manifest is malformed")
        elif pin != expected_manifest_sha256:
            errors.append("manifest sha256 mismatch vs pinned value")

    checked = 0
    if isinstance(manifest, dict) and isinstance(manifest.get("artifacts"), list):
        for index, entry in enumerate(manifest["artifacts"]):
            if not isinstance(entry, dict):
                continue
            try:
                norm = _validate_relpath(entry.get("path"))
                digest = _validate_sha(entry.get("sha256"))
            except ArtifactError:
                continue
            size = entry.get("size")
            if isinstance(size, bool) or not isinstance(size, int) or size < 0:
                continue
            if entry.get("storage") not in ("file", "cas"):
                continue
            payload_path = _resolve_payload(
                {"storage": entry["storage"], "path": norm, "sha256": digest},
                root,
                cas,
            )
            if not payload_path.is_file():
                errors.append(f"missing artifact: {norm}")
                continue
            try:
                payload = payload_path.read_bytes()
            except OSError as exc:
                errors.append(f"unreadable artifact {norm}: {exc}")
                continue
            actual_size = len(payload)
            actual_digest = hashlib.sha256(payload).hexdigest()
            if actual_size != size:
                errors.append(f"size mismatch for {norm}: expected {size}, got {actual_size}")
            if actual_digest != digest:
                errors.append(f"sha256 mismatch for {norm}: expected {digest}, got {actual_digest}")
            checked += 1
    return ArtifactVerifyReport(ok=not errors, errors=errors, checked=checked, manifest_sha256=pin)


def _load_verified_entries(
    store_dir: str | Path,
    cas_dir: str | Path | None,
) -> tuple[Path, Path | None, dict[str, Any], list[dict[str, Any]], str]:
    root = Path(store_dir)
    cas = Path(cas_dir) if cas_dir is not None else None
    report = verify_store(root, cas_dir=cas)
    if not report.ok:
        raise ArtifactError("artifact store verification failed: " + "; ".join(report.errors))
    manifest = _normalize_manifest(json.loads((root / MANIFEST_NAME).read_text(encoding="utf-8")))
    assert report.manifest_sha256 is not None
    return root, cas, manifest, manifest["artifacts"], report.manifest_sha256


def build_prov_jsonld(
    entries: list[dict[str, Any]],
    manifest_sha256: str,
    *,
    name: str | None = None,
    created: str | None = None,
) -> dict[str, Any]:
    """Build a deterministic PROV JSON-LD document for pinned artifacts."""

    by_digest: dict[str, dict[str, Any]] = {}
    for entry in sorted(entries, key=lambda item: item["path"]):
        group = by_digest.setdefault(
            entry["sha256"],
            {"sha256": entry["sha256"], "size": entry["size"], "paths": [], "media_types": []},
        )
        group["paths"].append(entry["path"])
        media_type = entry.get("media_type", "application/octet-stream")
        if media_type not in group["media_types"]:
            group["media_types"].append(media_type)
    digest_order = sorted(by_digest)
    entity_ids = [f"urn:sha256:{digest}" for digest in digest_order]
    activity_id = "urn:dirgha:activity:provenance-export"
    agent_id = "urn:dirgha:agent:dirgha-science"
    bundle_id = f"urn:dirgha:bundle:{manifest_sha256}"

    activity: dict[str, Any] = {
        "@id": activity_id,
        "@type": "prov:Activity",
        "prov:wasAssociatedWith": {"@id": agent_id},
        "prov:used": [{"@id": entity_id} for entity_id in entity_ids],
    }
    if created is not None:
        activity["prov:endedAtTime"] = created
    bundle: dict[str, Any] = {
        "@id": bundle_id,
        "@type": "prov:Entity",
        "prov:wasGeneratedBy": {"@id": activity_id},
        "manifestSha256": manifest_sha256,
        "prov:hadMember": [{"@id": entity_id} for entity_id in entity_ids],
    }
    if name is not None:
        bundle["name"] = name
    agent: dict[str, Any] = {
        "@id": agent_id,
        "@type": "prov:SoftwareAgent",
        "name": "dirgha-science",
        "version": __version__,
    }
    graph: list[dict[str, Any]] = [agent, activity, bundle]
    for digest in digest_order:
        group = by_digest[digest]
        graph.append(
            {
                "@id": f"urn:sha256:{digest}",
                "@type": "prov:Entity",
                "sha256": digest,
                "size": group["size"],
                "path": sorted(group["paths"]),
                "mediaType": sorted(group["media_types"]),
            }
        )
    return {
        "@context": {
            "prov": PROV_CONTEXT,
            "xsd": "http://www.w3.org/2001/XMLSchema#",
            "name": "http://schema.org/name",
            "version": "urn:dirgha:vocab:version",
            "sha256": "urn:dirgha:vocab:sha256",
            "size": "urn:dirgha:vocab:size",
            "path": "urn:dirgha:vocab:path",
            "mediaType": "urn:dirgha:vocab:mediaType",
            "manifestSha256": "urn:dirgha:vocab:manifestSha256",
        },
        "@graph": graph,
    }


def export_prov_jsonld(
    store_dir: str | Path,
    out_file: str | Path,
    *,
    cas_dir: str | Path | None = None,
    name: str | None = None,
    created: str | None = None,
) -> dict[str, Any]:
    """Write a deterministic PROV JSON-LD document for a verified store."""

    _root, _cas, _manifest, entries, pin = _load_verified_entries(store_dir, cas_dir)
    document = build_prov_jsonld(entries, pin, name=name, created=created)
    data = _json_bytes(document)
    out = Path(out_file)
    _atomic_write_bytes(out, data)
    return {
        "path": str(out),
        "sha256": hashlib.sha256(data).hexdigest(),
        "manifest_sha256": pin,
        "entities": len({entry["sha256"] for entry in entries}),
    }


def _file_entity(
    rel_id: str,
    *,
    name: str,
    media_type: str,
    data: bytes,
) -> dict[str, Any]:
    return {
        "@id": rel_id,
        "@type": "File",
        "name": name,
        "encodingFormat": media_type,
        "contentSize": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
    }


def export_rocrate(
    store_dir: str | Path,
    out_dir: str | Path,
    *,
    cas_dir: str | Path | None = None,
    name: str | None = None,
    description: str | None = None,
    include_prov: bool = True,
    created: str | None = None,
) -> dict[str, Any]:
    """Export a verified store as a deterministic RO-Crate directory."""

    root, cas, _manifest, entries, pin = _load_verified_entries(store_dir, cas_dir)
    out = Path(out_dir)
    if out.exists():
        if not out.is_dir():
            raise ArtifactError(f"export target is not a directory: {out}")
        if any(out.iterdir()):
            raise ArtifactError(f"export target must be empty: {out}")
    else:
        out.mkdir(parents=True, exist_ok=True)

    manifest_bytes = _json_bytes({"schema": SCHEMA, "artifacts": entries})
    _atomic_write_bytes(out / MANIFEST_NAME, manifest_bytes)
    file_entities: dict[str, dict[str, Any]] = {
        MANIFEST_NAME: _file_entity(
            MANIFEST_NAME,
            name="Artifact manifest",
            media_type="application/json",
            data=manifest_bytes,
        )
    }
    for entry in entries:
        source = _resolve_payload(entry, root, cas)
        payload = source.read_bytes()
        if len(payload) != entry["size"] or hashlib.sha256(payload).hexdigest() != entry["sha256"]:
            raise ArtifactError(f"artifact changed during export: {entry['path']}")
        rel_id = f"data/{entry['path']}"
        _atomic_write_bytes(out / rel_id, payload)
        file_entities[rel_id] = _file_entity(
            rel_id,
            name=entry["path"],
            media_type=entry.get("media_type", "application/octet-stream"),
            data=payload,
        )

    if include_prov:
        prov_doc = build_prov_jsonld(entries, pin, name=name, created=created)
        prov_bytes = _json_bytes(prov_doc)
        _atomic_write_bytes(out / "provenance.jsonld", prov_bytes)
        file_entities["provenance.jsonld"] = _file_entity(
            "provenance.jsonld",
            name="PROV JSON-LD provenance",
            media_type="application/ld+json",
            data=prov_bytes,
        )

    dataset_name = name or f"Dirgha Science artifact bundle {pin[:12]}"
    dataset_description = (
        description
        or "Content-addressed artifact bundle exported by dirgha-science."
    )
    part_ids = sorted(file_entities)
    graph: list[dict[str, Any]] = [
        {
            "@id": ROCRATE_METADATA_NAME,
            "@type": "CreativeWork",
            "about": {"@id": "./"},
            "conformsTo": {"@id": ROCRATE_CONFORMS_TO},
        },
        {
            "@id": "./",
            "@type": "Dataset",
            "name": dataset_name,
            "description": dataset_description,
            "hasPart": [{"@id": rel_id} for rel_id in part_ids],
        },
        {
            "@id": "#export",
            "@type": "CreateAction",
            "name": "Export content-addressed artifact bundle",
            "agent": {"@id": "#dirgha-science"},
            "object": [{"@id": rel_id} for rel_id in part_ids],
            "result": {"@id": "./"},
        },
        {
            "@id": "#dirgha-science",
            "@type": "SoftwareApplication",
            "name": "dirgha-science",
            "version": __version__,
        },
    ]
    if created is not None:
        graph[1]["datePublished"] = created
    for rel_id in part_ids:
        graph.append(file_entities[rel_id])
    metadata = {
        "@context": ROCRATE_CONTEXT,
        "@graph": graph,
    }
    _atomic_write_bytes(out / ROCRATE_METADATA_NAME, _json_bytes(metadata))

    validation = validate_rocrate(out)
    if not validation.ok:
        raise ArtifactError(
            "exported RO-Crate failed structural validation: " + "; ".join(validation.errors)
        )
    return {
        "out_dir": str(out),
        "manifest_sha256": pin,
        "bundle_sha256": bundle_hash(out),
        "artifacts": len(entries),
        "files": sorted(
            path.relative_to(out).as_posix() for path in out.rglob("*") if path.is_file()
        ),
    }


def bundle_hash(directory: str | Path) -> str:
    """Stable hash over relative paths, sizes and content digests of a tree."""

    root = Path(directory)
    if not root.is_dir():
        raise ArtifactError(f"bundle directory does not exist: {root}")
    files: list[Path] = []
    for path in root.rglob("*"):
        if path.is_symlink():
            raise ArtifactError(f"symlinks are not allowed in bundles: {path}")
        if path.is_file():
            files.append(path)
    digest = hashlib.sha256()
    for path in sorted(files, key=lambda item: item.relative_to(root).as_posix()):
        rel = path.relative_to(root).as_posix()
        data = path.read_bytes()
        digest.update(rel.encode("utf-8"))
        digest.update(b"\x00")
        digest.update(str(len(data)).encode("ascii"))
        digest.update(b"\x00")
        digest.update(hashlib.sha256(data).hexdigest().encode("ascii"))
        digest.update(b"\n")
    return digest.hexdigest()


@dataclass
class RocrateValidationReport:
    ok: bool
    errors: list[str] = field(default_factory=list)
    files_checked: int = 0

    def to_dict(self) -> dict[str, Any]:
        return {
            "ok": self.ok,
            "errors": self.errors,
            "files_checked": self.files_checked,
        }


def _ref_id(value: Any) -> str | None:
    if isinstance(value, dict) and isinstance(value.get("@id"), str):
        return value["@id"]
    return None


def _types(entity: dict[str, Any]) -> set[str]:
    raw = entity.get("@type")
    if isinstance(raw, str):
        return {raw}
    if isinstance(raw, list):
        return {item for item in raw if isinstance(item, str)}
    return set()


def validate_rocrate(crate_dir: str | Path) -> RocrateValidationReport:
    """Offline structural validator for an exported RO-Crate directory."""

    root = Path(crate_dir)
    errors: list[str] = []
    metadata_path = root / ROCRATE_METADATA_NAME
    if not metadata_path.is_file():
        return RocrateValidationReport(False, ["missing ro-crate-metadata.json"])
    try:
        metadata = json.loads(metadata_path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        return RocrateValidationReport(False, [f"invalid ro-crate-metadata.json: {exc}"])
    if not isinstance(metadata, dict):
        return RocrateValidationReport(False, ["ro-crate-metadata.json must be a JSON object"])
    context = metadata.get("@context")
    if not isinstance(context, str) or not _ROCRATE_CONTEXT_RE.match(context):
        errors.append(f"invalid @context: {context!r}")
    graph = metadata.get("@graph")
    if not isinstance(graph, list) or not graph:
        errors.append("@graph must be a non-empty list")
        return RocrateValidationReport(False, errors)

    entities: dict[str, dict[str, Any]] = {}
    for index, entity in enumerate(graph):
        if not isinstance(entity, dict):
            errors.append(f"@graph[{index}] must be an object")
            continue
        entity_id = entity.get("@id")
        if not isinstance(entity_id, str) or not entity_id.strip():
            errors.append(f"@graph[{index}] missing @id")
            continue
        if entity_id in entities:
            errors.append(f"duplicate entity @id: {entity_id}")
            continue
        entities[entity_id] = entity

    descriptor = entities.get(ROCRATE_METADATA_NAME)
    if descriptor is None:
        errors.append("missing metadata descriptor entity")
    else:
        if "CreativeWork" not in _types(descriptor):
            errors.append("metadata descriptor must have @type CreativeWork")
        if _ref_id(descriptor.get("about")) != "./":
            errors.append("metadata descriptor about must reference './'")
        conforms = _ref_id(descriptor.get("conformsTo"))
        if not isinstance(conforms, str) or not _ROCRATE_CONFORMS_RE.match(conforms):
            errors.append("metadata descriptor conformsTo must reference the RO-Crate spec")

    dataset = entities.get("./")
    has_part: list[Any] = []
    if dataset is None:
        errors.append("missing root dataset entity './'")
    else:
        if "Dataset" not in _types(dataset):
            errors.append("root entity './' must have @type Dataset")
        raw_parts = dataset.get("hasPart")
        if not isinstance(raw_parts, list):
            errors.append("root dataset hasPart must be a list")
        else:
            has_part = raw_parts

    part_ids: set[str] = set()
    files_checked = 0
    for index, part in enumerate(has_part):
        rel_id = _ref_id(part)
        if rel_id is None:
            errors.append(f"hasPart[{index}] must be an object with @id")
            continue
        if rel_id in part_ids:
            errors.append(f"duplicate hasPart entry: {rel_id}")
            continue
        part_ids.add(rel_id)
        if rel_id == ROCRATE_METADATA_NAME:
            errors.append("hasPart must not list ro-crate-metadata.json")
            continue
        try:
            norm = _validate_relpath(rel_id)
        except ArtifactError as exc:
            errors.append(f"hasPart[{index}]: {exc}")
            continue
        file_entity = entities.get(rel_id)
        if file_entity is None:
            errors.append(f"hasPart entity missing from @graph: {rel_id}")
            continue
        if "File" not in _types(file_entity):
            errors.append(f"hasPart entity must have @type File: {rel_id}")
        path = root / norm
        if not path.is_file():
            errors.append(f"missing crate file: {rel_id}")
            continue
        data = path.read_bytes()
        files_checked += 1
        expected_sha = file_entity.get("sha256")
        actual_sha = hashlib.sha256(data).hexdigest()
        if not isinstance(expected_sha, str) or expected_sha != actual_sha:
            errors.append(f"sha256 mismatch for {rel_id}")
        expected_size = file_entity.get("contentSize")
        if isinstance(expected_size, bool) or not isinstance(expected_size, int) or expected_size != len(data):
            errors.append(f"contentSize mismatch for {rel_id}")

    actual_files: set[str] = set()
    for path in root.rglob("*"):
        if path.is_symlink():
            errors.append(f"symlink not allowed in crate: {path.relative_to(root).as_posix()}")
            continue
        if not path.is_file():
            continue
        rel = path.relative_to(root).as_posix()
        if rel == ROCRATE_METADATA_NAME:
            continue
        actual_files.add(rel)
        if rel not in part_ids:
            errors.append(f"unlisted file in crate: {rel}")

    for entity_id, entity in entities.items():
        if "File" in _types(entity) and entity_id not in part_ids:
            errors.append(f"File entity not listed in hasPart: {entity_id}")

    return RocrateValidationReport(ok=not errors, errors=errors, files_checked=files_checked)
