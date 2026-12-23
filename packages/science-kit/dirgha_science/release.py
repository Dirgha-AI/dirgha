"""Deterministic release pack: SBOM, licence scan, signed manifest, review pack.

No network. Everything is derived from repository metadata and files on disk so
two builds from the same tree produce byte-identical artifacts. The release
manifest is Ed25519-signed through the repository's signing primitives and
verified offline; any tamper or missing signature fails closed.
"""
from __future__ import annotations

import hashlib
import json
import re
import tomllib
from dataclasses import dataclass, field
from pathlib import Path

from . import __version__, signing
from .anchor import create_anchor, verify_anchor, bundle_hash
from .task import canonical_json, sha256_bytes

MANIFEST_SCHEMA = "dirgha-release-manifest-v1"
SIGNATURE_SCHEMA = "dirgha-release-signature-v1"
SBOM_SCHEMA = "dirgha-sbom-v1"
LICENSE_SCAN_SCHEMA = "dirgha-license-scan-v1"
EVIDENCE_INDEX_SCHEMA = "dirgha-evidence-index-v1"

ALLOWED_LICENSES = {
    "Apache-2.0",
    "MIT",
    "BSD-2-Clause",
    "BSD-3-Clause",
    "MPL-2.0",
    "ISC",
    "0BSD",
}
DENIED_MARKERS = (
    ("AGPL", "AGPL"),
    ("LGPL", "LGPL"),
    ("GPL", "GPL"),
    ("SSPL", "SSPL"),
    ("Server Side Public License", "SSPL"),
    ("Business Source License", "BUSL"),
    ("BUSL", "BUSL"),
    ("Elastic License", "Elastic"),
    ("Elastic-2.0", "Elastic"),
    ("FSL-", "FSL"),
    ("Commons Clause", "Commons-Clause"),
)

RELEASE_NOTES = [
    "Offline deterministic release pack; generated without network access.",
    "No clinical, medical-device, or GxP compliance claims are made.",
]


def repo_root_default() -> Path:
    return Path(__file__).resolve().parents[1]


def _load_pyproject(repo_root: str | Path) -> dict:
    path = Path(repo_root) / "pyproject.toml"
    if not path.is_file():
        raise FileNotFoundError(f"pyproject.toml not found under {repo_root}")
    return tomllib.loads(path.read_text(encoding="utf-8"))


def _license_id(value) -> str:
    if isinstance(value, str):
        return value.strip()
    if isinstance(value, dict):
        if value.get("text"):
            return str(value["text"]).strip()
        if value.get("file"):
            return f"file:{value['file']}"
    return ""


def _detect_license_from_file(repo_root: Path, filename: str) -> str:
    p = repo_root / filename
    if not p.is_file():
        return ""
    text = p.read_text(encoding="utf-8", errors="replace")
    if "Apache License" in text and "Version 2.0" in text:
        return "Apache-2.0"
    if "MIT License" in text or "Permission is hereby granted, free of charge" in text:
        return "MIT"
    if "GNU AFFERO GENERAL PUBLIC LICENSE" in text:
        return "AGPL-3.0"
    if "GNU LESSER GENERAL PUBLIC LICENSE" in text:
        return "LGPL"
    if "GNU GENERAL PUBLIC LICENSE" in text:
        return "GPL"
    return ""


def collect_metadata(repo_root: str | Path | None = None) -> dict:
    root = Path(repo_root) if repo_root else repo_root_default()
    data = _load_pyproject(root)
    project = data.get("project", {})
    raw_license = project.get("license")
    spdx = _license_id(raw_license)
    if spdx.startswith("file:"):
        spdx = _detect_license_from_file(root, spdx[len("file:"):]) or spdx
    deps = list(project.get("dependencies") or [])
    optional = {k: list(v or []) for k, v in sorted((project.get("optional-dependencies") or {}).items())}
    return {
        "name": project.get("name", "unknown"),
        "version": project.get("version", "0.0.0"),
        "module_version": __version__,
        "license": spdx,
        "requires_python": project.get("requires-python", ""),
        "dependencies": deps,
        "optional_dependencies": optional,
    }


def _parse_requirement(raw: str) -> dict:
    raw = raw.strip()
    m = re.match(r"^([A-Za-z0-9_.-]+)", raw)
    name = (m.group(1) if m else raw).lower().replace("_", "-")
    version = "unpinned"
    pin = re.search(r"==\s*([A-Za-z0-9_.+!-]+)", raw)
    if pin:
        version = pin.group(1)
    purl = f"pkg:pypi/{name}" + (f"@{version}" if version != "unpinned" else "")
    return {"name": name, "version": version, "requirement": raw, "purl": purl}


