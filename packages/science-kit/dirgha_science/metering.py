"""Provider-metering cross-check for worker token claims (redteam gap #5).

Workers self-report token/cost usage; that claim is untrusted. When a
provider usage log is available, its numbers win and the worker claim is
only used to decide whether the meter verified the claim (within 1%).
"""
from __future__ import annotations

import json
import math
from dataclasses import dataclass


@dataclass
class MeterReading:
    tokens: int
    usd: float
    source: str = "provider-log"


def _is_number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def parse_provider_usage(text: str) -> MeterReading | None:
    """Return the last JSON line in ``text`` with numeric tokens/usd.

    Lines that are not JSON objects, or that lack a numeric ``tokens``
    and/or ``usd`` field, are skipped. A missing field defaults to 0.
    Returns ``None`` when no such line exists.
    """
    if not text:
        return None
    for line in reversed(text.splitlines()):
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except ValueError:
            continue
        if not isinstance(obj, dict):
            continue
        has_tokens = "tokens" in obj and _is_number(obj["tokens"])
        has_usd = "usd" in obj and _is_number(obj["usd"])
        if not (has_tokens or has_usd):
            continue
        return MeterReading(
            tokens=int(obj["tokens"]) if has_tokens else 0,
            usd=float(obj["usd"]) if has_usd else 0.0,
            source="provider-log",
        )
    return None


def _discrepancy_pct(worker_tokens: int, provider_tokens: int) -> float:
    if worker_tokens == 0:
        return 0.0 if provider_tokens == 0 else 100.0
    return abs(provider_tokens - worker_tokens) / worker_tokens * 100.0


def cross_check_budget(
    worker_tokens: int,
    worker_usd: float,
    provider: MeterReading | None,
) -> dict:
    """Cross-check a worker's self-reported usage against the provider meter.

    If ``provider`` is present its numbers are reported
    (``token_source="provider-metered"``) even on mismatch;
    ``meter_verified`` is True only when provider tokens are within 1%
    of the worker claim. ``discrepancy_pct`` is the absolute token
    discrepancy relative to ``worker_tokens``. Without a provider
    reading the worker claim is reported as ``worker-self-reported``,
    unverified, with no discrepancy.
    """
    if provider is None:
        return {
            "tokens": worker_tokens,
            "usd": worker_usd,
            "token_source": "worker-self-reported",
            "meter_verified": False,
            "discrepancy_pct": None,
        }
    discrepancy_pct = _discrepancy_pct(worker_tokens, provider.tokens)
    return {
        "tokens": provider.tokens,
        "usd": provider.usd,
        "token_source": "provider-metered",
        "meter_verified": discrepancy_pct <= 1.0,
        "discrepancy_pct": discrepancy_pct,
    }
