"""Fail closed when a production release is missing signing credentials."""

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


def required_for(platform: str) -> tuple[str, ...]:
    if platform not in PLATFORM_REQUIREMENTS:
        raise ValueError(f"unknown release platform: {platform}")
    return COMMON + PLATFORM_REQUIREMENTS[platform]


def missing_credentials(platform: str, environ: Mapping[str, str] | None = None) -> list[str]:
    environment = os.environ if environ is None else environ
    return [
        name for name in required_for(platform) if not environment.get(name, "").strip()
    ]


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--platform", choices=tuple(PLATFORM_REQUIREMENTS), required=True
    )
    args = parser.parse_args()
    missing = missing_credentials(args.platform)
    if missing:
        raise RuntimeError(
            f"{args.platform} release credentials are incomplete: " + ", ".join(missing)
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
