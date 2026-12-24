"""Strip AppImage launcher environment before serving the App Server.

The Linux AppImage's ``AppRun`` (linuxdeploy gtk hook) exports ``PYTHONHOME``,
``PYTHONPATH``, ``LD_LIBRARY_PATH``, ``PATH`` and GTK module paths that point
into the mounted ``squashfs-root``. The frozen Python sidecar does not need
them, but every tool command it spawns inherits them - so a user's own
``python3`` fails to find its standard library and system binaries resolve
bundled libraries. Scrub those AppImage-scoped values once at startup so child
processes see the host environment.

The rules live in two places while the Rust conversion is in flight:

* this module's local Python implementation (the fail-closed fallback), and
* ``dirgha-hostd scrub-env`` (``crates/dirgha-hostd``), driven by
  ``dirgha-core``'s ``scrub_launcher_env`` and pinned by the shared fixture
  ``fixtures/exec-env/launcher-scrub-v1.json``.

The Rust CLI is used by default. ``DIRGHA_RUST_EXEC_ENV`` selects the source:
unset or empty behaves like ``auto`` (as do ``1`` and ``auto``), resolving the
``dirgha-hostd`` binary from the frozen sidecar bundle (the directory holding
the frozen sidecar executable, which is where
``desktop/scripts/build-sidecar.py`` copies it), then ``PATH``, then the repo
release build. Any other value is treated as a path to the binary. Setting
``DIRGHA_RUST_EXEC_ENV=0`` (also ``off``/``false``) forces the local Python
implementation. The Python implementation is also the fallback: a missing
binary, non-zero exit, unparseable output, or a delta that disagrees with the
local implementation all fall back to Python with one logged reason instead of
applying a wrong delta.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, MutableMapping

_LOGGER = logging.getLogger(__name__)

#: Flag selecting the Rust ``dirgha-hostd scrub-env`` implementation.
RUST_EXEC_ENV_FLAG = "DIRGHA_RUST_EXEC_ENV"

#: Wire schema shared with ``dirgha.exec-env/v1`` in ``crates/dirgha-core``.
EXEC_ENV_SCHEMA = "dirgha.exec-env/v1"

_HOSTD_BINARY = "dirgha-hostd"
_HOSTD_SUBCOMMAND = "scrub-env"
_NATIVE_TIMEOUT_SECONDS = 10.0
_AUTO_FLAG_VALUES = frozenset({"1", "auto"})
_OFF_FLAG_VALUES = frozenset({"0", "false", "off"})

_INTERPRETER_VARS = ("PYTHONHOME", "PYTHONPATH", "PYTHONSTARTUP")

_PATH_LIST_VARS = ("PATH", "LD_LIBRARY_PATH", "XDG_DATA_DIRS")

_APPIMAGE_SCOPED_VARS = (
    "GTK_DATA_PREFIX",
    "GTK_EXE_PREFIX",
    "GTK_PATH",
    "GTK_IM_MODULE_FILE",
    "GDK_PIXBUF_MODULE_FILE",
    "GSETTINGS_SCHEMA_DIR",
    "GI_TYPELIB_PATH",
    "GIO_MODULE_DIR",
)


@dataclass(frozen=True)
class ScrubOutcome:
    """Which implementation scrubbed the environment, and why it fell back.

    ``source`` is ``"rust"`` only when the ``dirgha-hostd scrub-env`` delta was
    validated against the local implementation and applied. ``fallback_reason``
    is set exactly when the Rust path was attempted (default or explicit) but
    could not be used; it is never silent. Forcing Python with
    ``DIRGHA_RUST_EXEC_ENV=0`` is not a fallback and leaves it ``None``.
    """

    source: str
    fallback_reason: str | None = None


class _NativeScrubError(Exception):
    """The Rust CLI could not produce a trustworthy delta."""


def _in_appimage(value: str, appdir: str) -> bool:
    if not value:
        return False
    if "squashfs-root" in value or "/.mount_" in value:
        return True
    if appdir:
        try:
            value_abs = os.path.abspath(value)
            appdir_abs = os.path.abspath(appdir)
        except (OSError, ValueError):
            return False
        return value_abs == appdir_abs or value_abs.startswith(appdir_abs + os.sep)
    return False


def _launcher_delta(
    env: Mapping[str, str], appdir: str, path_separator: str
) -> tuple[list[str], dict[str, str]]:
    """Local Python implementation of the shared scrub rules.

    Returns ``(remove, set)`` with ``remove`` sorted and ``set`` sorted by key,
    the same shape as the Rust ``ScrubDelta``.
    """
    remove: list[str] = []
    updated: dict[str, str] = {}

    for name in _INTERPRETER_VARS:
        if name in env:
            remove.append(name)

    for name in _PATH_LIST_VARS:
        raw = env.get(name)
        if not raw:
            continue
        kept = [
            part
            for part in raw.split(path_separator)
            if part and not _in_appimage(part, appdir)
        ]
        if kept:
            filtered = path_separator.join(kept)
            if filtered != raw:
                updated[name] = filtered
        else:
            remove.append(name)

    for name in _APPIMAGE_SCOPED_VARS:
        value = env.get(name)
        if value and _in_appimage(value, appdir):
            remove.append(name)

    return sorted(remove), dict(sorted(updated.items()))


def _apply_delta(
    target: MutableMapping[str, str], remove: list[str], updated: dict[str, str]
) -> None:
    for name in remove:
        target.pop(name, None)
    target.update(updated)


def _hostd_executable_name() -> str:
    """The bundled binary's filename on this platform."""
    return f"{_HOSTD_BINARY}.exe" if os.name == "nt" else _HOSTD_BINARY


