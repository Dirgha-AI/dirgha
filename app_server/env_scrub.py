"""Strip AppImage launcher environment before serving the App Server.

The Linux AppImage's ``AppRun`` (linuxdeploy gtk hook) exports ``PYTHONHOME``,
``PYTHONPATH``, ``LD_LIBRARY_PATH``, ``PATH`` and GTK module paths that point
into the mounted ``squashfs-root``. The frozen Python sidecar does not need
them, but every tool command it spawns inherits them - so a user's own
``python3`` fails to find its standard library and system binaries resolve
bundled libraries. Scrub those AppImage-scoped values once at startup so child
processes see the host environment.
"""

from __future__ import annotations

import os
from typing import MutableMapping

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


def scrub_launcher_env(env: MutableMapping[str, str] | None = None) -> None:
    """Remove interpreter/AppImage paths from ``env`` (defaults to os.environ)."""
    target = os.environ if env is None else env
    appdir = target.get("APPDIR", "")
    for name in _INTERPRETER_VARS:
        target.pop(name, None)
    for name in _PATH_LIST_VARS:
        raw = target.get(name)
        if not raw:
            continue
        kept = [part for part in raw.split(os.pathsep) if part and not _in_appimage(part, appdir)]
        if kept:
            target[name] = os.pathsep.join(kept)
        else:
            target.pop(name, None)
    for name in _APPIMAGE_SCOPED_VARS:
        value = target.get(name)
        if value and _in_appimage(value, appdir):
            target.pop(name, None)