def build_sbom(repo_root: str | Path | None = None, timestamp: str | None = None) -> dict:
    """Minimal CycloneDX-shaped SBOM from package metadata (deterministic)."""
    root = Path(repo_root) if repo_root else repo_root_default()
    meta = collect_metadata(root)
    app_purl = f"pkg:pypi/{meta['name']}@{meta['version']}"
    components = []
    for raw in sorted(meta["dependencies"]):
        parsed = _parse_requirement(raw)
        components.append({
            "type": "library",
            "bom-ref": parsed["purl"],
            "name": parsed["name"],
            "version": parsed["version"],
            "purl": parsed["purl"],
            "properties": [{"name": "dirgha-science:requirement", "value": parsed["requirement"]}],
        })
    components.sort(key=lambda c: (c["name"], c["version"]))
    metadata = {
        "tools": [{
            "vendor": "Dirgha",
            "name": "dirgha-science-release",
            "version": __version__,
        }],
        "component": {
            "type": "application",
            "bom-ref": app_purl,
            "name": meta["name"],
            "version": meta["version"],
            "purl": app_purl,
            "licenses": [{"license": {"id": meta["license"] or "NOASSERTION"}}],
            "properties": [
                {"name": "dirgha-science:requires-python", "value": meta["requires_python"]},
                *[
                    {"name": f"dirgha-science:optional-extra:{extra}",
                     "value": ", ".join(reqs)}
                    for extra, reqs in meta["optional_dependencies"].items()
                ],
            ],
        },
    }
    if timestamp:
        metadata["timestamp"] = timestamp
    return {
        "bomFormat": "CycloneDX",
        "specVersion": "1.5",
        "version": 1,
        "metadata": metadata,
        "components": components,
        "dependencies": [{
            "ref": app_purl,
            "dependsOn": [c["bom-ref"] for c in components],
        }],
    }


def validate_sbom(sbom: dict) -> list[str]:
    errors: list[str] = []
    if not isinstance(sbom, dict):
        return ["SBOM must be a JSON object"]
    if sbom.get("bomFormat") != "CycloneDX":
        errors.append("bomFormat must be CycloneDX")
    if not isinstance(sbom.get("specVersion"), str) or not sbom.get("specVersion"):
        errors.append("specVersion required")
    if not isinstance(sbom.get("version"), int) or sbom["version"] < 1:
        errors.append("version must be a positive integer")
    meta = sbom.get("metadata")
    if not isinstance(meta, dict):
        errors.append("metadata required")
    else:
        comp = meta.get("component")
        if not isinstance(comp, dict):
            errors.append("metadata.component required")
        else:
            for key in ("type", "name", "version"):
                if not comp.get(key):
                    errors.append(f"metadata.component.{key} required")
            licenses = comp.get("licenses")
            if not isinstance(licenses, list) or not licenses:
                errors.append("metadata.component.licenses required")
            elif not any(
                isinstance(entry, dict)
                and isinstance(entry.get("license"), dict)
                and (entry["license"].get("id") or entry["license"].get("name"))
                for entry in licenses
            ):
                errors.append("metadata.component.licenses must include a license id or name")
    comps = sbom.get("components")
    if not isinstance(comps, list):
        errors.append("components must be a list")
    else:
        seen = set()
        for i, comp in enumerate(comps):
            if not isinstance(comp, dict):
                errors.append(f"components[{i}] must be an object")
                continue
            for key in ("type", "name"):
                if not comp.get(key):
                    errors.append(f"components[{i}].{key} required")
            ref = comp.get("bom-ref") or comp.get("purl")
            if not ref:
                errors.append(f"components[{i}] bom-ref required")
            elif ref in seen:
                errors.append(f"duplicate component ref {ref}")
            else:
                seen.add(ref)
    deps = sbom.get("dependencies")
    if not isinstance(deps, list) or not deps:
        errors.append("dependencies must be a non-empty list")
    else:
        for i, dep in enumerate(deps):
            if not isinstance(dep, dict) or not dep.get("ref"):
                errors.append(f"dependencies[{i}].ref required")
            elif not isinstance(dep.get("dependsOn", []), list):
                errors.append(f"dependencies[{i}].dependsOn must be a list")
    return errors


