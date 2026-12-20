"""Tests for persisted telemetry consent (default off, no sender)."""

from __future__ import annotations

import io
import json
import os
from pathlib import Path

import pytest

from app_server import AppServer, ArtifactStore, RpcError
from app_server import telemetry_consent


def test_default_is_off_when_no_record_exists(tmp_path):
    record = telemetry_consent.read_telemetry_consent(tmp_path)
    assert record["version"] == 1
    assert record["enabled"] is False
    assert record["payloadVersion"] == telemetry_consent.DEFAULT_PAYLOAD_VERSION
    assert record["timestamp"] is None


def test_set_persists_versioned_record_and_round_trips(tmp_path):
    record = telemetry_consent.write_telemetry_consent(True, root=tmp_path)
    assert record["version"] == telemetry_consent.CONSENT_VERSION
    assert record["enabled"] is True
    assert record["payloadVersion"] == telemetry_consent.DEFAULT_PAYLOAD_VERSION
    assert record["timestamp"]
    stored = json.loads(
        (tmp_path / "telemetry-consent.json").read_text(encoding="utf-8")
    )
    assert stored == record
    if os.name != "nt":
        assert (
            (tmp_path / "telemetry-consent.json").stat().st_mode & 0o777
        ) == 0o600
    assert telemetry_consent.read_telemetry_consent(tmp_path) == record

    off = telemetry_consent.write_telemetry_consent(False, root=tmp_path)
    assert off["enabled"] is False
    assert telemetry_consent.read_telemetry_consent(tmp_path)["enabled"] is False


@pytest.mark.parametrize(
    "body",
    [
        "{not json",
        "[]",
        json.dumps({"version": 2, "enabled": True, "payloadVersion": "2026-12-1"}),
        json.dumps({"version": 1, "enabled": "yes", "payloadVersion": "2026-12-1"}),
        json.dumps({"version": 1, "enabled": True}),
        json.dumps(
            {
                "version": 1,
                "enabled": True,
                "payloadVersion": telemetry_consent.DEFAULT_PAYLOAD_VERSION,
                "timestamp": "not-a-time",
            }
        ),
    ],
)
def test_malformed_or_wrong_version_records_fail_closed(tmp_path, body):
    (tmp_path / "telemetry-consent.json").write_text(body, encoding="utf-8")
    record = telemetry_consent.read_telemetry_consent(tmp_path)
    assert record["enabled"] is False


def test_stale_payload_version_reads_as_off(tmp_path):
    (tmp_path / "telemetry-consent.json").write_text(
        json.dumps(
            {
                "version": 1,
                "enabled": True,
                "payloadVersion": "2020-01-1",
                "timestamp": "2026-12-20T00:00:00Z",
            }
        ),
        encoding="utf-8",
    )
    record = telemetry_consent.read_telemetry_consent(tmp_path)
    assert record["enabled"] is False
    assert record["payloadVersion"] == "2020-01-1"


def test_write_rejects_bad_types(tmp_path):
    with pytest.raises(RpcError) as caught:
        telemetry_consent.write_telemetry_consent("yes", root=tmp_path)  # type: ignore[arg-type]
    assert caught.value.code == -32602
    with pytest.raises(RpcError):
        telemetry_consent.write_telemetry_consent(
            True, payload_version="", root=tmp_path
        )


def test_consent_rpcs_default_off_and_persist(tmp_path):
    server = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        enable_upstream=False,
    )
    got = server.handle_request(
        {"jsonrpc": "2.0", "id": 1, "method": "telemetry/consent/get", "params": {}}
    )
    assert got["result"]["enabled"] is False
    assert got["result"]["consent"]["enabled"] is False
    assert got["result"]["timestamp"] is None

    enabled = server.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 2,
            "method": "telemetry/consent/set",
            "params": {"enabled": True},
        }
    )
    assert "error" not in enabled
    result = enabled["result"]
    assert result["enabled"] is True
    assert result["version"] == 1
    assert result["payloadVersion"] == telemetry_consent.DEFAULT_PAYLOAD_VERSION
    assert result["timestamp"]
    assert result["consent"]["enabled"] is True

    # A fresh server over the same state reads the persisted record.
    again = AppServer(
        ArtifactStore(tmp_path / "artifacts"),
        io.StringIO(),
        enable_upstream=False,
    )
    reread = again.handle_request(
        {"jsonrpc": "2.0", "id": 3, "method": "telemetry/consent/get", "params": {}}
    )
    assert reread["result"]["enabled"] is True
    assert reread["result"]["timestamp"] == result["timestamp"]

    off = again.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 4,
            "method": "telemetry/consent/set",
            "params": {"enabled": False},
        }
    )
    assert off["result"]["enabled"] is False

    bad = again.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 5,
            "method": "telemetry/consent/set",
            "params": {"enabled": "yes"},
        }
    )
    assert bad["error"]["code"] == -32602
    assert bad["error"]["data"]["code"] == "INVALID_REQUEST"

    unknown = again.handle_request(
        {
            "jsonrpc": "2.0",
            "id": 6,
            "method": "telemetry/consent/set",
            "params": {"enabled": True, "extra": 1},
        }
    )
    assert unknown["error"]["code"] == -32602
