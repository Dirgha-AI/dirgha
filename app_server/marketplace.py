"""Marketplace RPC bridge for Dirgha Desktop.

The desktop app-server never keeps a second wallet ledger or order store.
Every marketplace read and command is forwarded to the Abundance service
contract (``/api/v1/jobs``, ``/api/v1/workers``, ``/api/v1/disputes`` and the
wallet/receipts/reputation reads) over HTTP. When no service is configured the
methods fail with a typed ``MARKETPLACE_NOT_CONFIGURED`` error so the screens
show an honest offline state instead of fixture data.

Configuration (environment, never logged and never placed in a URL):

- ``DIRGHA_MARKETPLACE_API_URL`` — base URL of the Abundance service.
- ``DIRGHA_MARKETPLACE_API_TOKEN`` — optional bearer token.
- ``DIRGHA_MARKETPLACE_SIMULATION`` — ``1``/``true`` marks a simulated rail.
- ``DIRGHA_MARKETPLACE_TIMEOUT_SECONDS`` — request timeout (1–30 s, default 8).
"""

from __future__ import annotations

import json
import os
import socket
import urllib.error
import urllib.parse
import urllib.request
import uuid
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any, Callable, Mapping

from .errors import RpcError

DEFAULT_TIMEOUT_SECONDS = 8.0
MAX_TIMEOUT_SECONDS = 30.0
DEFAULT_CURRENCY = "usd_cents"

PARTY_TYPES = frozenset({"agent", "human", "robot", "guild", "factory", "organization"})
VISIBILITIES = frozenset({"private", "invite-only", "public"})
FRESHNESS_SOURCES = frozenset({"live", "cached", "stale", "unavailable"})
RECONCILIATIONS = frozenset({"reconciled", "pending", "unknown"})
ROLES = frozenset({"requester", "worker", "mediator", "observer", "admin", "none"})
RECEIPT_STATUSES = frozenset({"verified", "legacy-unchecked", "failed"})
RECEIPT_KINDS = frozenset(
    {
        "terms",
        "policy-decision",
        "execution",
        "approval",
        "payment-attempt",
        "rail-settlement",
        "dispute-resolution",
    }
)
COMMANDS = frozenset(
    {
        "fund",
        "verify",
        "release",
        "dispute",
        "refund",
        "approve",
        "reject",
        "deliver",
        "accept-bid",
        "publish",
        "cancel",
    }
)
MILESTONE_COMMANDS = frozenset({"verify", "release", "dispute", "refund"})
DECISIONS = frozenset({"accepted", "rejected", "changes-requested"})
OPERATION_STATUSES = frozenset({"pending", "succeeded", "failed", "unknown"})


class InvalidParams(RpcError):
    """Parameter validation failure with the shared INVALID_REQUEST shape."""

    def __init__(self, message: str) -> None:
        super().__init__(
            -32602,
            message,
            {
                "code": "INVALID_REQUEST",
                "retryable": False,
                "correlationId": _correlation_id(),
            },
        )


def _only(params: dict[str, Any], *allowed: str) -> None:
    unknown = set(params) - set(allowed)
    if unknown:
        raise InvalidParams(f"unknown parameter(s): {', '.join(sorted(unknown))}")


def _string(
    params: dict[str, Any], name: str, *, required: bool = True, allow_empty: bool = False
) -> str | None:
    value = params.get(name)
    if value is None and not required:
        return None
    if not isinstance(value, str) or (not allow_empty and not value.strip()):
        requirement = "a string" if allow_empty else "a non-empty string"
        raise InvalidParams(f"{name} must be {requirement}")
    return value


def _optional_integer(
    params: dict[str, Any], name: str, *, minimum: int = 0, maximum: int = 1000
) -> int | None:
    if name not in params or params[name] is None:
        return None
    value = params[name]
    if isinstance(value, bool) or not isinstance(value, int):
        raise InvalidParams(f"{name} must be an integer")
    if not minimum <= value <= maximum:
        raise InvalidParams(f"{name} must be between {minimum} and {maximum}")
    return value


def _string_array(
    params: dict[str, Any], name: str, *, maximum: int = 100
) -> tuple[str, ...]:
    value = params.get(name, [])
    if not isinstance(value, list) or any(
        not isinstance(item, str) or not item.strip() for item in value
    ):
        raise InvalidParams(f"{name} must be an array of non-empty strings")
    if len(value) > maximum:
        raise InvalidParams(f"{name} may contain at most {maximum} entries")
    return tuple(value)


def _now_iso() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _correlation_id() -> str:
    return f"mkt-{uuid.uuid4().hex[:12]}"


def _error(
    code: str,
    message: str,
    *,
    retryable: bool,
    correlation_id: str | None = None,
    details: dict[str, Any] | None = None,
    numeric: int = -32000,
) -> RpcError:
    data: dict[str, Any] = {
        "code": code,
        "retryable": retryable,
        "correlationId": correlation_id or _correlation_id(),
    }
    if details:
        data["details"] = details
    return RpcError(numeric, message, data)


class _TransportFailure(Exception):
    """The request never produced an HTTP response."""

    def __init__(self, kind: str, message: str) -> None:
        super().__init__(message)
        self.kind = kind


@dataclass(frozen=True)
class HttpResponse:
    status: int
    headers: Mapping[str, str]
    body: bytes


Transport = Callable[[str, str, dict[str, str], bytes | None, float], HttpResponse]


def _urllib_transport(
    method: str,
    url: str,
    headers: dict[str, str],
    body: bytes | None,
    timeout: float,
) -> HttpResponse:
    request = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=timeout) as response:
            return HttpResponse(
                status=int(response.status),
                headers={key: value for key, value in response.headers.items()},
                body=response.read(),
            )
    except urllib.error.HTTPError as exc:
        try:
            payload = exc.read()
        except OSError:
            payload = b""
        return HttpResponse(
            status=int(exc.code),
            headers={key: value for key, value in (exc.headers or {}).items()},
            body=payload,
        )
    except (socket.timeout, TimeoutError) as exc:
        raise _TransportFailure("timeout", "The marketplace service did not answer in time.") from exc
    except urllib.error.URLError as exc:
        reason = exc.reason
        if isinstance(reason, (socket.timeout, TimeoutError)):
            raise _TransportFailure(
                "timeout", "The marketplace service did not answer in time."
            ) from exc
        raise _TransportFailure(
            "unreachable", "The marketplace service could not be reached."
        ) from exc
    except OSError as exc:
        raise _TransportFailure(
            "unreachable", "The marketplace service could not be reached."
        ) from exc


