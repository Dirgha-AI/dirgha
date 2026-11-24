"""Entry point: `.venv/bin/python -m app_server` (see src-tauri sidecar)."""

from .server import main

if __name__ == "__main__":
    raise SystemExit(main())