def _bundled_hostd_path() -> Path | None:
    """The bundle-relative location written by ``desktop/scripts/build-sidecar.py``.

    The release binary is copied beside the frozen sidecar executable (the
    onedir root), which is the directory Tauri ships as the ``app-server/``
    resource. ``None`` outside a frozen bundle: unpackaged runs must not resolve
    a bundle path that does not exist.
    """
    if not getattr(sys, "frozen", False):
        return None
    return Path(sys.executable).resolve().parent / _hostd_executable_name()


def _repo_release_hostd_path() -> Path:
    # Repo build output, relative to this package: app_server/ → repo root.
    return (
        Path(__file__).resolve().parent.parent
        / "target"
        / "release"
        / _hostd_executable_name()
    )


def _searched_hostd_locations() -> str:
    locations = []
    if getattr(sys, "frozen", False):
        locations.append("the frozen sidecar bundle")
    locations.append("PATH")
    locations.append("the repo target/release build")
    return ", ".join(locations)


def _resolve_hostd(flag: str) -> str | None:
    """Resolve the flag value to a hostd binary, or None when it is missing.

    An explicit path is honoured as given. ``1``/``auto`` resolves the bundled
    copy inside a frozen sidecar first (packaged builds must prefer the binary
    that shipped with them), then ``PATH``, then the repo release build.
    """
    if flag.lower() not in _AUTO_FLAG_VALUES:
        candidate = Path(flag)
        if candidate.is_file():
            return str(candidate)
        return shutil.which(flag)

    bundled = _bundled_hostd_path()
    if bundled is not None and bundled.is_file():
        return str(bundled)

    found = shutil.which(_HOSTD_BINARY)
    if found:
        return found

    repo_build = _repo_release_hostd_path()
    if repo_build.is_file():
        return str(repo_build)
    return None


def _validate_delta(payload: Any) -> tuple[list[str], dict[str, str]]:
    if not isinstance(payload, dict):
        raise _NativeScrubError("scrub-env output is not a JSON object")
    remove = payload.get("remove")
    updated = payload.get("set")
    if not isinstance(remove, list) or not all(isinstance(name, str) for name in remove):
        raise _NativeScrubError("scrub-env output has no string 'remove' array")
    if not isinstance(updated, dict) or not all(
        isinstance(name, str) and isinstance(value, str)
        for name, value in updated.items()
    ):
        raise _NativeScrubError("scrub-env output has no string-to-string 'set' object")
    if set(remove) & set(updated):
        raise _NativeScrubError("scrub-env output both removes and sets the same key")
    return remove, updated