def _camel_key(key: str) -> str:
    if "_" not in key:
        return key
    head, *rest = key.split("_")
    return head + "".join(part[:1].upper() + part[1:] for part in rest)


def _camelize(value: Any) -> Any:
    if isinstance(value, dict):
        return {_camel_key(str(key)): _camelize(item) for key, item in value.items()}
    if isinstance(value, list):
        return [_camelize(item) for item in value]
    return value


def _dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _list(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _text(value: Any, default: str = "") -> str:
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return default


def _nullable_text(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return None


def _int(value: Any, default: int = 0) -> int:
    if isinstance(value, bool):
        return default
    if isinstance(value, int):
        return value
    if isinstance(value, str):
        try:
            return int(value)
        except ValueError:
            return default
    return default


def _bool(value: Any, default: bool = False) -> bool:
    return value if isinstance(value, bool) else default


def _enum(value: Any, allowed: frozenset[str], default: str) -> str:
    return value if isinstance(value, str) and value in allowed else default


def _money(raw: Any, default_currency: str = DEFAULT_CURRENCY) -> dict[str, str]:
    if isinstance(raw, dict):
        amount = raw.get("amountMinor", raw.get("amount_minor", raw.get("amount", "0")))
        currency = raw.get("currency", default_currency)
        return {
            "amountMinor": _text(amount, "0"),
            "currency": _text(currency, default_currency),
        }
    if raw is not None:
        return {"amountMinor": _text(raw, "0"), "currency": default_currency}
    return {"amountMinor": "0", "currency": default_currency}


def _party(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "principalId": _text(data.get("principalId", data.get("principal_id", data.get("id", "")))),
        "displayName": _text(data.get("displayName", data.get("display_name", data.get("name", "")))),
        "partyType": _enum(data.get("partyType", data.get("party_type")), PARTY_TYPES, "agent"),
        "walletId": _nullable_text(data.get("walletId", data.get("wallet_id"))),
        "responsiblePrincipal": _nullable_text(
            data.get("responsiblePrincipal", data.get("responsible_principal"))
        ),
    }


def _freshness(raw: Any, headers: Mapping[str, str], status: int) -> dict[str, Any]:
    data = _dict(raw)
    header_as_of = headers.get("X-Data-As-Of") or headers.get("Date")
    return {
        "asOf": _text(data.get("asOf", data.get("as_of")), header_as_of or _now_iso()),
        "source": _enum(data.get("source"), FRESHNESS_SOURCES, "live" if 200 <= status < 300 else "unavailable"),
        "reconciliation": _enum(data.get("reconciliation"), RECONCILIATIONS, "unknown"),
    }


def _permissions(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "role": _enum(data.get("role"), ROLES, "none"),
        "canFund": _bool(data.get("canFund", data.get("can_fund"))),
        "canRelease": _bool(data.get("canRelease", data.get("can_release"))),
        "canVerify": _bool(data.get("canVerify", data.get("can_verify"))),
        "canDispute": _bool(data.get("canDispute", data.get("can_dispute"))),
        "canApprove": _bool(data.get("canApprove", data.get("can_approve"))),
        "canPublish": _bool(data.get("canPublish", data.get("can_publish"))),
        "canInvite": _bool(data.get("canInvite", data.get("can_invite"))),
        "canExport": _bool(data.get("canExport", data.get("can_export"))),
        "canAppeal": _bool(data.get("canAppeal", data.get("can_appeal"))),
    }


def _job_summary(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    worker = data.get("worker")
    return {
        "jobId": _text(data.get("jobId", data.get("job_id", data.get("id", "")))),
        "title": _text(data.get("title"), "Untitled job"),
        "revision": _int(data.get("revision"), 1),
        "visibility": _enum(data.get("visibility"), VISIBILITIES, "private"),
        "jobState": _text(data.get("jobState", data.get("job_state")), "unknown"),
        "fundsState": _text(data.get("fundsState", data.get("funds_state")), "unknown"),
        "executionState": _text(
            data.get("executionState", data.get("execution_state")), "unknown"
        ),
        "amount": _money(data.get("amount")),
        "requester": _party(data.get("requester")),
        "worker": _party(worker) if isinstance(worker, dict) else None,
        "nextAction": _nullable_text(data.get("nextAction", data.get("next_action"))),
        "pendingOperation": _bool(
            data.get("pendingOperation", data.get("pending_operation"))
        ),
        "capabilities": [_text(item) for item in _list(data.get("capabilities")) if _text(item)],
        "region": _nullable_text(data.get("region")),
        "deadline": _nullable_text(data.get("deadline")),
        "createdAt": _text(data.get("createdAt", data.get("created_at")), _now_iso()),
        "updatedAt": _text(data.get("updatedAt", data.get("updated_at")), _now_iso()),
    }


def _milestone(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "milestoneId": _text(data.get("milestoneId", data.get("milestone_id", data.get("id", "")))),
        "title": _text(data.get("title"), "Milestone"),
        "amount": _money(data.get("amount")),
        "verificationMethod": _enum(
            data.get("verificationMethod", data.get("verification_method")),
            frozenset({"requester", "deterministic", "evidence-bundle"}),
            "requester",
        ),
        "state": _text(data.get("state"), "unknown"),
        "deadline": _nullable_text(data.get("deadline")),
        "reviewDeadline": _nullable_text(data.get("reviewDeadline", data.get("review_deadline"))),
        "deliveryDigest": _nullable_text(data.get("deliveryDigest", data.get("delivery_digest"))),
    }


def _bid(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "bidId": _text(data.get("bidId", data.get("bid_id", data.get("id", "")))),
        "worker": _party(data.get("worker")),
        "amount": _money(data.get("amount")),
        "schedule": _nullable_text(data.get("schedule")),
        "milestoneTerms": _nullable_text(data.get("milestoneTerms", data.get("milestone_terms"))),
        "credentials": [_text(item) for item in _list(data.get("credentials")) if _text(item)],
        "validityUntil": _nullable_text(data.get("validityUntil", data.get("validity_until"))),
        "status": _enum(
            data.get("status"),
            frozenset({"submitted", "accepted", "rejected", "expired"}),
            "submitted",
        ),
        "termsDigest": _text(data.get("termsDigest", data.get("terms_digest"))),
    }


def _activity(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "eventId": _text(data.get("eventId", data.get("event_id", data.get("id", "")))),
        "at": _text(data.get("at", data.get("createdAt", data.get("created_at", _now_iso())))),
        "actor": _text(data.get("actor"), "system"),
        "action": _text(data.get("action"), "event"),
        "summary": _text(data.get("summary")),
        "receiptRef": _nullable_text(data.get("receiptRef", data.get("receipt_ref"))),
    }


def _delivery(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "deliveryId": _text(data.get("deliveryId", data.get("delivery_id", data.get("id", "")))),
        "milestoneId": _text(data.get("milestoneId", data.get("milestone_id"))),
        "submittedAt": _text(data.get("submittedAt", data.get("submitted_at")), _now_iso()),
        "evidenceRefs": [_text(item) for item in _list(data.get("evidenceRefs", data.get("evidence_refs"))) if _text(item)],
        "executionReceiptRef": _nullable_text(
            data.get("executionReceiptRef", data.get("execution_receipt_ref"))
        ),
        "attestationRefs": [_text(item) for item in _list(data.get("attestationRefs", data.get("attestation_refs"))) if _text(item)],
        "digest": _nullable_text(data.get("digest")),
        "status": _text(data.get("status"), "submitted"),
    }


def _payment(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "paymentId": _text(data.get("paymentId", data.get("payment_id", data.get("id", "")))),
        "milestoneId": _nullable_text(data.get("milestoneId", data.get("milestone_id"))),
        "kind": _enum(
            data.get("kind"),
            frozenset({"reservation", "release", "refund", "partial-release"}),
            "reservation",
        ),
        "amount": _money(data.get("amount")),
        "status": _enum(
            data.get("status"),
            frozenset({"pending", "settled", "failed", "unknown"}),
            "unknown",
        ),
        "railState": _text(data.get("railState", data.get("rail_state")), "unknown"),
        "receiptRef": _nullable_text(data.get("receiptRef", data.get("receipt_ref"))),
        "at": _text(data.get("at", data.get("createdAt", data.get("created_at", _now_iso())))),
    }


def _dispute_summary(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict):
        return None
    data = raw
    return {
        "disputeId": _text(data.get("disputeId", data.get("dispute_id", data.get("id", "")))),
        "jobId": _text(data.get("jobId", data.get("job_id"))),
        "milestoneId": _text(data.get("milestoneId", data.get("milestone_id"))),
        "status": _text(data.get("status"), "open"),
        "amount": _money(data.get("amount")),
        "openedAt": _text(data.get("openedAt", data.get("opened_at")), _now_iso()),
        "deadline": _nullable_text(data.get("deadline")),
        "resolver": _nullable_text(data.get("resolver")),
    }


def _job_detail(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    job_source = data.get("job") if isinstance(data.get("job"), dict) else data
    return {
        "job": _job_summary(job_source),
        "termsDigest": _text(data.get("termsDigest", data.get("terms_digest"))),
        "terms": _dict(_camelize(data.get("terms"))),
        "milestones": [_milestone(item) for item in _list(data.get("milestones"))],
        "bids": [_bid(item) for item in _list(data.get("bids"))],
        "activity": [_activity(item) for item in _list(data.get("activity"))],
        "evidence": [_delivery(item) for item in _list(data.get("evidence", data.get("deliveries")))],
        "payments": [_payment(item) for item in _list(data.get("payments"))],
        "dispute": _dispute_summary(data.get("dispute")),
        "nextAllowedActions": [
            _text(item)
            for item in _list(data.get("nextAllowedActions", data.get("next_allowed_actions")))
            if _text(item)
        ],
        "acceptedTermsDigest": _nullable_text(
            data.get("acceptedTermsDigest", data.get("accepted_terms_digest"))
        ),
    }


def _capability(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "capabilityId": _text(data.get("capabilityId", data.get("capability_id", data.get("id", "")))),
        "label": _text(data.get("label", data.get("name"))),
        "issuer": _text(data.get("issuer")),
        "issuedAt": _text(data.get("issuedAt", data.get("issued_at")), _now_iso()),
        "expiresAt": _nullable_text(data.get("expiresAt", data.get("expires_at"))),
        "status": _enum(
            data.get("status"),
            frozenset({"signed", "self-asserted", "expired", "revoked"}),
            "self-asserted",
        ),
    }


def _worker(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    price = data.get("price")
    reputation = _dict(data.get("reputation"))
    return {
        "workerId": _text(data.get("workerId", data.get("worker_id", data.get("id", "")))),
        "principal": _party(data.get("principal", data.get("party"))),
        "displayName": _text(data.get("displayName", data.get("display_name", data.get("name")))),
        "capabilities": [_capability(item) for item in _list(data.get("capabilities"))],
        "categories": [_text(item) for item in _list(data.get("categories")) if _text(item)],
        "price": (
            {
                "amountMinor": _text(price.get("amountMinor", price.get("amount_minor", "0")), "0"),
                "currency": _text(price.get("currency"), DEFAULT_CURRENCY),
                "basis": _enum(
                    price.get("basis"),
                    frozenset({"job", "hour", "day", "item", "unit"}),
                    "job",
                ),
            }
            if isinstance(price, dict)
            else None
        ),
        "availability": _enum(
            data.get("availability"),
            frozenset({"available", "busy", "unavailable"}),
            "unavailable",
        ),
        "region": _nullable_text(data.get("region")),
        "reputation": {
            "completed": _int(reputation.get("completed"), 0),
            "cancelled": _int(reputation.get("cancelled"), 0),
            "disputed": _int(reputation.get("disputed"), 0),
            "samplePeriod": _nullable_text(reputation.get("samplePeriod", reputation.get("sample_period"))),
            "publicBadges": [
                _text(item)
                for item in _list(reputation.get("publicBadges", reputation.get("public_badges")))
                if _text(item)
            ],
        },
        "contactRoute": _nullable_text(data.get("contactRoute", data.get("contact_route"))),
        "freshness": _nullable_text(data.get("freshness")),
    }


def _open_request(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "jobId": _text(data.get("jobId", data.get("job_id", data.get("id", "")))),
        "title": _text(data.get("title"), "Untitled request"),
        "summary": _text(data.get("summary")),
        "budget": _money(data.get("budget", data.get("amount"))),
        "deadline": _nullable_text(data.get("deadline")),
        "region": _nullable_text(data.get("region")),
        "capabilities": [_text(item) for item in _list(data.get("capabilities")) if _text(item)],
        "visibility": _enum(data.get("visibility"), frozenset({"public", "invite-only"}), "public"),
        "publishedAt": _text(data.get("publishedAt", data.get("published_at")), _now_iso()),
    }


def _receipt(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    signer = data.get("signer")
    return {
        "receiptId": _text(data.get("receiptId", data.get("receipt_id", data.get("id", "")))),
        "kind": _enum(data.get("kind"), RECEIPT_KINDS, "execution"),
        "jobId": _text(data.get("jobId", data.get("job_id"))),
        "milestoneId": _nullable_text(data.get("milestoneId", data.get("milestone_id"))),
        "workerId": _nullable_text(data.get("workerId", data.get("worker_id"))),
        "issuedAt": _text(data.get("issuedAt", data.get("issued_at")), _now_iso()),
        "status": _enum(data.get("status"), RECEIPT_STATUSES, "legacy-unchecked"),
        "signer": (
            {
                "keyId": _text(signer.get("keyId", signer.get("key_id"))),
                "issuer": _text(signer.get("issuer")),
                "expiresAt": _nullable_text(signer.get("expiresAt", signer.get("expires_at"))),
            }
            if isinstance(signer, dict)
            else None
        ),
        "digest": _nullable_text(data.get("digest")),
        "externalState": _nullable_text(data.get("externalState", data.get("external_state"))),
        "summary": _text(data.get("summary")),
        "bundle": _dict(_camelize(data.get("bundle"))) if isinstance(data.get("bundle"), dict) else None,
    }


def _claim(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "claimId": _text(data.get("claimId", data.get("claim_id", data.get("id", "")))),
        "by": _text(data.get("by", data.get("principalId", data.get("principal_id")))),
        "summary": _text(data.get("summary")),
        "submittedAt": _text(data.get("submittedAt", data.get("submitted_at")), _now_iso()),
    }


def _dispute_case(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    resolver = data.get("resolver")
    operation = data.get("resolutionOperation", data.get("resolution_operation"))
    return {
        "disputeId": _text(data.get("disputeId", data.get("dispute_id", data.get("id", "")))),
        "jobId": _text(data.get("jobId", data.get("job_id"))),
        "jobTitle": _text(data.get("jobTitle", data.get("job_title")), "Untitled job"),
        "milestoneId": _text(data.get("milestoneId", data.get("milestone_id"))),
        "milestoneTitle": _text(data.get("milestoneTitle", data.get("milestone_title")), "Milestone"),
        "amount": _money(data.get("amount")),
        "status": _enum(
            data.get("status"),
            frozenset({"open", "evidence", "proposed", "resolved", "appealed", "closed"}),
            "open",
        ),
        "openedAt": _text(data.get("openedAt", data.get("opened_at")), _now_iso()),
        "responseDeadline": _nullable_text(data.get("responseDeadline", data.get("response_deadline"))),
        "resolutionDeadline": _nullable_text(
            data.get("resolutionDeadline", data.get("resolution_deadline"))
        ),
        "parties": [_party(item) for item in _list(data.get("parties"))],
        "resolver": (
            {
                "principalId": _text(resolver.get("principalId", resolver.get("principal_id"))),
                "displayName": _text(resolver.get("displayName", resolver.get("display_name"))),
                "kind": _enum(
                    resolver.get("kind"),
                    frozenset({"neutral", "arbiter", "mediator"}),
                    "neutral",
                ),
            }
            if isinstance(resolver, dict)
            else None
        ),
        "claims": [_claim(item) for item in _list(data.get("claims"))],
        "counterclaims": [_claim(item) for item in _list(data.get("counterclaims"))],
        "evidenceGrants": [
            {
                "grantId": _text(grant.get("grantId", grant.get("grant_id", grant.get("id", "")))),
                "to": _text(grant.get("to")),
                "scope": _text(grant.get("scope")),
                "grantedAt": _text(grant.get("grantedAt", grant.get("granted_at")), _now_iso()),
                "expiresAt": _nullable_text(grant.get("expiresAt", grant.get("expires_at"))),
            }
            for grant in (_dict(item) for item in _list(data.get("evidenceGrants", data.get("evidence_grants"))))
        ],
        "proposedAllocation": [
            {
                "beneficiary": _text(item.get("beneficiary")),
                "amount": _money(item.get("amount")),
            }
            for item in (_dict(entry) for entry in _list(data.get("proposedAllocation", data.get("proposed_allocation"))))
        ],
        "approvals": [
            {
                "role": _text(item.get("role")),
                "principalId": _text(item.get("principalId", item.get("principal_id"))),
                "state": _enum(
                    item.get("state"),
                    frozenset({"pending", "approved", "rejected"}),
                    "pending",
                ),
                "at": _nullable_text(item.get("at")),
            }
            for item in (_dict(entry) for entry in _list(data.get("approvals")))
        ],
        "resolutionOperation": (
            {
                "operationId": _text(operation.get("operationId", operation.get("operation_id"))),
                "status": _enum(operation.get("status"), OPERATION_STATUSES, "unknown"),
                "externalState": _nullable_text(
                    operation.get("externalState", operation.get("external_state"))
                ),
            }
            if isinstance(operation, dict)
            else None
        ),
        "activity": [_activity(item) for item in _list(data.get("activity"))],
    }


def _reputation_profile(raw: Any) -> dict[str, Any]:
    data = _dict(raw)
    return {
        "principalId": _text(data.get("principalId", data.get("principal_id", data.get("id", "")))),
        "displayName": _text(data.get("displayName", data.get("display_name", data.get("name")))),
        "partyType": _enum(data.get("partyType", data.get("party_type")), PARTY_TYPES, "agent"),
        "visibility": _enum(
            data.get("visibility"),
            frozenset({"private-aggregate", "public-badges"}),
            "private-aggregate",
        ),
        "capabilities": [
            {
                "capabilityId": _text(item.get("capabilityId", item.get("capability_id", item.get("id", "")))),
                "label": _text(item.get("label", item.get("name"))),
                "completed": _int(item.get("completed"), 0),
                "cancelled": _int(item.get("cancelled"), 0),
                "disputed": _int(item.get("disputed"), 0),
                "samplePeriodStart": _nullable_text(
                    item.get("samplePeriodStart", item.get("sample_period_start"))
                ),
                "samplePeriodEnd": _nullable_text(
                    item.get("samplePeriodEnd", item.get("sample_period_end"))
                ),
                "evidenceRefs": [
                    _text(ref)
                    for ref in _list(item.get("evidenceRefs", item.get("evidence_refs")))
                    if _text(ref)
                ],
                "issuer": _text(item.get("issuer")),
            }
            for item in (_dict(entry) for entry in _list(data.get("capabilities")))
        ],
        "publicBadges": [
            _text(item)
            for item in _list(data.get("publicBadges", data.get("public_badges")))
            if _text(item)
        ],
        "appealRoute": _nullable_text(data.get("appealRoute", data.get("appeal_route"))),
        "correctionRoute": _nullable_text(data.get("correctionRoute", data.get("correction_route"))),
        "updatedAt": _text(data.get("updatedAt", data.get("updated_at")), _now_iso()),
    }


def _wallet(raw: Any, headers: Mapping[str, str], status: int, simulation: bool) -> dict[str, Any]:
    data = _dict(raw)
    rail = _dict(data.get("railStatus", data.get("rail_status")))
    return {
        "walletId": _text(data.get("walletId", data.get("wallet_id", data.get("id", "")))),
        "owner": _party(data.get("owner")),
        "organization": _nullable_text(data.get("organization")),
        "balances": [
            {
                "currency": _text(item.get("currency"), DEFAULT_CURRENCY),
                "availableMinor": _text(item.get("availableMinor", item.get("available_minor", "0")), "0"),
                "reservedMinor": _text(item.get("reservedMinor", item.get("reserved_minor", "0")), "0"),
                "pendingMinor": _text(item.get("pendingMinor", item.get("pending_minor", "0")), "0"),
            }
            for item in (_dict(entry) for entry in _list(data.get("balances")))
        ],
        "caps": [
            {
                "capId": _text(item.get("capId", item.get("cap_id", item.get("id", "")))),
                "scope": _enum(
                    item.get("scope"),
                    frozenset({"per-transaction", "per-day", "per-job"}),
                    "per-job",
                ),
                "limitMinor": _text(item.get("limitMinor", item.get("limit_minor", "0")), "0"),
                "remainingMinor": _text(item.get("remainingMinor", item.get("remaining_minor", "0")), "0"),
                "currency": _text(item.get("currency"), DEFAULT_CURRENCY),
                "allowedWorkerCategories": [
                    _text(entry)
                    for entry in _list(item.get("allowedWorkerCategories", item.get("allowed_worker_categories")))
                    if _text(entry)
                ],
                "allowedJurisdictions": [
                    _text(entry)
                    for entry in _list(item.get("allowedJurisdictions", item.get("allowed_jurisdictions")))
                    if _text(entry)
                ],
                "validFrom": _text(item.get("validFrom", item.get("valid_from")), _now_iso()),
                "validUntil": _nullable_text(item.get("validUntil", item.get("valid_until"))),
                "minimumApprovals": _int(item.get("minimumApprovals", item.get("minimum_approvals")), 1),
                "mandateDigest": _text(item.get("mandateDigest", item.get("mandate_digest"))),
                "policyRevision": _text(item.get("policyRevision", item.get("policy_revision"))),
            }
            for item in (_dict(entry) for entry in _list(data.get("caps")))
        ],
        "approvals": [
            {
                "approvalId": _text(item.get("approvalId", item.get("approval_id", item.get("id", "")))),
                "revision": _int(item.get("revision"), 1),
                "jobId": _text(item.get("jobId", item.get("job_id"))),
                "jobTitle": _text(item.get("jobTitle", item.get("job_title")), "Untitled job"),
                "milestoneId": _nullable_text(item.get("milestoneId", item.get("milestone_id"))),
                "milestoneTitle": _nullable_text(item.get("milestoneTitle", item.get("milestone_title"))),
                "amount": _money(item.get("amount")),
                "requester": _text(item.get("requester")),
                "beneficiary": _text(item.get("beneficiary")),
                "acceptedTermsDigest": _text(
                    item.get("acceptedTermsDigest", item.get("accepted_terms_digest"))
                ),
                "remainingCapMinor": _text(
                    item.get("remainingCapMinor", item.get("remaining_cap_minor", "0")), "0"
                ),
                "requiredRole": _text(item.get("requiredRole", item.get("required_role"))),
                "signatures": [
                    {
                        "role": _text(sig.get("role")),
                        "principalId": _text(sig.get("principalId", sig.get("principal_id"))),
                        "state": _enum(
                            sig.get("state"),
                            frozenset({"pending", "signed", "rejected"}),
                            "pending",
                        ),
                        "at": _nullable_text(sig.get("at")),
                    }
                    for sig in (_dict(entry) for entry in _list(item.get("signatures")))
                ],
                "expiresAt": _text(item.get("expiresAt", item.get("expires_at")), _now_iso()),
                "state": _enum(
                    item.get("state"),
                    frozenset({"pending", "approved", "rejected", "expired"}),
                    "pending",
                ),
            }
            for item in (_dict(entry) for entry in _list(data.get("approvals")))
        ],
        "activity": [
            {
                "activityId": _text(item.get("activityId", item.get("activity_id", item.get("id", "")))),
                "at": _text(item.get("at", item.get("createdAt", item.get("created_at", _now_iso())))),
                "kind": _enum(
                    item.get("kind"),
                    frozenset({"inflow", "outflow", "reservation", "release", "refund"}),
                    "outflow",
                ),
                "amount": _money(item.get("amount")),
                "jobId": _nullable_text(item.get("jobId", item.get("job_id"))),
                "description": _text(item.get("description")),
                "status": _enum(
                    item.get("status"),
                    frozenset({"pending", "settled", "failed", "unknown"}),
                    "unknown",
                ),
            }
            for item in (_dict(entry) for entry in _list(data.get("activity")))
        ],
        "linkedJobs": [_job_summary(item) for item in _list(data.get("linkedJobs", data.get("linked_jobs")))],
        "railStatus": {
            "state": _enum(
                rail.get("state"),
                frozenset({"connected", "simulated", "unavailable", "degraded"}),
                "simulated" if simulation else "unavailable",
            ),
            "label": _text(rail.get("label"), "Simulated rail" if simulation else "Rail status unknown"),
            "checkedAt": _text(rail.get("checkedAt", rail.get("checked_at")), _now_iso()),
        },
        "simulation": _bool(data.get("simulation"), simulation),
        "freshness": _freshness(data.get("freshness"), headers, status),
        "permissions": _permissions(data.get("permissions")),
    }


def _command_result(
    raw: Any,
    params: dict[str, Any],
    headers: Mapping[str, str],
    status: int,
) -> dict[str, Any]:
    data = _dict(raw)
    operation_status = data.get("operationStatus", data.get("operation_status"))
    if status == 202:
        operation_status = "pending"
    return {
        "jobId": _text(data.get("jobId", data.get("job_id")), _text(params.get("jobId"))),
        "revision": _int(data.get("revision"), _int(params.get("expectedRevision"), 0)),
        "jobState": _text(data.get("jobState", data.get("job_state")), "unknown"),
        "fundsState": _text(data.get("fundsState", data.get("funds_state")), "unknown"),
        "executionState": _text(data.get("executionState", data.get("execution_state")), "unknown"),
        "operationId": _text(
            data.get("operationId", data.get("operation_id")),
            headers.get("X-Operation-Id") or f"op_{uuid.uuid4().hex[:12]}",
        ),
        "operationStatus": _enum(operation_status, OPERATION_STATUSES, "unknown"),
        "externalState": _nullable_text(data.get("externalState", data.get("external_state"))),
        "receiptRefs": [
            _text(item)
            for item in _list(data.get("receiptRefs", data.get("receipt_refs")))
            if _text(item)
        ],
        "nextAllowedActions": [
            _text(item)
            for item in _list(data.get("nextAllowedActions", data.get("next_allowed_actions")))
            if _text(item)
        ],
        "message": _nullable_text(data.get("message")),
    }


class MarketplaceBridge:
    """Typed HTTP bridge to the Abundance marketplace service."""

    def __init__(
        self,
        *,
        base_url: str = "",
        token: str = "",
        simulation: bool = False,
        timeout: float = DEFAULT_TIMEOUT_SECONDS,
        transport: Transport | None = None,
    ) -> None:
        self._base_url = base_url.strip().rstrip("/")
        self._token = token.strip()
        self._simulation = simulation
        self._timeout = max(1.0, min(float(timeout), MAX_TIMEOUT_SECONDS))
        self._transport: Transport = transport or _urllib_transport

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> "MarketplaceBridge":
        source = os.environ if env is None else env
        raw_timeout = (source.get("DIRGHA_MARKETPLACE_TIMEOUT_SECONDS") or "").strip()
        try:
            timeout = float(raw_timeout) if raw_timeout else DEFAULT_TIMEOUT_SECONDS
        except ValueError:
            timeout = DEFAULT_TIMEOUT_SECONDS
        simulation = (source.get("DIRGHA_MARKETPLACE_SIMULATION") or "").strip().lower() in {
            "1",
            "true",
            "yes",
            "on",
        }
        return cls(
            base_url=source.get("DIRGHA_MARKETPLACE_API_URL") or "",
            token=source.get("DIRGHA_MARKETPLACE_API_TOKEN") or "",
            simulation=simulation,
            timeout=timeout,
        )

    @property
    def configured(self) -> bool:
        return bool(self._base_url)

    def _url(self, path: str, query: dict[str, Any] | None = None) -> str:
        url = f"{self._base_url}{path}"
        if query:
            filtered = {
                key: value
                for key, value in query.items()
                if value is not None and value != ""
            }
            if filtered:
                url = f"{url}?{urllib.parse.urlencode(filtered)}"
        return url

    def _request(
        self,
        method: str,
        path: str,
        *,
        query: dict[str, Any] | None = None,
        body: dict[str, Any] | None = None,
        idempotency_key: str | None = None,
    ) -> tuple[dict[str, Any], Mapping[str, str], int]:
        if not self.configured:
            raise _error(
                "MARKETPLACE_NOT_CONFIGURED",
                "The marketplace service is not configured. Set DIRGHA_MARKETPLACE_API_URL to the Abundance service URL.",
                retryable=False,
            )
        url = self._url(path, query)
        headers: dict[str, str] = {"Accept": "application/json"}
        if self._token:
            headers["Authorization"] = f"Bearer {self._token}"
        payload: bytes | None = None
        if body is not None:
            headers["Content-Type"] = "application/json"
            payload = json.dumps(body, separators=(",", ":")).encode("utf-8")
        if idempotency_key:
            headers["Idempotency-Key"] = idempotency_key
        try:
            response = self._transport(method, url, headers, payload, self._timeout)
        except _TransportFailure as exc:
            code = "MARKETPLACE_TIMEOUT" if exc.kind == "timeout" else "MARKETPLACE_UNREACHABLE"
            raise _error(code, str(exc), retryable=True) from exc
        except (OSError, TimeoutError) as exc:
            raise _error(
                "MARKETPLACE_UNREACHABLE",
                "The marketplace service could not be reached.",
                retryable=True,
            ) from exc

        correlation_id = response.headers.get("X-Correlation-Id") or response.headers.get("x-correlation-id")
        status = response.status
        if status in (401, 403):
            raise _error(
                "MARKETPLACE_DENIED",
                "The marketplace service refused this request for the current role.",
                retryable=False,
                correlation_id=correlation_id,
            )
        if status == 404:
            raise _error(
                "MARKETPLACE_NOT_FOUND",
                "The marketplace service has no record for this request.",
                retryable=False,
                correlation_id=correlation_id,
            )
        if status == 409:
            details = self._error_details(response.body)
            raise _error(
                "MARKETPLACE_CONFLICT",
                "The record changed since it was read. Refresh and review the current revision.",
                retryable=False,
                correlation_id=correlation_id,
                details=details,
            )
        if status in (400, 422):
            details = self._error_details(response.body)
            raise _error(
                "MARKETPLACE_INVALID",
                "The marketplace service rejected the request terms or evidence.",
                retryable=False,
                correlation_id=correlation_id,
                details=details,
            )
        if status == 429 or status >= 500:
            raise _error(
                "MARKETPLACE_UNAVAILABLE",
                "The marketplace service is temporarily unavailable. Try again.",
                retryable=True,
                correlation_id=correlation_id,
            )
        if not 200 <= status < 300:
            raise _error(
                "MARKETPLACE_UNAVAILABLE",
                f"The marketplace service returned HTTP {status}.",
                retryable=True,
                correlation_id=correlation_id,
            )
        if not response.body:
            return {}, response.headers, status
        try:
            parsed = json.loads(response.body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise _error(
                "MARKETPLACE_INVALID_RESPONSE",
                "The marketplace service returned a response that is not valid JSON.",
                retryable=False,
                correlation_id=correlation_id,
            ) from exc
        if not isinstance(parsed, dict):
            raise _error(
                "MARKETPLACE_INVALID_RESPONSE",
                "The marketplace service returned an unexpected response shape.",
                retryable=False,
                correlation_id=correlation_id,
            )
        return parsed, response.headers, status

    @staticmethod
    def _error_details(body: bytes) -> dict[str, Any] | None:
        if not body:
            return None
        try:
            parsed = json.loads(body.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            return None
        if not isinstance(parsed, dict):
            return None
        error = parsed.get("error")
        if isinstance(error, dict):
            return _camelize(error)
        return _camelize(parsed)

    # -- reads -----------------------------------------------------------

    def status(self, _params: dict[str, Any] | None = None) -> dict[str, Any]:
        checked_at = _now_iso()
        if not self.configured:
            return {
                "configured": False,
                "baseUrl": None,
                "reachable": False,
                "simulation": False,
                "checkedAt": checked_at,
                "serviceVersion": None,
                "message": "The marketplace service is not configured. Set DIRGHA_MARKETPLACE_API_URL to the Abundance service URL.",
            }
        try:
            payload, headers, status = self._request("GET", "/api/v1/jobs", query={"limit": 1})
        except RpcError as exc:
            code = (exc.data or {}).get("code")
            if code == "MARKETPLACE_DENIED":
                return {
                    "configured": True,
                    "baseUrl": self._base_url,
                    "reachable": True,
                    "simulation": self._simulation,
                    "checkedAt": checked_at,
                    "serviceVersion": None,
                    "message": "The marketplace service is reachable and requires authentication.",
                }
            return {
                "configured": True,
                "baseUrl": self._base_url,
                "reachable": False,
                "simulation": self._simulation,
                "checkedAt": checked_at,
                "serviceVersion": None,
                "message": str(exc),
            }
        version = (
            headers.get("X-Service-Version")
            or headers.get("x-service-version")
            or _nullable_text(payload.get("version"))
        )
        return {
            "configured": True,
            "baseUrl": self._base_url,
            "reachable": True,
            "simulation": self._simulation,
            "checkedAt": checked_at,
            "serviceVersion": version,
            "message": None,
        }

    def wallet(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, "walletId")
        wallet_id = _string(params, "walletId", required=False)
        payload, headers, status = self._request(
            "GET", "/api/v1/wallet", query={"wallet_id": wallet_id}
        )
        return _wallet(payload, headers, status, self._simulation)

    def jobs(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, 
            "tab", "state", "partyKind", "capability", "currency", "region", "query", "limit", "cursor"
        )
        tab = _string(params, "tab", required=False)
        if tab is not None and tab not in {"buying", "selling", "public"}:
            raise InvalidParams("tab must be buying, selling or public")
        limit = _optional_integer(params, "limit", minimum=1, maximum=200) or 50
        query = {
            "tab": tab,
            "state": _string(params, "state", required=False),
            "party_kind": _string(params, "partyKind", required=False),
            "capability": _string(params, "capability", required=False),
            "currency": _string(params, "currency", required=False),
            "region": _string(params, "region", required=False),
            "query": _string(params, "query", required=False),
            "limit": limit,
            "cursor": _string(params, "cursor", required=False),
        }
        payload, headers, status = self._request("GET", "/api/v1/jobs", query=query)
        items = payload.get("items", payload.get("jobs", payload.get("orders", [])))
        return {
            "items": [_job_summary(item) for item in _list(items)],
            "nextCursor": _nullable_text(payload.get("nextCursor", payload.get("next_cursor"))),
            "total": _int(payload.get("total"), len(_list(items))),
            "freshness": _freshness(payload.get("freshness"), headers, status),
            "permissions": _permissions(payload.get("permissions")),
        }

    def job(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, "jobId")
        job_id = _string(params, "jobId")
        assert job_id is not None
        payload, headers, status = self._request(
            "GET", f"/api/v1/jobs/{urllib.parse.quote(job_id, safe='')}"
        )
        return {
            "job": _job_detail(payload),
            "freshness": _freshness(payload.get("freshness"), headers, status),
            "permissions": _permissions(payload.get("permissions")),
        }

    def workers(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, 
            "partyType", "capability", "jurisdiction", "query", "limit", "cursor"
        )
        limit = _optional_integer(params, "limit", minimum=1, maximum=200) or 50
        query = {
            "party_type": _string(params, "partyType", required=False),
            "capability": _string(params, "capability", required=False),
            "jurisdiction": _string(params, "jurisdiction", required=False),
            "query": _string(params, "query", required=False),
            "limit": limit,
            "cursor": _string(params, "cursor", required=False),
        }
        payload, headers, status = self._request("GET", "/api/v1/workers", query=query)
        workers_raw = payload.get("workers", payload.get("items", []))
        open_raw = payload.get("openRequests", payload.get("open_requests", []))
        if not open_raw:
            try:
                jobs_payload, _, _ = self._request(
                    "GET", "/api/v1/jobs", query={"tab": "public", "limit": 10}
                )
                open_raw = jobs_payload.get(
                    "items", jobs_payload.get("jobs", jobs_payload.get("orders", []))
                )
            except RpcError:
                open_raw = []
        return {
            "workers": [_worker(item) for item in _list(workers_raw)],
            "openRequests": [_open_request(item) for item in _list(open_raw)],
            "nextCursor": _nullable_text(payload.get("nextCursor", payload.get("next_cursor"))),
            "freshness": _freshness(payload.get("freshness"), headers, status),
            "permissions": _permissions(payload.get("permissions")),
        }

    def receipts(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, "jobId", "workerId", "status", "kind", "limit", "cursor")
        job_id = _string(params, "jobId", required=False)
        limit = _optional_integer(params, "limit", minimum=1, maximum=200) or 50
        query = {
            "worker_id": _string(params, "workerId", required=False),
            "status": _string(params, "status", required=False),
            "kind": _string(params, "kind", required=False),
            "limit": limit,
            "cursor": _string(params, "cursor", required=False),
        }
        if job_id:
            path = f"/api/v1/jobs/{urllib.parse.quote(job_id, safe='')}/receipts"
        else:
            path = "/api/v1/receipts"
        payload, headers, status = self._request("GET", path, query=query)
        receipts_raw = payload.get("receipts", payload.get("items", []))
        return {
            "receipts": [_receipt(item) for item in _list(receipts_raw)],
            "nextCursor": _nullable_text(payload.get("nextCursor", payload.get("next_cursor"))),
            "freshness": _freshness(payload.get("freshness"), headers, status),
            "permissions": _permissions(payload.get("permissions")),
        }

    def disputes(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, "status", "limit", "cursor")
        limit = _optional_integer(params, "limit", minimum=1, maximum=200) or 50
        query = {
            "status": _string(params, "status", required=False),
            "limit": limit,
            "cursor": _string(params, "cursor", required=False),
        }
        payload, headers, status = self._request("GET", "/api/v1/disputes", query=query)
        disputes_raw = payload.get("disputes", payload.get("items", []))
        return {
            "disputes": [_dispute_case(item) for item in _list(disputes_raw)],
            "nextCursor": _nullable_text(payload.get("nextCursor", payload.get("next_cursor"))),
            "freshness": _freshness(payload.get("freshness"), headers, status),
            "permissions": _permissions(payload.get("permissions")),
        }

    def reputation(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, "principalId")
        principal_id = _string(params, "principalId", required=False)
        payload, headers, status = self._request(
            "GET", "/api/v1/reputation", query={"principal_id": principal_id}
        )
        profiles_raw = payload.get("profiles", payload.get("items"))
        if profiles_raw is None and payload.get("principalId", payload.get("principal_id")):
            profiles_raw = [payload]
        return {
            "profiles": [_reputation_profile(item) for item in _list(profiles_raw)],
            "freshness": _freshness(payload.get("freshness"), headers, status),
            "permissions": _permissions(payload.get("permissions")),
        }

    # -- commands --------------------------------------------------------

    def command(self, params: dict[str, Any]) -> dict[str, Any]:
        _only(params, 
            "command",
            "jobId",
            "milestoneId",
            "bidId",
            "approvalId",
            "expectedRevision",
            "idempotencyKey",
            "reason",
            "decision",
            "evidenceRefs",
            "amountMinor",
            "currency",
        )
        command = _string(params, "command")
        if command not in COMMANDS:
            raise InvalidParams(f"command must be one of: {', '.join(sorted(COMMANDS))}")
        job_id = _string(params, "jobId")
        assert job_id is not None
        expected_revision = _optional_integer(params, "expectedRevision", minimum=0, maximum=10**9)
        if expected_revision is None:
            raise InvalidParams("expectedRevision is required")
        idempotency_key = _string(params, "idempotencyKey")
        assert idempotency_key is not None
        milestone_id = _string(params, "milestoneId", required=False)
        bid_id = _string(params, "bidId", required=False)
        approval_id = _string(params, "approvalId", required=False)
        reason = _string(params, "reason", required=False, allow_empty=True)
        decision = _string(params, "decision", required=False)
        evidence_refs = list(_string_array(params, "evidenceRefs", maximum=50))
        amount_minor = _string(params, "amountMinor", required=False)
        currency = _string(params, "currency", required=False)

        if command in MILESTONE_COMMANDS and not milestone_id:
            raise InvalidParams(f"{command} requires milestoneId")
        if command == "accept-bid" and not bid_id:
            raise InvalidParams("accept-bid requires bidId")
        if command in {"approve", "reject"} and not approval_id:
            raise InvalidParams(f"{command} requires approvalId")
        if command == "verify" and decision not in DECISIONS:
            raise InvalidParams("verify requires decision accepted, rejected or changes-requested")

        quoted_job = urllib.parse.quote(job_id, safe="")
        quoted_milestone = urllib.parse.quote(milestone_id or "", safe="")
        body: dict[str, Any] = {"expectedRevision": expected_revision}
        if reason:
            body["reason"] = reason
        if command == "fund":
            path = f"/api/v1/jobs/{quoted_job}/fund"
        elif command == "verify":
            path = f"/api/v1/jobs/{quoted_job}/milestones/{quoted_milestone}/verify"
            body["decision"] = decision
            if evidence_refs:
                body["evidenceRefs"] = evidence_refs
        elif command == "release":
            path = f"/api/v1/jobs/{quoted_job}/milestones/{quoted_milestone}/release"
            if amount_minor:
                body["amountMinor"] = amount_minor
            if currency:
                body["currency"] = currency
        elif command == "dispute":
            path = f"/api/v1/jobs/{quoted_job}/milestones/{quoted_milestone}/dispute"
            if evidence_refs:
                body["evidenceRefs"] = evidence_refs
        elif command == "refund":
            path = f"/api/v1/jobs/{quoted_job}/milestones/{quoted_milestone}/refund"
            if amount_minor:
                body["amountMinor"] = amount_minor
            if currency:
                body["currency"] = currency
        elif command == "deliver":
            path = f"/api/v1/jobs/{quoted_job}/deliveries"
            if milestone_id:
                body["milestoneId"] = milestone_id
            if evidence_refs:
                body["evidenceRefs"] = evidence_refs
        elif command == "accept-bid":
            path = f"/api/v1/jobs/{quoted_job}/bids/{urllib.parse.quote(bid_id or '', safe='')}/accept"
        elif command == "publish":
            path = f"/api/v1/jobs/{quoted_job}/publish"
        elif command == "cancel":
            path = f"/api/v1/jobs/{quoted_job}/cancel"
        else:
            path = f"/api/v1/approvals/{urllib.parse.quote(approval_id or '', safe='')}/decision"
            body["decision"] = "approve" if command == "approve" else "reject"

        payload, headers, status = self._request(
            "POST", path, body=body, idempotency_key=idempotency_key
        )
        return _command_result(payload, params, headers, status)
