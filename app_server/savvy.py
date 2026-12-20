"""Local Savvy preference bridge for Dirgha Desktop.

The desktop sidecar runs the vendored upstream runtime with an isolated
``DEEPCODE_HOME``, so its settings store is not the CLI's
``~/.dirgha/config.json``. This module is the one place Desktop reads and
writes the CLI's Savvy opt-in, using the same rules as
``src/mcp/savvy-mcp.ts`` and ``src/cli/subcommands/savvy.ts``:

- Default OFF: missing, unreadable, malformed or non-boolean values mean
  disabled; only ``savvy.enabled === true`` enables it.
- Detection never executes anything: ``SAVVY_BIN`` is authoritative when set
  (a broken override reports "not installed" rather than falling back to
  PATH); otherwise PATH is scanned for ``savvy`` (``savvy.exe`` on Windows).
- Writes preserve every other key (including sibling keys inside ``savvy``)
  through a private temp file + atomic replace. Malformed JSON is tolerated:
  the file is rewritten with a warning, matching the CLI.
- Desktop never installs, probes or starts Savvy; enabling only records the
  preference the CLI's lazy MCP loader reads.
"""

from __future__ import annotations

import json
import os
import stat
import sys
import tempfile
from pathlib import Path
from typing import Any, Mapping

SAVVY_MCP_SERVER_NAME = "savvy"
#: Computer-use turns exceed the 30 s MCP default; Savvy gets 120 s.
SAVVY_MCP_TIMEOUT_MS = 120_000
SAVVY_INSTALL_HINT = "pip install dirgha-savvy"


def savvy_config_path() -> Path:
    """Path of the user-level CLI config that holds the Savvy preference."""
    return Path.home() / ".dirgha" / "config.json"


def _is_executable_file(path: Path, platform: str) -> bool:
    try:
        mode = path.stat()
        if not stat.S_ISREG(mode.st_mode):
            return False
        if platform == "win32":
            return True
        return os.access(path, os.X_OK)
    except OSError:
        return False


def detect_savvy(
    *,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    """Locate the Savvy executable without executing anything."""
    env = os.environ if env is None else env
    platform = sys.platform if platform is None else platform
    override = (env.get("SAVVY_BIN") or "").strip()
    if override:
        if _is_executable_file(Path(override), platform):
            return {"installed": True, "command": override, "source": "env"}
        return {"installed": False, "command": None, "source": None}

    path_var = env.get("PATH") or env.get("Path") or ""
    names = ("savvy.exe", "savvy") if platform == "win32" else ("savvy",)
    for raw_dir in path_var.split(os.pathsep):
        directory = raw_dir.strip().strip('"')
        if not directory:
            continue
        for name in names:
            candidate = Path(directory) / name
            if _is_executable_file(candidate, platform):
                return {
                    "installed": True,
                    "command": str(candidate),
                    "source": "path",
                }
    return {"installed": False, "command": None, "source": None}


def read_savvy_enabled(config_path: Path | str | None = None) -> bool:
    """Read the Savvy opt-in flag; anything but ``true`` means disabled."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    try:
        if not path.exists():
            return False
        parsed = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return False
    if not isinstance(parsed, dict):
        return False
    savvy = parsed.get("savvy")
    if not isinstance(savvy, dict):
        return False
    return savvy.get("enabled") is True


def write_savvy_enabled(
    enabled: bool,
    config_path: Path | str | None = None,
) -> str | None:
    """Persist ``savvy.enabled``, preserving all other keys.

    Returns a warning string when the existing file was malformed and had to
    be rewritten, otherwise ``None``. Mirrors the CLI's temp-file + rename
    write so a crash cannot leave a partial config behind.
    """
    path = Path(config_path) if config_path is not None else savvy_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)

    raw: dict[str, Any] = {}
    malformed = False
    try:
        if path.exists():
            parsed = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                raw = parsed
            else:
                malformed = True
    except (OSError, ValueError):
        malformed = True

    existing_savvy = raw.get("savvy")
    savvy = dict(existing_savvy) if isinstance(existing_savvy, dict) else {}
    savvy["enabled"] = bool(enabled)
    raw["savvy"] = savvy

    descriptor, tmp_name = tempfile.mkstemp(
        prefix=f".config.json.{os.getpid()}.",
        suffix=".tmp",
        dir=str(path.parent),
    )
    handle: Any | None = None
    try:
        # fchmod is POSIX-only; Windows has no equivalent and must skip it.
        if hasattr(os, "fchmod"):
            os.fchmod(descriptor, 0o600)
        handle = os.fdopen(descriptor, "w", encoding="utf-8")
        with handle:
            json.dump(raw, handle, indent=2)
            handle.write("\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(tmp_name, path)
    except BaseException:
        if handle is None:
            try:
                os.close(descriptor)
            except OSError:
                pass
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise

    if malformed:
        return (
            f"[dirgha] warning: {path} was malformed; rewriting it with the "
            "savvy preference."
        )
    return None


def get_savvy_status(
    *,
    config_path: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    """Compute the current Savvy status without executing anything."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    enabled = read_savvy_enabled(path)
    detection = detect_savvy(env=env, platform=platform)
    hint = None
    if enabled and not detection["installed"]:
        hint = (
            f"Savvy is enabled but not installed. Install it with: "
            f"{SAVVY_INSTALL_HINT} (or set SAVVY_BIN to the executable)."
        )
    return {
        "enabled": enabled,
        "installed": detection["installed"],
        "command": detection["command"],
        "source": detection["source"],
        "configPath": str(path),
        "hint": hint,
        "warning": None,
    }


def set_savvy_enabled(
    enabled: bool,
    *,
    config_path: Path | str | None = None,
    env: Mapping[str, str] | None = None,
    platform: str | None = None,
) -> dict[str, Any]:
    """Persist the preference and return the fresh status plus any warning."""
    path = Path(config_path) if config_path is not None else savvy_config_path()
    warning = write_savvy_enabled(bool(enabled), path)
    status = get_savvy_status(config_path=path, env=env, platform=platform)
    status["warning"] = warning
    return status