def _classify_license(identifier: str) -> tuple[str, str | None]:
    if not identifier:
        return "unverified", None
    for marker, label in DENIED_MARKERS:
        if marker.lower() in identifier.lower():
            return "blocked", label
    if identifier in ALLOWED_LICENSES:
        return "allowed", None
    return "review", None


def scan_licenses(repo_root: str | Path | None = None,
                  dependency_licenses: dict[str, str] | None = None) -> dict:
    """Offline licence scan of project metadata, deps, and licence files."""
    root = Path(repo_root) if repo_root else repo_root_default()
    meta = collect_metadata(root)
    dep_licenses = {k.lower().replace("_", "-"): v
                    for k, v in (dependency_licenses or {}).items()}
    blocked: list[dict] = []
    review: list[dict] = []

    proj_status, proj_label = _classify_license(meta["license"])
    if proj_status == "blocked":
        blocked.append({"kind": "project", "name": meta["name"],
                        "license": meta["license"], "reason": proj_label})
    elif proj_status != "allowed":
        review.append({"kind": "project", "name": meta["name"],
                       "license": meta["license"] or "missing", "reason": "license not on allowlist"})

    runtime = []
    for raw in meta["dependencies"]:
        parsed = _parse_requirement(raw)
        lic = dep_licenses.get(parsed["name"], "")
        status, label = _classify_license(lic)
        entry = {"name": parsed["name"], "requirement": raw,
                 "license": lic or "unknown", "status": status}
        runtime.append(entry)
        if status == "blocked":
            blocked.append({"kind": "runtime-dependency", "name": parsed["name"],
                            "license": lic, "reason": label})
        elif status == "review":
            review.append({"kind": "runtime-dependency", "name": parsed["name"],
                           "license": lic or "unknown", "reason": "license needs manual review"})

    optional = []
    for extra, reqs in meta["optional_dependencies"].items():
        for raw in reqs:
            parsed = _parse_requirement(raw)
            lic = dep_licenses.get(parsed["name"], "")
            status, label = _classify_license(lic)
            optional.append({"extra": extra, "name": parsed["name"],
                             "requirement": raw, "license": lic or "unknown",
                             "status": status})
            if status == "blocked":
                blocked.append({"kind": "optional-dependency", "extra": extra,
                                "name": parsed["name"], "license": lic, "reason": label})

    license_files = []
    skip_dirs = {".git", ".tmp-test", ".venv", ".venv-pack", "node_modules",
                 "__pycache__", "runs", ".pytest_cache"}
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        rel_parts = path.relative_to(root).parts
        if any(part in skip_dirs for part in rel_parts):
            continue
        if not re.match(r"^(LICENSE|COPYING|NOTICE)", path.name, re.IGNORECASE):
            continue
        raw_bytes = path.read_bytes()
        text = raw_bytes.decode("utf-8", errors="replace")
        detected = _detect_license_from_file(root, path.relative_to(root).as_posix())
        deny_hit = None
        for marker, label in DENIED_MARKERS:
            if marker.lower() in text.lower():
                deny_hit = label
                break
        rel = path.relative_to(root).as_posix()
        license_files.append({
            "path": rel,
            "sha256": sha256_bytes(raw_bytes),
            "bytes": len(raw_bytes),
            "detected": detected or "unknown",
            "blocked": deny_hit,
        })
        if deny_hit:
            blocked.append({"kind": "license-file", "path": rel,
                            "license": detected or deny_hit, "reason": deny_hit})

    if blocked:
        verdict = "fail"
    elif review or any(e["status"] == "unverified" for e in runtime):
        verdict = "review"
    else:
        verdict = "pass"
    return {
        "schema": LICENSE_SCAN_SCHEMA,
        "project": {
            "name": meta["name"],
            "version": meta["version"],
            "license": meta["license"] or "NOASSERTION",
            "status": proj_status,
        },
        "allowlist": sorted(ALLOWED_LICENSES),
        "runtime_dependencies": runtime,
        "optional_dependencies": optional,
        "license_files": license_files,
        "blocked": blocked,
        "review": review,
        "verdict": verdict,
        "note": ("Offline scan of declared metadata and licence files; no network "
                 "lookup. Runtime dependencies must be on the allowlist or blocked."),
    }


