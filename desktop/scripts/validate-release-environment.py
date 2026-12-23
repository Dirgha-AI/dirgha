"""Fail closed when a release is missing signing credentials.

Production releases (the default) need the platform code-signing credentials on
top of the Tauri updater key. ``--preview`` (alias ``--unsigned-preview``)
gates the unsigned preview release instead: it requires only the Tauri updater
key, because the installers stay unsigned while the release manifest and
updater feed are signed with that key.
"""

from __future__ import annotations

import argparse
import os
from collections.abc import Mapping


COMMON = ("TAURI_SIGNING_PRIVATE_KEY", "TAURI_UPDATER_PUBLIC_KEY")
PLATFORM_REQUIREMENTS = {
    "macos": (
        "APPLE_CERTIFICATE",
        "APPLE_CERTIFICATE_PASSWORD",
        "APPLE_ID",
        "APPLE_PASSWORD",
        "APPLE_TEAM_ID",
    ),
    "windows": (
        "WINDOWS_CERTIFICATE",
        "WINDOWS_CERTIFICATE_PASSWORD",
    ),
    "linux": (
        "LINUX_GPG_PRIVATE_KEY",
        "LINUX_GPG_KEY_ID",
        "APPIMAGETOOL_SIGN_PASSPHRASE",
    ),
}
UNSIGNED_PLATFORM_SIGNING = {
    "macos": "macOS Developer ID signing and notarization",
    "windows": "Windows Authenticode signing",
    "linux": "Linux GPG and AppImage signing",
}


def required_for(platform: str, *, preview: bool = False) -> tuple[str, ...]:
    if platform not in PLATFORM_REQUIREMENTS:
        raise ValueError(f"unknown release platform: {platform}")
    if preview:
        return COMMON
    return COMMON + PLATFORM_REQUIREMENTS[platform]


def missing_credentials(
    platform: str, environ: Mapping[str, str] | None = None, *, preview: bool = False
) -> list[str]:
    environment = os.environ if environ is None else environ
    return [
        name
        for name in required_for(platform, preview=preview)
        if not environment.get(name, "").strip()
    ]


def preview_notice(platform: str) -> str:
    return (
        f"UNSIGNED PREVIEW ({platform}): installers are not code-signed "
        f"({UNSIGNED_PLATFORM_SIGNING[platform]} skipped); only the Tauri updater "
        "key is verified, and release-manifest.json and latest.json are signed "
        "with it."
    )


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--platform", choices=tuple(PLATFORM_REQUIREMENTS), required=True
    )
    parser.add_argument(
        "--preview",
        "--unsigned-preview",
        dest="preview",
        action="store_true",
        help=(
            "validate the unsigned preview release: require only the Tauri "
            "updater signing key and skip platform certificate credentials"
        ),
    )
    args = parser.parse_args()
    if args.preview:
        missing = missing_credentials(args.platform, preview=True)
        if missing:
            raise RuntimeError(
                f"{args.platform} preview release updater credentials are incomplete: "
                + ", ".join(missing)
            )
        print(preview_notice(args.platform))
        return 0
    missing = missing_credentials(args.platform)
    if missing:
        raise RuntimeError(
            f"{args.platform} release credentials are incomplete: " + ", ".join(missing)
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
