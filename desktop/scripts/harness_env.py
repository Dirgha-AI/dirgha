"""Python twin of the E2E harness environment compatibility shim (DESK-34).

Harness-owned variables use the current ``DIRGHA_*`` prefix. Every lookup
prefers the current name and falls back to the deprecated legacy ``DEEPCODE_*``
spelling until the cutover is complete; new scripts must set ``DIRGHA_*`` only.
"""

from __future__ import annotations

import os
from typing import Mapping

HARNESS_ENV_ALIASES = {
    "DIRGHA_TEST_PYTHON": "DEEPCODE_TEST_PYTHON",
    "DIRGHA_WEB_LIVE": "DEEPCODE_WEB_LIVE",
    "DIRGHA_WEB_PACKAGE_DIR": "DEEPCODE_WEB_PACKAGE_DIR",
    "DIRGHA_WEB_BINARY": "DEEPCODE_WEB_BINARY",
    "DIRGHA_CHROME_PATH": "DEEPCODE_CHROME_PATH",
    "DIRGHA_NATIVE_RESULTS_JSON": "DEEPCODE_NATIVE_RESULTS_JSON",
    "DIRGHA_NATIVE_DRIVER_URL": "DEEPCODE_NATIVE_DRIVER_URL",
    "DIRGHA_NATIVE_APP_BINARY": "DEEPCODE_NATIVE_APP_BINARY",
    "DIRGHA_NATIVE_STUB_STATE": "DEEPCODE_NATIVE_STUB_STATE",
    "DIRGHA_NATIVE_WORKSPACE": "DEEPCODE_NATIVE_WORKSPACE",
    "DIRGHA_NATIVE_STUB_WORKSPACE": "DEEPCODE_NATIVE_STUB_WORKSPACE",
    "DIRGHA_NATIVE_STUB_ARTIFACT_DIR": "DEEPCODE_NATIVE_STUB_ARTIFACT_DIR",
    "DIRGHA_NATIVE_STUB_REQUEST_LOG": "DEEPCODE_NATIVE_STUB_REQUEST_LOG",
    "DIRGHA_PYTHON": "DEEPCODE_PYTHON",
    "DIRGHA_SIDECAR_BOOTSTRAP_PYTHON": "DEEPCODE_SIDECAR_BOOTSTRAP_PYTHON",
    "DIRGHA_SIDECAR_PYTHON": "DEEPCODE_SIDECAR_PYTHON",
    "DIRGHA_TARGET_TRIPLE": "DEEPCODE_TARGET_TRIPLE",
}


def read_harness_env(
    name: str, env: Mapping[str, str] | None = None
) -> str | None:
    legacy = HARNESS_ENV_ALIASES.get(name)
    if legacy is None:
        raise KeyError(f"unknown harness env name: {name}")
    source = os.environ if env is None else env
    current = source.get(name)
    if current is not None and current.strip():
        return current.strip()
    fallback = source.get(legacy)
    if fallback is not None and fallback.strip():
        return fallback.strip()
    return None
