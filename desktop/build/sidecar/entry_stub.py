"""PyInstaller entry: import the package then run the server main.

`--verify-runtime` prints the JSON import probe the desktop packager and
release verifier expect: bundled data present, helper scripts importable,
skill-creator and MCP presets reachable through the frozen modules, and the
vendored App Server implementation included in the freeze.
"""

from __future__ import annotations

import importlib
import importlib.util
import json
import sys
from pathlib import Path

VENDORED_MODULES = (
    "app_server._upstream.app_server.server",
    "app_server._upstream.app_server.dispatcher",
    "app_server._upstream.core.mcp.presets",
)
UPSTREAM_HELPER_SCRIPTS = (
    "app_server/_upstream/core/harness/windows_sandbox.py",
    "app_server/_upstream/core/harness/code_mode/_runner.py",
)


def _bundle_root() -> Path:
    configured = getattr(sys, "_MEIPASS", None)
    return Path(configured) if configured else Path(__file__).resolve().parent


def _has_spec(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, AttributeError, ValueError):
        return False


def _importable(name: str) -> bool:
    try:
        importlib.import_module(name)
    except Exception:
        return False
    return True


def _valid_preset_bundle(path: Path) -> bool:
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError):
        return False
    presets = payload.get("presets") if isinstance(payload, dict) else None
    return isinstance(presets, list) and bool(presets) and all(
        isinstance(preset, dict) and bool(preset.get("id")) for preset in presets
    )


def _probe() -> int:
    frozen = hasattr(sys, "_MEIPASS")
    root = _bundle_root()
    upstream = root / "app_server" / "_upstream" / "core"
    vendored_modules = {name: _importable(name) for name in VENDORED_MODULES}
    checks = {
        "ok": True,
        "skillCreator": _has_spec("app_server.server"),
        "bundledMcpPresets": frozen
        and (
            (Path(__file__).parent / "core" / "mcp" / "presets.json").is_file()
            or (root / "core" / "mcp" / "presets.json").is_file()
        ),
        "helperScripts": _has_spec("core.harness.code_mode._runner"),
        "modules": [
            name for name in ("tools.document_conversion",) if _has_spec(name)
        ],
        "webAssets": frozen and (root / "app_server" / "web_assets").is_dir(),
        "vendoredAppServer": vendored_modules[
            "app_server._upstream.app_server.server"
        ],
        "vendoredDispatcher": vendored_modules[
            "app_server._upstream.app_server.dispatcher"
        ],
        "vendoredMcpPresetsModule": vendored_modules[
            "app_server._upstream.core.mcp.presets"
        ],
        "bundledUpstreamMcpPresets": frozen
        and _valid_preset_bundle(upstream / "mcp" / "presets.json"),
        "upstreamGoalPrompts": frozen
        and (upstream / "application" / "goal_prompts" / "continuation.md").is_file(),
        "builtinSkills": frozen
        and (upstream / "skills" / "builtin" / "UPSTREAM_SOURCES.json").is_file()
        and (upstream / "skills" / "builtin" / "skill-creator" / "SKILL.md").is_file(),
        "upstreamHelperScripts": frozen
        and all((root / script).is_file() for script in UPSTREAM_HELPER_SCRIPTS),
    }
    checks["ok"] = all(value for key, value in checks.items() if key != "ok")
    print(json.dumps(checks))
    return 0 if checks["ok"] else 1


def main() -> None:
    if "--verify-runtime" in sys.argv:
        raise SystemExit(_probe())
    from app_server.server import main as server_main

    server_main()


if __name__ == "__main__":
    main()