def build_review_checklist(metadata: dict) -> str:
    name = metadata["name"]
    version = metadata["version"]
    lines = [
        f"# External review checklist — {name} {version}",
        "",
        "Scope: this release pack is an offline-verifiable evidence bundle for an",
        "external reviewer. It records software artifacts, hashes, licence status,",
        "and anchor proofs.",
        "It is not a certification and makes no clinical, medical-device, or GxP compliance claims.",
        "",
        "## 1. Reviewer independence",
        "",
        "- [ ] Reviewer is not the release author and has no undisclosed conflict.",
        "- [ ] Review date, reviewer name, and review scope are recorded.",
        "",
        "## 2. Artifact integrity (offline)",
        "",
        "- [ ] Verify the signed manifest against the published public key:",
        "      `dirgha-science release verify <release_dir> --pub-key-file <pub.pem>`",
        "- [ ] Confirm the SBOM validates as CycloneDX-shaped JSON with the expected",
        "      package name, version, and licence.",
        "- [ ] Confirm the licence scan verdict is `pass` and no runtime dependency",
        "      carries a denied licence.",
        "- [ ] Recompute SHA-256 for every artifact listed in `release-manifest.json`.",
        "",
        "## 3. Anchoring (offline fixtures)",
        "",
        "- [ ] Verify each anchor proof binds the bundle hash:",
        "      `dirgha-science anchor verify <anchor.json> <bundle.json> [--pub-key-file <pub.pem>]`",
        "- [ ] Confirm tampered bundle or proof fails closed.",
        "- [ ] Confirm absent proof or missing verification key fails closed.",
        "",
        "## 4. Evidence and tests",
        "",
        "- [ ] Run the commands listed in `external-review/EVIDENCE-INDEX.json`.",
        "- [ ] Confirm conformance baselines pass and broken controls fail.",
        "- [ ] Confirm run envelopes verify offline with the documented trust level.",
        "",
        "## 5. Documentation truth pass",
        "",
        "- [ ] Run `python tools/docs_truth_pass.py --root . --fail-on-findings`",
        "      (or review the reported findings list).",
        "- [ ] Confirm no stale version labels, blocked-status claims, or affirmative",
        "      medical/GxP claims remain in shipped documentation.",
        "",
        "## 6. Decision",
        "",
        "- [ ] Accept  [ ] Accept with findings  [ ] Reject",
        "- Findings and follow-ups:",
        "",
        "## Non-claims",
        "",
        "This pack does not assert clinical validity, diagnostic accuracy, or",
        "regulatory approval. Negated scope statements are deliberate.",
        "",
    ]
    return "\n".join(lines)


EVIDENCE_FILES = [
    "README.md",
    "CHANGELOG.md",
    "LICENSE",
    "SECURITY.md",
    "docs/SPEC.md",
    "docs/RELEASE-EVIDENCE.md",
    "docs/EXTERNAL-REVIEW.md",
    "dirgha_science/anchor.py",
    "dirgha_science/release.py",
    "dirgha_science/truthpass.py",
    "tests/test_sc8_anchor_release.py",
]

EVIDENCE_COMMANDS = [
    "python -m pytest tests/test_sc8_anchor_release.py -q",
    "python -m pytest tests/test_p1.py tests/test_interop.py -q",
    "dirgha-science conformance examples/circpack-mini",
    "dirgha-science conformance examples/medical-evidence",
    "python tools/docs_truth_pass.py --root . --fail-on-findings",
]


def build_evidence_index(repo_root: str | Path | None = None) -> dict:
    root = Path(repo_root) if repo_root else repo_root_default()
    files = []
    for rel in EVIDENCE_FILES:
        p = root / rel
        entry = {"path": rel, "present": p.is_file()}
        if p.is_file():
            data = p.read_bytes()
            entry["sha256"] = sha256_bytes(data)
            entry["bytes"] = len(data)
        files.append(entry)
    return {
        "schema": EVIDENCE_INDEX_SCHEMA,
        "files": files,
        "commands": list(EVIDENCE_COMMANDS),
        "notes": [
            "Offline evidence index; hashes are over repository files at pack time.",
            "No clinical, medical-device, or GxP compliance claims are made.",
        ],
    }


