"""Python twin of the E2E harness environment shim (DESK-34).

Harness-owned variables use the current ``DIRGHA_*`` prefix only. The
deprecated legacy harness spellings were removed in DESK-34; setting a
legacy name has no effect.
"""

from __future__ import annotations

import os
from typing import Mapping

HARNESS_ENV_NAMES = (
    "DIRGHA_TEST_PYTHON",
    "DIRGHA_WEB_LIVE",
    "DIRGHA_WEB_PACKAGE_DIR",
    "DIRGHA_WEB_BINARY",
    "DIRGHA_CHROME_PATH",
    "DIRGHA_NATIVE_RESULTS_JSON",
    "DIRGHA_NATIVE_DRIVER_URL",
    "DIRGHA_NATIVE_APP_BINARY",
    "DIRGHA_NATIVE_STUB_STATE",
    "DIRGHA_NATIVE_WORKSPACE",
    "DIRGHA_NATIVE_STUB_WORKSPACE",
    "DIRGHA_NATIVE_STUB_ARTIFACT_DIR",
    "DIRGHA_NATIVE_STUB_REQUEST_LOG",
    "DIRGHA_PYTHON",
    "DIRGHA_SIDECAR_BOOTSTRAP_PYTHON",
    "DIRGHA_SIDECAR_PYTHON",
    "DIRGHA_TARGET_TRIPLE",
)


def read_harness_env(
    name: str, env: Mapping[str, str] | None = None
) -> str | None:
    if name not in HARNESS_ENV_NAMES:
        raise KeyError(f"unknown harness env name: {name}")
    source = os.environ if env is None else env
    value = source.get(name)
    if value is not None and value.strip():
        return value.strip()
    return None