def _native_delta(
    binary: str,
    env: Mapping[str, str],
    appdir: str,
    path_separator: str,
) -> tuple[list[str], dict[str, str]]:
    """Run ``dirgha-hostd scrub-env`` once and return its validated delta."""
    request: dict[str, Any] = {
        "schema": EXEC_ENV_SCHEMA,
        "pathSeparator": path_separator,
        "env": dict(env),
    }
    if appdir:
        request["appdir"] = appdir
    try:
        completed = subprocess.run(
            [binary, _HOSTD_SUBCOMMAND],
            input=json.dumps(request),
            capture_output=True,
            text=True,
            timeout=_NATIVE_TIMEOUT_SECONDS,
            check=False,
        )
    except (OSError, subprocess.SubprocessError) as error:
        raise _NativeScrubError(f"cannot run {binary} {_HOSTD_SUBCOMMAND}: {error}") from error

    if completed.returncode != 0:
        detail = completed.stderr.strip().splitlines()
        message = f"{_HOSTD_SUBCOMMAND} exited {completed.returncode}"
        if detail:
            message = f"{message}: {detail[-1]}"
        raise _NativeScrubError(message)

    try:
        payload = json.loads(completed.stdout)
    except json.JSONDecodeError as error:
        raise _NativeScrubError(f"{_HOSTD_SUBCOMMAND} wrote invalid JSON: {error}") from error
    return _validate_delta(payload)


def _fall_back(
    target: MutableMapping[str, str],
    remove: list[str],
    updated: dict[str, str],
    reason: str,
) -> ScrubOutcome:
    _apply_delta(target, remove, updated)
    _LOGGER.warning(
        "exec env scrub fell back to the Python implementation: %s", reason
    )
    return ScrubOutcome(source="python", fallback_reason=reason)


def scrub_launcher_env(
    env: MutableMapping[str, str] | None = None,
) -> ScrubOutcome:
    """Remove interpreter/AppImage paths from ``env`` (defaults to os.environ).

    Uses ``dirgha-hostd scrub-env`` by default, resolving the binary from the
    frozen sidecar bundle, then ``PATH``, then the repo release build.
    ``DIRGHA_RUST_EXEC_ENV=0`` (also ``off``/``false``) forces the local Python
    implementation; an explicit path selects that binary. Any Rust-path failure
    applies the Python delta instead and reports why through the returned
    :class:`ScrubOutcome` and one warning log line.
    """
    target = os.environ if env is None else env
    appdir = target.get("APPDIR", "")
    separator = os.pathsep
    remove, updated = _launcher_delta(target, appdir, separator)

    raw_flag = os.environ.get(RUST_EXEC_ENV_FLAG, "").strip()
    lowered = raw_flag.lower()
    if lowered in _OFF_FLAG_VALUES:
        _apply_delta(target, remove, updated)
        return ScrubOutcome(source="python")

    flag = raw_flag if raw_flag and lowered not in _AUTO_FLAG_VALUES else "auto"
    flag_desc = repr(raw_flag) if raw_flag else "unset (default auto)"
    binary = _resolve_hostd(flag)
    if binary is None:
        return _fall_back(
            target,
            remove,
            updated,
            f"{RUST_EXEC_ENV_FLAG}={flag_desc}: {_HOSTD_BINARY} binary not found "
            f"(searched {_searched_hostd_locations()}); using the Python scrub",
        )

    try:
        native_remove, native_updated = _native_delta(binary, target, appdir, separator)
    except _NativeScrubError as error:
        return _fall_back(
            target, remove, updated, f"{RUST_EXEC_ENV_FLAG}={flag_desc}: {error}"
        )

    if (native_remove, native_updated) != (remove, updated):
        return _fall_back(
            target,
            remove,
            updated,
            f"{RUST_EXEC_ENV_FLAG}={flag_desc}: {_HOSTD_BINARY} {_HOSTD_SUBCOMMAND} "
            "delta disagreed with the local parity implementation",
        )

    _apply_delta(target, native_remove, native_updated)
    return ScrubOutcome(source="rust")
