"""Run the local DeepCode service: `python -m app_server.service`."""

from ._upstream.app_server.service import main

if __name__ == "__main__":
    raise SystemExit(main())
