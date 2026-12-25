"""Resolve the App Server's per-user state directory.

The App Server used to resolve its state relative to the process working
directory (``.dirgha``). The Linux AppImage launcher (``AppRun.wrapped``)
changes into the read-only ``$APPDIR/usr`` mount, so the sidecar could not
create ``.dirgha`` there and exited with a ``PermissionError``; under
``--appimage-extract-and-run`` the state landed in the ephemeral extraction
directory and was lost when the app exited.

The default is now the desktop app's per-user data directory (the Tauri
``app_data_dir`` for identifier ``ai.dirgha.desktop``) plus ``state``:

* Linux/BSD: ``${XDG_DATA_HOME:-~/.local/share}/ai.dirgha.desktop/state``
* macOS: ``~/Library/Application Support/ai.dirgha.desktop/state``
* Windows: ``%APPDATA%\\ai.dirgha.desktop\\state``

Resolution order:

1. ``DIRGHA_STATE_DIR`` — explicit state directory. Artifacts default to
   ``<state_dir>/artifacts`` unless ``DIRGHA_ARTIFACT_DIR`` is also set.
2. ``DIRGHA_ARTIFACT_DIR`` — legacy explicit artifact root; the state
   directory is its parent, preserving the pre-existing contract.
3. Existing source checkout — when the process is not running from an
   AppImage and the working directory is a Dirgha checkout that already has a
   writable ``.dirgha`` directory, keep using it so existing development
   checkouts retain their state.
4. The per-user data directory above.

All returned paths are absolute; relative environment values resolve against
the working directory and ``~`` expands to the user's home.
"""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

#: Tauri app identifier; the desktop app's ``app_data_dir`` uses this name.
APP_IDENTIFIER = "ai.dirgha.desktop"

#: Explicit state directory override (artifacts default to ``<state>/artifacts``).
STATE_DIR_ENV = "DIRGHA_STATE_DIR"

#: Legacy explicit artifact root; the state directory is its parent.
ARTIFACT_DIR_ENV = "DIRGHA_ARTIFACT_DIR"

#: Set by the AppImage runtime (mounted or extracted); never use the cwd there.
_APPIMAGE_ENV = ("APPDIR", "APPIMAGE")


@dataclass(frozen=True)
class StatePaths:
    """Resolved state and artifact roots for one App Server process."""

    state_dir: Path
    artifact_dir: Path
    source: str


def _expand_user(value: str, home: Path) -> Path:
    if value == "~":
        return home
    if value.startswith("~/") or value.startswith("~\\"):
        return home / value[2:]
    return Path(value).expanduser()


def _absolute(value: str | os.PathLike[str], cwd: Path, home: Path) -> Path:
    path = _expand_user(str(value), home)
    if not path.is_absolute():
        path = cwd / path
    return path.resolve()


def user_data_dir(
    env: Mapping[str, str] | None = None,
    home: Path | str | None = None,
    platform: str | None = None,
) -> Path:
    """Return the desktop app's per-user data directory for this platform."""
    env = os.environ if env is None else env
    home_path = (Path.home() if home is None else Path(home)).expanduser().resolve()
    platform = sys.platform if platform is None else platform
    if platform.startswith("win"):
        base = env.get("APPDATA") or env.get("LOCALAPPDATA")
        if base:
            return _absolute(base, home_path, home_path) / APP_IDENTIFIER
        return home_path / "AppData" / "Roaming" / APP_IDENTIFIER
    if platform == "darwin":
        return home_path / "Library" / "Application Support" / APP_IDENTIFIER
    xdg = env.get("XDG_DATA_HOME", "")
    if xdg and Path(xdg).is_absolute():
        return Path(xdg).resolve() / APP_IDENTIFIER
    return home_path / ".local" / "share" / APP_IDENTIFIER


def _is_source_checkout(cwd: Path) -> bool:
    return (cwd / "app_server" / "__main__.py").is_file()


def _is_writable_dir(path: Path) -> bool:
    return path.is_dir() and os.access(path, os.W_OK | os.X_OK)


def resolve_state_paths(
    env: Mapping[str, str] | None = None,
    cwd: Path | str | None = None,
    home: Path | str | None = None,
    platform: str | None = None,
) -> StatePaths:
    """Resolve the state and artifact directories for the App Server."""
    env = os.environ if env is None else env
    cwd_path = (Path.cwd() if cwd is None else Path(cwd)).expanduser().resolve()
    home_path = (Path.home() if home is None else Path(home)).expanduser().resolve()

    state_override = (env.get(STATE_DIR_ENV) or "").strip()
    artifact_override = (env.get(ARTIFACT_DIR_ENV) or "").strip()

    if state_override:
        state_dir = _absolute(state_override, cwd_path, home_path)
        artifact_dir = (
            _absolute(artifact_override, cwd_path, home_path)
            if artifact_override
            else state_dir / "artifacts"
        )
        return StatePaths(state_dir, artifact_dir, f"env:{STATE_DIR_ENV}")

    if artifact_override:
        artifact_dir = _absolute(artifact_override, cwd_path, home_path)
        return StatePaths(
            artifact_dir.parent, artifact_dir, f"env:{ARTIFACT_DIR_ENV}"
        )

    appimage = any(env.get(name) for name in _APPIMAGE_ENV)
    legacy = cwd_path / ".dirgha"
    if not appimage and _is_source_checkout(cwd_path) and _is_writable_dir(legacy):
        return StatePaths(legacy, legacy / "artifacts", "dev-checkout")

    state_dir = user_data_dir(env=env, home=home_path, platform=platform) / "state"
    return StatePaths(state_dir, state_dir / "artifacts", "user-data")