def _write_text(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def _artifact_entry(rel: str, data: bytes) -> dict:
    return {"path": rel, "sha256": sha256_bytes(data), "bytes": len(data)}


def build_release_pack(repo_root: str | Path | None = None,
                       out_dir: str | Path = "dist/release",
                       private_key=None,
                       anchor_provider: str | None = None,
                       anchor_kwargs: dict | None = None,
                       timestamp: str | None = None) -> dict:
    """Build the deterministic release/external-review pack.

    ``private_key`` (loaded Ed25519 key) signs the manifest; without it the
    pack is written unsigned and verification will fail closed.
    """
    root = Path(repo_root) if repo_root else repo_root_default()
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    meta = collect_metadata(root)
    sbom = build_sbom(root, timestamp=timestamp)
    license_scan = scan_licenses(root)
    checklist = build_review_checklist(meta)
    evidence_index = build_evidence_index(root)

    payloads = {
        "sbom.cdx.json": json.dumps(sbom, indent=2, sort_keys=True) + "\n",
        "licence-scan.json": json.dumps(license_scan, indent=2, sort_keys=True) + "\n",
        "external-review/CHECKLIST.md": checklist,
        "external-review/EVIDENCE-INDEX.json": json.dumps(evidence_index, indent=2, sort_keys=True) + "\n",
    }
    artifacts = []
    for rel in sorted(payloads):
        data = payloads[rel].encode("utf-8")
        _write_text(out / rel, payloads[rel])
        artifacts.append(_artifact_entry(rel, data))

    manifest = {
        "schema": MANIFEST_SCHEMA,
        "package": {
            "name": meta["name"],
            "version": meta["version"],
            "module_version": meta["module_version"],
            "license": meta["license"],
            "requires_python": meta["requires_python"],
        },
        "artifacts": artifacts,
        "notes": list(RELEASE_NOTES),
    }
    if timestamp:
        manifest["created_at"] = timestamp
    manifest_text = json.dumps(manifest, indent=2, sort_keys=True) + "\n"
    manifest_bytes = manifest_text.encode("utf-8")
    _write_text(out / "release-manifest.json", manifest_text)

    sig_path = out / "release-manifest.sig.json"
    if private_key is not None:
        signature = signing.sign(private_key, manifest_bytes).hex()
        sig_doc = {
            "schema": SIGNATURE_SCHEMA,
            "scheme": "ed25519-v1",
            "manifest_sha256": sha256_bytes(manifest_bytes),
            "signature": signature,
        }
        _write_text(sig_path, json.dumps(sig_doc, indent=2, sort_keys=True) + "\n")
    elif sig_path.exists():
        sig_path.unlink()

    if anchor_provider:
        kwargs = dict(anchor_kwargs or {})
        if anchor_provider in {"rfc3161", "rfc3161-style-v1"} and private_key is not None:
            kwargs.setdefault("private_key", private_key)
        anchor = create_anchor(manifest, anchor_provider, **kwargs)
        _write_text(out / "anchor.json", json.dumps(anchor, indent=2, sort_keys=True) + "\n")
    return manifest


@dataclass
class ReleaseVerifyReport:
    ok: bool
    errors: list[str] = field(default_factory=list)
    manifest_sha256: str | None = None
    artifacts_verified: int = 0
    anchor_provider: str | None = None

    def to_dict(self) -> dict:
        return {
            "ok": self.ok,
            "errors": list(self.errors),
            "manifest_sha256": self.manifest_sha256,
            "artifacts_verified": self.artifacts_verified,
            "anchor_provider": self.anchor_provider,
        }


def _safe_rel(path_str: str) -> bool:
    p = Path(path_str)
    return bool(path_str) and not p.is_absolute() and ".." not in p.parts


def verify_release_pack(pack_dir: str | Path, public_key,
                        require_anchor: bool = False) -> ReleaseVerifyReport:
    """Verify signed manifest, artifact hashes, SBOM, licence scan, and anchor."""
    out = Path(pack_dir)
    errors: list[str] = []
    manifest_path = out / "release-manifest.json"
    sig_path = out / "release-manifest.sig.json"
    if not manifest_path.is_file():
        return ReleaseVerifyReport(False, ["release-manifest.json missing"])
    if not sig_path.is_file():
        return ReleaseVerifyReport(False, ["release-manifest.sig.json missing (unsigned pack)"])
    if public_key is None:
        return ReleaseVerifyReport(False, ["public key required to verify release manifest"])
    manifest_bytes = manifest_path.read_bytes()
    manifest_sha = sha256_bytes(manifest_bytes)
    try:
        sig_doc = json.loads(sig_path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return ReleaseVerifyReport(False, [f"signature file unreadable: {exc}"], manifest_sha)
    if sig_doc.get("schema") != SIGNATURE_SCHEMA:
        errors.append(f"signature schema must be {SIGNATURE_SCHEMA}")
    if sig_doc.get("scheme") != "ed25519-v1":
        errors.append("signature scheme must be ed25519-v1")
    if sig_doc.get("manifest_sha256") != manifest_sha:
        errors.append("manifest sha256 mismatch vs signature file")
    sig_hex = sig_doc.get("signature")
    if not isinstance(sig_hex, str) or not sig_hex:
        errors.append("signature missing")
    else:
        if isinstance(public_key, (bytes, bytearray)):
            try:
                key_obj = signing.load_public(bytes(public_key))
            except Exception as exc:
                errors.append(f"public key unreadable: {exc}")
                key_obj = None
        else:
            key_obj = public_key
        if key_obj is not None:
            try:
                sig_bytes = bytes.fromhex(sig_hex)
            except ValueError:
                errors.append("signature malformed hex")
            else:
                if not signing.verify(key_obj, manifest_bytes, sig_bytes):
                    errors.append("manifest signature verification failed")

    try:
        manifest = json.loads(manifest_bytes.decode("utf-8"))
    except (UnicodeDecodeError, ValueError) as exc:
        return ReleaseVerifyReport(False, errors + [f"manifest unreadable: {exc}"], manifest_sha)
    if not isinstance(manifest, dict):
        return ReleaseVerifyReport(False, errors + ["manifest must be a JSON object"], manifest_sha)
    if manifest.get("schema") != MANIFEST_SCHEMA:
        errors.append(f"manifest schema must be {MANIFEST_SCHEMA}")

    artifacts = manifest.get("artifacts")
    verified = 0
    if not isinstance(artifacts, list) or not artifacts:
        errors.append("manifest artifacts list missing or empty")
        artifacts = []
    seen_paths: set[str] = set()
    for i, entry in enumerate(artifacts):
        if not isinstance(entry, dict):
            errors.append(f"artifacts[{i}] must be an object")
            continue
        rel = entry.get("path")
        if not isinstance(rel, str) or not _safe_rel(rel):
            errors.append(f"artifacts[{i}].path invalid")
            continue
        if rel in seen_paths:
            errors.append(f"duplicate artifact path: {rel}")
            continue
        seen_paths.add(rel)
        p = out / rel
        if not p.is_file():
            errors.append(f"artifact missing: {rel}")
            continue
        data = p.read_bytes()
        if sha256_bytes(data) != entry.get("sha256"):
            errors.append(f"artifact hash mismatch: {rel}")
            continue
        if "bytes" in entry and entry["bytes"] != len(data):
            errors.append(f"artifact size mismatch: {rel}")
            continue
        verified += 1

    sbom_path = out / "sbom.cdx.json"
    if sbom_path.is_file():
        try:
            sbom = json.loads(sbom_path.read_text(encoding="utf-8"))
        except ValueError as exc:
            errors.append(f"SBOM unreadable: {exc}")
        else:
            errors.extend(f"SBOM: {e}" for e in validate_sbom(sbom))
    else:
        errors.append("sbom.cdx.json missing")

    lic_path = out / "licence-scan.json"
    if lic_path.is_file():
        try:
            lic = json.loads(lic_path.read_text(encoding="utf-8"))
        except ValueError as exc:
            errors.append(f"licence scan unreadable: {exc}")
        else:
            if lic.get("schema") != LICENSE_SCAN_SCHEMA:
                errors.append("licence scan schema mismatch")
            if lic.get("verdict") != "pass":
                errors.append(f"licence scan verdict is {lic.get('verdict')!r}, expected 'pass'")
            if lic.get("blocked"):
                errors.append("licence scan reports blocked dependencies")
    else:
        errors.append("licence-scan.json missing")

    anchor_path = out / "anchor.json"
    anchor_provider = None
    if anchor_path.is_file():
        try:
            anchor = json.loads(anchor_path.read_text(encoding="utf-8"))
        except ValueError as exc:
            errors.append(f"anchor unreadable: {exc}")
        else:
            report = verify_anchor(anchor, expected_hash=bundle_hash(manifest),
                                   public_key=public_key)
            anchor_provider = report.provider
            errors.extend(f"anchor: {e}" for e in report.errors)
    elif require_anchor:
        errors.append("anchor.json missing")

    return ReleaseVerifyReport(not errors, errors, manifest_sha, verified, anchor_provider)
