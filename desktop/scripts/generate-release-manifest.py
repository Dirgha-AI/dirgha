"""Generate the signed desktop release manifest and updater feed.

Inputs are the artefacts the release workflow already produced: SHA256SUMS.txt,
the updater bundles (``*.app.tar.gz``, ``*-setup.exe``, ``*.AppImage.tar.gz``)
and the minisign ``.sig`` file Tauri writes next to each of them.

Outputs are two files consumed by the desktop updater:

``release-manifest.json``
    The manifest documented in ``desktop/release-manifest.json`` and validated
    by ``desktop/src/features/settings/updates/releaseManifest.ts``. Each
    artifact records the URL, the verified SHA-256 digest, the size in bytes and
    the minisign signature of the exact bytes at that URL.

``latest.json``
    The Tauri updater feed ("static format"): platform keyed by Tauri updater
    target, with the download URL and the signature the native updater checks
    against ``plugins.updater.pubkey`` before installing.

The generator fails closed: a missing digest, an unreadable or malformed
signature, a signature made by a different key than the checked-in public key,
a digest that does not match the file, or a missing required platform is an
error, never a skipped field.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import json
import os
import re
import sys
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

SCHEMA_VERSION = 1
CHANNELS = ("stable", "beta")
SEMVER = re.compile(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$")
SIGNATURE_PATTERN = re.compile(r"^[A-Za-z0-9+/=_-]{16,}$")
DIGEST_PATTERN = re.compile(r"^[a-f0-9]{64}$")


@dataclass(frozen=True)
class ArtifactRule:
    platform: str
    updater_target: str
    suffixes: tuple[str, ...]
    tokens: tuple[str, ...] = ()


# The updater bundles Tauri produces with `createUpdaterArtifacts: true`, keyed
# by the manifest platform and the Tauri updater target that consumes it.
ARTIFACT_RULES = (
    ArtifactRule("macos-arm64", "darwin-aarch64", (".app.tar.gz",), ("aarch64",)),
    ArtifactRule("macos-x64", "darwin-x86_64", (".app.tar.gz",), ("x64", "x86_64")),
    ArtifactRule("windows-x64", "windows-x86_64", ("-setup.exe", ".msi")),
    ArtifactRule("linux-x64", "linux-x86_64", (".AppImage.tar.gz", ".AppImage")),
)
PLATFORMS = tuple(rule.platform for rule in ARTIFACT_RULES)


class ManifestError(RuntimeError):
    """A release input that must stop the manifest from being published."""


def parse_checksums(path: Path) -> dict[str, str]:
    sums: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        parts = line.split(None, 1)
        if len(parts) != 2:
            raise ManifestError(f"{path}: malformed checksum line: {line!r}")
        digest, name = parts[0].strip().lower(), parts[1].strip().lstrip("*")
        if not DIGEST_PATTERN.match(digest):
            raise ManifestError(f"{path}: not a sha256 digest: {digest!r}")
        sums[Path(name).name] = digest
    if not sums:
        raise ManifestError(f"{path}: contains no checksums")
    return sums


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _maybe_unwrap_base64(value: str, marker: str) -> str:
    """Accept either the plain text or its base64 form (Tauri stores base64)."""
    text = value.strip()
    if text.startswith(marker):
        return text
    compact = "".join(text.split())
    try:
        decoded = base64.b64decode(compact, validate=True)
    except (binascii.Error, ValueError):
        return text
    try:
        decoded_text = decoded.decode("utf-8")
    except UnicodeDecodeError:
        return text
    return decoded_text if decoded_text.strip().startswith(marker) else text


def parse_public_key(path: Path) -> tuple[bytes, str]:
    """Return (key id, base64 public key record) from a minisign public key."""
    text = _maybe_unwrap_base64(
        path.read_text(encoding="utf-8"), "untrusted comment:"
    )
    lines = [line for line in text.splitlines() if line.strip()]
    if not lines or not lines[0].startswith("untrusted comment:"):
        raise ManifestError(f"{path}: not a minisign public key file")
    record_lines = [line for line in lines[1:] if not line.startswith("untrusted comment:")]
    if not record_lines:
        raise ManifestError(f"{path}: minisign public key has no key record")
    try:
        record = base64.b64decode(record_lines[0].strip(), validate=True)
    except (binascii.Error, ValueError) as error:
        raise ManifestError(f"{path}: public key record is not base64: {error}") from error
    if len(record) != 42:
        raise ManifestError(
            f"{path}: minisign public key record must be 42 bytes, got {len(record)}"
        )
    if record[:2] != b"Ed":
        raise ManifestError(f"{path}: unsupported minisign key algorithm {record[:2]!r}")
    return record[2:10], record_lines[0].strip()


def parse_signature(path: Path, platform: str) -> dict[str, object]:
    """Parse a Tauri ``.sig`` file into its algorithm, key id and signature."""
    raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        raise ManifestError(f"{platform}: signature file {path.name} is empty")
    text = _maybe_unwrap_base64(raw, "untrusted comment:")
    lines = [line for line in text.splitlines() if line.strip()]
    record_index = next(
        (index for index, line in enumerate(lines) if not line.startswith("untrusted comment:")),
        None,
    )
    if record_index is None:
        raise ManifestError(
            f"{platform}: {path.name} is not a minisign signature file"
        )
    try:
        record = base64.b64decode(lines[record_index].strip(), validate=True)
    except (binascii.Error, ValueError) as error:
        raise ManifestError(f"{platform}: {path.name} signature is not base64: {error}") from error
    if len(record) != 74:
        raise ManifestError(
            f"{platform}: {path.name} signature record must be 74 bytes, got {len(record)}"
        )
    algorithm = record[:2]
    if algorithm not in (b"Ed", b"ED"):
        raise ManifestError(
            f"{platform}: {path.name} has unsupported signature algorithm {algorithm!r}"
        )
    has_trusted_comment = any(line.startswith("trusted comment:") for line in lines)
    if not has_trusted_comment:
        raise ManifestError(
            f"{platform}: {path.name} has no trusted comment; minisign's global "
            "signature cannot be checked without it"
        )
    # Tauri writes the .sig file as base64 of the minisign text and the updater
    # decodes it before verifying; carry that same base64 form in the manifest.
    compact = base64.b64encode(text.strip().encode("utf-8")).decode("ascii")
    if not SIGNATURE_PATTERN.match(compact):
        raise ManifestError(
            f"{platform}: {path.name} is not a base64 signature the manifest can carry"
        )
    return {
        "algorithm": algorithm.decode("ascii"),
        "key_id": record[2:10],
        "signature": compact,
    }


def detect_platform(name: str) -> str | None:
    matches = []
    for rule in ARTIFACT_RULES:
        if not name.endswith(rule.suffixes):
            continue
        if rule.tokens and not any(token in name for token in rule.tokens):
            continue
        matches.append(rule.platform)
    return matches[0] if len(matches) == 1 else None


def resolve_artifacts(
    artifacts_dir: Path,
    overrides: dict[str, str],
    required: tuple[str, ...],
) -> dict[str, Path]:
    available = sorted(
        entry.name
        for entry in artifacts_dir.iterdir()
        if entry.is_file() and not entry.name.endswith(".sig")
    )
    selected: dict[str, Path] = {}
    for platform, name in overrides.items():
        if platform not in PLATFORMS:
            raise ManifestError(f"--platform {platform} is not a known platform")
        path = artifacts_dir / name
        if not path.is_file():
            raise ManifestError(f"--platform {platform}={name}: file not found in {artifacts_dir}")
        selected[platform] = path
    for name in available:
        platform = detect_platform(name)
        if platform and platform not in selected:
            selected[platform] = artifacts_dir / name
    missing = [platform for platform in required if platform not in selected]
    if missing:
        raise ManifestError(
            "no updater artifact found for "
            + ", ".join(missing)
            + f" (found: {', '.join(available) or 'nothing'})"
        )
    return selected


def build_manifest(
    artifacts: dict[str, Path],
    checksums: dict[str, str],
    key_id: bytes,
    *,
    version: str,
    channel: str,
    min_supported_version: str,
    notes_url: str,
    download_base_url: str,
    published_at: str,
) -> tuple[dict[str, object], dict[str, object]]:
    if not SEMVER.match(version):
        raise ManifestError(f"version {version!r} is not a semantic version")
    if not SEMVER.match(min_supported_version):
        raise ManifestError(
            f"minSupportedVersion {min_supported_version!r} is not a semantic version"
        )
    if channel not in CHANNELS:
        raise ManifestError(f"channel {channel!r} must be one of {', '.join(CHANNELS)}")
    for label, url in (("notes URL", notes_url), ("download base URL", download_base_url)):
        parsed = urlsplit(url)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise ManifestError(f"{label} must be an absolute HTTPS URL without credentials")
        if parsed.fragment:
            raise ManifestError(f"{label} must not contain a fragment")

    platforms: dict[str, dict[str, object]] = {}
    feed_platforms: dict[str, dict[str, str]] = {}
    for platform, path in sorted(artifacts.items()):
        rule = next(rule for rule in ARTIFACT_RULES if rule.platform == platform)
        recorded = checksums.get(path.name)
        if recorded is None:
            raise ManifestError(f"{path.name} has no entry in the checksum file")
        actual = sha256_file(path)
        if actual != recorded:
            raise ManifestError(
                f"{path.name}: sha256 {actual} does not match the checksum file ({recorded})"
            )
        signature_path = path.with_name(path.name + ".sig")
        if not signature_path.is_file():
            raise ManifestError(f"{path.name}: missing updater signature {signature_path.name}")
        signature = parse_signature(signature_path, platform)
        if signature["key_id"] != key_id:
            raise ManifestError(
                f"{signature_path.name} was signed by key id "
                f"{signature['key_id'].hex()} but the checked-in updater public key is "
                f"{key_id.hex()}; the updater would reject this update"
            )
        size = path.stat().st_size
        if size <= 0:
            raise ManifestError(f"{path.name} is empty")
        url = f"{download_base_url.rstrip('/')}/{path.name}"
        platforms[platform] = {
            "url": url,
            "sha256": recorded,
            "size": size,
            "signature": signature["signature"],
        }
        feed_platforms[rule.updater_target] = {
            "url": url,
            "signature": signature["signature"],
        }

    manifest = {
        "schemaVersion": SCHEMA_VERSION,
        "version": version,
        "channel": channel,
        "minSupportedVersion": min_supported_version,
        "notesUrl": notes_url,
        "publishedAt": published_at,
        "platforms": platforms,
    }
    feed = {
        "version": version,
        "notes": notes_url,
        "pub_date": published_at,
        "platforms": feed_platforms,
    }
    return manifest, feed


def _write_atomic(path: Path, payload: object) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix(path.suffix + ".tmp")
    temporary.write_text(json.dumps(payload, indent=2, sort_keys=False) + "\n", encoding="utf-8")
    os.replace(temporary, path)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--checksums", type=Path, required=True, help="SHA256SUMS.txt")
    parser.add_argument("--artifacts-dir", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--channel", default="stable", choices=CHANNELS)
    parser.add_argument("--min-supported-version", default="2.0.0")
    parser.add_argument("--notes-url", required=True)
    parser.add_argument("--download-base-url", required=True)
    parser.add_argument("--published-at", default=None)
    parser.add_argument(
        "--public-key",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "src-tauri" / "updater.pubkey",
    )
    parser.add_argument(
        "--platform",
        action="append",
        default=[],
        metavar="PLATFORM=FILENAME",
        help="override artifact detection for one platform",
    )
    parser.add_argument(
        "--required-platforms",
        default="",
        help="comma separated platforms that must be present (default: every "
        "platform detected by the artifact rules, at least one)",
    )
    parser.add_argument("--manifest-out", type=Path, required=True)
    parser.add_argument("--feed-out", type=Path, required=True)
    args = parser.parse_args(argv)

    try:
        overrides: dict[str, str] = {}
        for item in args.platform:
            platform, _, name = item.partition("=")
            if not platform or not name:
                raise ManifestError(f"--platform expects PLATFORM=FILENAME, got {item!r}")
            overrides[platform] = name
        required = tuple(
            platform.strip()
            for platform in args.required_platforms.split(",")
            if platform.strip()
        )
        unknown = [platform for platform in required if platform not in PLATFORMS]
        if unknown:
            raise ManifestError(f"unknown required platform(s): {', '.join(unknown)}")
        key_id, _public_key_record = parse_public_key(args.public_key)
        checksums = parse_checksums(args.checksums)
        artifacts = resolve_artifacts(args.artifacts_dir, overrides, required)
        if not artifacts:
            raise ManifestError(
                "no updater artifact matched any platform in "
                f"{args.artifacts_dir}; pass --platform PLATFORM=FILENAME"
            )
        published_at = args.published_at or datetime.now(timezone.utc).strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        manifest, feed = build_manifest(
            artifacts,
            checksums,
            key_id,
            version=args.version,
            channel=args.channel,
            min_supported_version=args.min_supported_version,
            notes_url=args.notes_url,
            download_base_url=args.download_base_url,
            published_at=published_at,
        )
    except ManifestError as error:
        print(f"release manifest: {error}", file=sys.stderr)
        return 1

    _write_atomic(args.manifest_out, manifest)
    _write_atomic(args.feed_out, feed)
    print(
        f"release manifest: {manifest['version']} ({manifest['channel']}) "
        f"with {len(manifest['platforms'])} platform(s)"
    )
    for platform, artifact in manifest["platforms"].items():
        print(f"  - {platform}: {artifact['url']} sha256={artifact['sha256'][:12]}…")
    print(f"  manifest: {args.manifest_out}")
    print(f"  updater feed: {args.feed_out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
