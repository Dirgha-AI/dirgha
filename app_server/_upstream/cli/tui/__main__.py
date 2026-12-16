"""``python -m cli.tui`` — launch the interactive DeepCode TUI."""

from app_server._upstream.cli.tui.app import main

if __name__ == "__main__":
    raise SystemExit(main())
