"""PyInstaller entry: import the package then run the server main.

`--verify-runtime` prints the JSON import probe the desktop packager and
release verifier expect: bundled data present, helper scripts importable,
skill-creator and MCP presets reachable through the frozen modules.
"""

import json
import sys
from pathlib import Path


def _probe() -> int:
    import importlib.util

    checks = {
        "ok": True,
        "skillCreator": importlib.util.find_spec("app_server.server") is not None,
        "bundledMcpPresets": (Path(__file__).parent / "core" / "mcp" / "presets.json").is_file()
        or (Path(sys._MEIPASS) / "core" / "mcp" / "presets.json").is_file()
        if hasattr(sys, "_MEIPASS")
        else False,
        "helperScripts": importlib.util.find_spec("core.harness.code_mode._runner") is not None,
        "modules": [
            name
            for name, spec in (
                ("tools.document_conversion", importlib.util.find_spec("tools.document_conversion")),
            )
            if spec is not None
        ],
        "webAssets": (Path(sys._MEIPASS) / "app_server" / "web_assets").is_dir()
        if hasattr(sys, "_MEIPASS")
        else False,
    }
    print(json.dumps(checks))
    return 0 if all(checks.values()) else 1


def main() -> None:
    if "--verify-runtime" in sys.argv:
        raise SystemExit(_probe())
    from app_server.server import main as server_main

    server_main()


if __name__ == "__main__":
    main()
