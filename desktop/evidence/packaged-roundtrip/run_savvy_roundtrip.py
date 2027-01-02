"""RPC-level Savvy config bridge round-trip (DESK-02 verification lane).

Drives the real app-server JSON-RPC surface from source:

    savvy/status  -> savvy/set-enabled(true) -> savvy/status
                  -> savvy/set-enabled(false) -> savvy/status

The desktop contract calls these operations config/read and config/write; the
wire method names are ``savvy/status`` and ``savvy/set-enabled``
(see app_server/server.py:469-477 and desktop/src/generated/app-server.ts:220).

Run from the repository root so ``app_server`` is importable:

    python desktop/evidence/packaged-roundtrip/run_savvy_roundtrip.py
"""

from __future__ import annotations

import io
import json
import os
import sys
import tempfile
from pathlib import Path


def run() -> tuple[list[dict], dict[str, bool]]:
    # ignore_cleanup_errors: a failed write leaves the mkstemp descriptor open
    # on Windows, which keeps the stray .tmp file locked at teardown.
    with tempfile.TemporaryDirectory(
        prefix="savvy-rt-", ignore_cleanup_errors=True
    ) as tmp_raw:
        tmp = Path(tmp_raw)
        home = tmp / "home"
        home.mkdir()

        # Isolate the CLI user config (~/.dirgha/config.json) under a temp home
        # so the check never touches the operator's real preference file.
        os.environ["USERPROFILE"] = str(home)
        os.environ["HOME"] = str(home)

        # Run from anywhere: the repo root (holding app_server/) goes on sys.path.
        repo_root = Path(__file__).resolve().parents[3]
        if str(repo_root) not in sys.path:
            sys.path.insert(0, str(repo_root))

        from app_server import AppServer, ArtifactStore

        server = AppServer(
            ArtifactStore(tmp / "artifacts"), io.StringIO(), enable_upstream=False
        )

        def call(method: str, params: dict | None = None) -> dict:
            request = {
                "jsonrpc": "2.0",
                "id": method,
                "method": method,
                "params": params or {},
            }
            try:
                return server.handle_request(request)
            except BaseException as exc:  # noqa: BLE001 - record, never crash
                return {"transportError": f"{type(exc).__name__}: {exc}"}

        steps: list[dict] = []

        def record(label: str, response: dict) -> dict:
            steps.append({"step": label, "response": response})
            return response

        s1 = record("1 savvy/status (initial read)", call("savvy/status"))
        s2 = record("2 savvy/set-enabled true", call("savvy/set-enabled", {"enabled": True}))
        s3 = record("3 savvy/status (read after enable)", call("savvy/status"))
        s4 = record("4 savvy/set-enabled false", call("savvy/set-enabled", {"enabled": False}))
        s5 = record("5 savvy/status (read after disable)", call("savvy/status"))

        # ``record`` returns the raw JSON-RPC response, so read ``result``
        # directly; an error response has no ``result`` key at all.
        def enabled_of(response: dict):
            return response.get("result", {}).get("enabled")

        verdicts = {
            "initial_read_is_false": enabled_of(s1) is False,
            "write_true_accepted": "result" in s2,
            "read_after_enable_is_true": enabled_of(s3) is True,
            "write_false_accepted": "result" in s4,
            "read_after_disable_is_false": enabled_of(s5) is False,
        }
        return steps, verdicts


if __name__ == "__main__":
    steps, verdicts = run()
    print(json.dumps({"steps": steps, "verdicts": verdicts}, indent=2, default=str))
    print("\nROUND_TRIP_PASS=" + str(all(verdicts.values())).upper())
