"""Generate the non-secret Tauri configuration used by signed release builds.

The checked-in ``src-tauri/updater.pubkey`` is the release key the updater
verifies every update with, so a production build needs no duplicate secret for
it: the generated overlay embeds that key and the update feed endpoint unless a
rotation overrides them (``TAURI_UPDATER_PUBLIC_KEY`` / ``TAURI_UPDATER_ENDPOINT``).
"""

from __future__ import annotations

import argparse
import base64
import json
import os
from pathlib import Path
from urllib.parse import urlsplit

TAURI_ROOT = Path(__file__).resolve().parent.parent / "src-tauri"
PUBLIC_KEY_PATH = TAURI_ROOT / "updater.pubkey"
TAURI_CONFIG_PATH = TAURI_ROOT / "tauri.conf.json"


def _checked_in_updater() -> dict:
    try:
        config = json.loads(TAURI_CONFIG_PATH.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as error:
        raise RuntimeError(f"cannot read {TAURI_CONFIG_PATH}: {error}") from error
    updater = config.get("plugins", {}).get("updater")
    if not isinstance(updater, dict):
        raise RuntimeError(f"{TAURI_CONFIG_PATH} has no plugins.updater object")
    return updater


def _endpoint() -> str:
    configured = os.environ.get("TAURI_UPDATER_ENDPOINT", "").strip()
    if configured:
        endpoint = configured
    else:
        checked_in = _checked_in_updater().get("endpoints") or []
        if checked_in:
            endpoint = str(checked_in[0])
        else:
            repository = os.environ.get("GITHUB_REPOSITORY", "").strip()
            if not repository or "/" not in repository:
                raise RuntimeError(
                    "GITHUB_REPOSITORY or TAURI_UPDATER_ENDPOINT is required"
                )
            endpoint = (
                f"https://github.com/{repository}/releases/latest/download/latest.json"
            )
    parsed = urlsplit(endpoint)
    if (
        parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.fragment
    ):
        raise RuntimeError(
            "the updater endpoint must be an absolute HTTPS URL without "
            "credentials or a fragment"
        )
    return endpoint


def _public_key() -> str:
    configured = os.environ.get("TAURI_UPDATER_PUBLIC_KEY", "").strip()
    if configured:
        public_key = configured
    else:
        try:
            public_key_text = PUBLIC_KEY_PATH.read_text(encoding="utf-8")
        except OSError as error:
            raise RuntimeError(f"cannot read {PUBLIC_KEY_PATH}: {error}") from error
        public_key = base64.b64encode(public_key_text.encode("utf-8")).decode("ascii")
    if len(public_key) < 32:
        raise RuntimeError("the updater public key is missing or invalid")
    return public_key


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument(
        "--preview",
        action="store_true",
        help=(
            "unsigned preview release: keep the updater artifacts and feed, "
            "but omit the production macOS Developer ID signing settings"
        ),
    )
    args = parser.parse_args()
    bundle: dict[str, object] = {"createUpdaterArtifacts": True}
    if not args.preview:
        bundle["macOS"] = {
            # Release builds infer the Developer ID identity from the
            # imported APPLE_CERTIFICATE instead of using local ad-hoc signing.
            "signingIdentity": None,
            "hardenedRuntime": True,
        }
    config = {
        "bundle": bundle,
        "plugins": {
            "updater": {
                "pubkey": _public_key(),
                "endpoints": [_endpoint()],
                "windows": {"installMode": "passive"},
            }
        },
    }
    args.output.parent.mkdir(parents=True, exist_ok=True)
    temporary = args.output.with_suffix(args.output.suffix + ".tmp")
    temporary.write_text(
        json.dumps(config, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    os.replace(temporary, args.output)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
