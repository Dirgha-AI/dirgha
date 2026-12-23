"""Entry point: `.venv/bin/python -m app_server` (see src-tauri sidecar)."""

import sys

_SERVICE_FLAGS = {
    "--serve",
    "--web",
    "--service",
    "--managed-config",
    "--database",
    "--port",
    "--foreground",
}


def main(argv: list[str] | None = None) -> int:
    arguments = sys.argv[1:] if argv is None else argv
    if any(
        argument in _SERVICE_FLAGS or argument.startswith("--database=")
        for argument in arguments
    ):
        from ._upstream.app_server.__main__ import main as upstream_main

        return upstream_main(arguments)
    from .server import main as stdio_main

    return stdio_main()


if __name__ == "__main__":
    raise SystemExit(main())
