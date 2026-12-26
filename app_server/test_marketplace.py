"""Tests for the desktop marketplace RPC bridge (app_server/marketplace.py)."""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path
from typing import Any, Callable

from app_server import AppServer, ArtifactStore
from app_server.errors import RpcError
from app_server.marketplace import HttpResponse, MarketplaceBridge


class FakeTransport:
    """Records requests and answers from a handler."""

    def __init__(self, handler: Callable[[str, str, dict[str, str], bytes | None], HttpResponse]) -> None:
        self.handler = handler
        self.requests: list[dict[str, Any]] = []

    def __call__(
        self,
        method: str,
        url: str,
        headers: dict[str, str],
        body: bytes | None,
        timeout: float,
    ) -> HttpResponse:
        self.requests.append(
            {"method": method, "url": url, "headers": dict(headers), "body": body, "timeout": timeout}
        )
        return self.handler(method, url, headers, body)


def json_response(status: int, payload: Any, headers: dict[str, str] | None = None) -> HttpResponse:
    return HttpResponse(
        status=status,
        headers=headers or {},
        body=json.dumps(payload).encode("utf-8"),
    )


def bridge(handler: Callable[[str, str, dict[str, str], bytes | None], HttpResponse], **kwargs: Any) -> tuple[MarketplaceBridge, FakeTransport]:
    transport = FakeTransport(handler)
    return (
        MarketplaceBridge(
            base_url="https://abundance.example",
            token="secret-token",
            transport=transport,
            **kwargs,
        ),
        transport,
    )


class StatusTests(unittest.TestCase):
    def test_not_configured_reports_offline_without_a_request(self) -> None:
        transport = FakeTransport(lambda *_: json_response(200, {}))
        instance = MarketplaceBridge(transport=transport)
        result = instance.status({})
        self.assertFalse(result["configured"])
        self.assertFalse(result["reachable"])
        self.assertIsNone(result["baseUrl"])
        self.assertIn("DIRGHA_MARKETPLACE_API_URL", result["message"])
        self.assertEqual(transport.requests, [])

    def test_reachable_reports_service_version(self) -> None:
        instance, transport = bridge(
            lambda *_: json_response(200, {"items": []}, {"X-Service-Version": "1.4.0"})
        )
        result = instance.status({})
        self.assertTrue(result["configured"])
        self.assertTrue(result["reachable"])
        self.assertEqual(result["serviceVersion"], "1.4.0")
        self.assertIsNone(result["message"])
        self.assertEqual(transport.requests[0]["url"], "https://abundance.example/api/v1/jobs?limit=1")

    def test_denied_still_counts_as_reachable(self) -> None:
        instance, _ = bridge(lambda *_: json_response(401, {"error": {"code": "unauthorized"}}))
        result = instance.status({})
        self.assertTrue(result["reachable"])
        self.assertIn("authentication", result["message"])

    def test_unreachable_reports_message(self) -> None:
        def fail(*_: Any) -> HttpResponse:
            raise OSError("connection refused")

        instance, _ = bridge(fail)
        result = instance.status({})
        self.assertTrue(result["configured"])
        self.assertFalse(result["reachable"])
        self.assertIn("could not be reached", result["message"])


class ReadTests(unittest.TestCase):
    def test_jobs_normalizes_snake_case_and_sends_filters(self) -> None:
        instance, transport = bridge(
            lambda *_: json_response(
                200,
                {
                    "items": [
                        {
                            "job_id": "job_1",
                            "title": "Label 500 images",
                            "revision": 2,
                            "visibility": "public",
                            "job_state": "active",
                            "funds_state": "funded",
                            "execution_state": "in_progress",
                            "amount": {"amount_minor": "100000", "currency": "usd_cents"},
                            "requester": {"principal_id": "principal_a", "display_name": "Acme", "party_type": "organization"},
                            "worker": {"principal_id": "principal_b", "display_name": "Guild", "party_type": "guild"},
                            "next_action": "review",
                            "pending_operation": True,
                            "capabilities": ["image-labeling"],
                            "region": "NL",
                            "deadline": "2027-01-04T10:00:00Z",
                            "created_at": "2026-12-26T10:00:00Z",
                            "updated_at": "2026-12-26T10:05:00Z",
                        }
                    ],
                    "next_cursor": "cursor_2",
                    "total": 1,
                    "freshness": {"as_of": "2026-12-26T10:06:00Z", "source": "live", "reconciliation": "reconciled"},
                    "permissions": {"role": "requester", "can_fund": True, "can_release": False},
                },
            )
        )
        result = instance.jobs({"tab": "buying", "state": "active", "partyKind": "guild", "limit": 25})
        request = transport.requests[0]
        self.assertIn("tab=buying", request["url"])
        self.assertIn("party_kind=guild", request["url"])
        self.assertIn("limit=25", request["url"])
        self.assertEqual(request["headers"]["Authorization"], "Bearer secret-token")
        self.assertNotIn("secret-token", request["url"])
        self.assertEqual(result["nextCursor"], "cursor_2")
        self.assertEqual(result["total"], 1)
        job = result["items"][0]
        self.assertEqual(job["jobId"], "job_1")
        self.assertEqual(job["jobState"], "active")
        self.assertEqual(job["fundsState"], "funded")
        self.assertEqual(job["executionState"], "in_progress")
        self.assertEqual(job["amount"], {"amountMinor": "100000", "currency": "usd_cents"})
        self.assertEqual(job["requester"]["partyType"], "organization")
        self.assertEqual(job["worker"]["partyType"], "guild")
        self.assertTrue(job["pendingOperation"])
        self.assertEqual(result["freshness"]["reconciliation"], "reconciled")
        self.assertEqual(result["permissions"]["role"], "requester")
        self.assertTrue(result["permissions"]["canFund"])
        self.assertFalse(result["permissions"]["canRelease"])

    def test_jobs_rejects_unknown_parameter_and_bad_tab(self) -> None:
        instance, transport = bridge(lambda *_: json_response(200, {"items": []}))
        with self.assertRaises(RpcError) as unknown:
            instance.jobs({"bogus": "x"})
        self.assertEqual(unknown.exception.data["code"], "INVALID_REQUEST")
        with self.assertRaises(RpcError) as bad_tab:
            instance.jobs({"tab": "everything"})
        self.assertEqual(bad_tab.exception.data["code"], "INVALID_REQUEST")
        self.assertEqual(transport.requests, [])

    def test_job_detail_normalizes_sections(self) -> None:
        instance, transport = bridge(
            lambda *_: json_response(
                200,
                {
                    "job": {"job_id": "job_9", "title": "Audit", "revision": 3},
                    "terms_digest": "sha256:abc",
                    "terms": {"max_price": {"amount_minor": "5000"}},
                    "milestones": [{"milestone_id": "ms_1", "title": "Draft", "amount": {"amount_minor": "3000", "currency": "usd_cents"}, "state": "submitted"}],
                    "bids": [{"bid_id": "bid_1", "worker": {"principal_id": "p1"}, "amount": {"amount_minor": "4500", "currency": "usd_cents"}, "status": "submitted", "terms_digest": "sha256:bid"}],
                    "activity": [{"event_id": "ev_1", "at": "2026-12-26T10:00:00Z", "actor": "principal_a", "action": "job.created", "summary": "Draft created"}],
                    "evidence": [{"delivery_id": "del_1", "milestone_id": "ms_1", "submitted_at": "2026-12-26T10:10:00Z", "evidence_refs": ["sha256:file"]}],
                    "payments": [{"payment_id": "pay_1", "milestone_id": "ms_1", "kind": "reservation", "amount": {"amount_minor": "3000", "currency": "usd_cents"}, "status": "settled", "rail_state": "simulated"}],
                    "dispute": {"dispute_id": "dsp_1", "job_id": "job_9", "milestone_id": "ms_1", "status": "open", "amount": {"amount_minor": "3000", "currency": "usd_cents"}},
                    "next_allowed_actions": ["verify", "dispute"],
                    "accepted_terms_digest": "sha256:accepted",
                    "permissions": {"role": "requester", "can_verify": True},
                },
            )
        )
        result = instance.job({"jobId": "job_9"})
        self.assertEqual(transport.requests[0]["url"], "https://abundance.example/api/v1/jobs/job_9")
        detail = result["job"]
        self.assertEqual(detail["job"]["jobId"], "job_9")
        self.assertEqual(detail["termsDigest"], "sha256:abc")
        self.assertEqual(detail["terms"]["maxPrice"]["amountMinor"], "5000")
        self.assertEqual(detail["milestones"][0]["milestoneId"], "ms_1")
        self.assertEqual(detail["bids"][0]["bidId"], "bid_1")
        self.assertEqual(detail["activity"][0]["action"], "job.created")
        self.assertEqual(detail["evidence"][0]["deliveryId"], "del_1")
        self.assertEqual(detail["payments"][0]["railState"], "simulated")
        self.assertEqual(detail["dispute"]["disputeId"], "dsp_1")
        self.assertEqual(detail["nextAllowedActions"], ["verify", "dispute"])
        self.assertEqual(detail["acceptedTermsDigest"], "sha256:accepted")
        self.assertTrue(result["permissions"]["canVerify"])

    def test_workers_merges_public_open_requests(self) -> None:
        def handler(method: str, url: str, headers: dict[str, str], body: bytes | None) -> HttpResponse:
            if "/api/v1/workers" in url:
                return json_response(
                    200,
                    {
                        "workers": [
                            {
                                "worker_id": "w_1",
                                "principal": {"principal_id": "p_1", "display_name": "Bot", "party_type": "agent"},
                                "display_name": "Bot",
                                "capabilities": [{"capability_id": "cap_1", "label": "OCR", "issuer": "Dirgha", "status": "signed"}],
                                "categories": ["annotation"],
                                "price": {"amount_minor": "2500", "currency": "usd_cents", "basis": "hour"},
                                "availability": "available",
                                "region": "NL",
                                "reputation": {"completed": 4, "cancelled": 1, "disputed": 0, "public_badges": ["verified-issuer"]},
                            }
                        ],
                        "permissions": {"role": "requester", "can_invite": True},
                    },
                )
            return json_response(
                200,
                {"items": [{"job_id": "job_pub", "title": "Open task", "summary": "Do work", "budget": {"amount_minor": "9000", "currency": "usd_cents"}}]},
            )

        instance, transport = bridge(handler)
        result = instance.workers({"partyType": "agent", "capability": "ocr", "jurisdiction": "NL"})
        self.assertEqual(len(transport.requests), 2)
        self.assertIn("party_type=agent", transport.requests[0]["url"])
        self.assertIn("jurisdiction=NL", transport.requests[0]["url"])
        worker = result["workers"][0]
        self.assertEqual(worker["workerId"], "w_1")
        self.assertEqual(worker["capabilities"][0]["status"], "signed")
        self.assertEqual(worker["price"]["basis"], "hour")
        self.assertEqual(worker["reputation"]["completed"], 4)
        self.assertEqual(result["openRequests"][0]["jobId"], "job_pub")
        self.assertEqual(result["openRequests"][0]["visibility"], "public")
        self.assertTrue(result["permissions"]["canInvite"])

    def test_receipts_by_job_uses_job_route(self) -> None:
        instance, transport = bridge(
            lambda *_: json_response(
                200,
                {
                    "receipts": [
                        {
                            "receipt_id": "rcpt_1",
                            "kind": "rail-settlement",
                            "job_id": "job_1",
                            "issued_at": "2026-12-26T10:00:00Z",
                            "status": "verified",
                            "signer": {"key_id": "key_1", "issuer": "Dirgha", "expires_at": "2027-01-01T00:00:00Z"},
                            "digest": "sha256:r",
                            "external_state": "settled",
                            "summary": "Released milestone 1",
                        }
                    ]
                },
            )
        )
        result = instance.receipts({"jobId": "job_1", "kind": "rail-settlement"})
        self.assertEqual(transport.requests[0]["url"].split("?")[0], "https://abundance.example/api/v1/jobs/job_1/receipts")
        receipt = result["receipts"][0]
        self.assertEqual(receipt["receiptId"], "rcpt_1")
        self.assertEqual(receipt["status"], "verified")
        self.assertEqual(receipt["signer"]["keyId"], "key_1")
        self.assertEqual(receipt["externalState"], "settled")

    def test_disputes_normalizes_case(self) -> None:
        instance, _ = bridge(
            lambda *_: json_response(
                200,
                {
                    "disputes": [
                        {
                            "dispute_id": "dsp_1",
                            "job_id": "job_1",
                            "job_title": "Audit",
                            "milestone_id": "ms_1",
                            "milestone_title": "Draft",
                            "amount": {"amount_minor": "3000", "currency": "usd_cents"},
                            "status": "evidence",
                            "parties": [{"principal_id": "p1", "display_name": "Acme"}],
                            "resolver": {"principal_id": "p9", "display_name": "Neutral", "kind": "arbiter"},
                            "claims": [{"claim_id": "c1", "by": "p1", "summary": "Incomplete"}],
                            "counterclaims": [{"claim_id": "c2", "by": "p2", "summary": "Delivered"}],
                            "evidence_grants": [{"grant_id": "g1", "to": "p9", "scope": "milestone:ms_1"}],
                            "proposed_allocation": [{"beneficiary": "p2", "amount": {"amount_minor": "2000", "currency": "usd_cents"}}],
                            "approvals": [{"role": "requester", "principal_id": "p1", "state": "pending"}],
                            "resolution_operation": {"operation_id": "op_1", "status": "pending"},
                        }
                    ]
                },
            )
        )
        result = instance.disputes({})
        case = result["disputes"][0]
        self.assertEqual(case["disputeId"], "dsp_1")
        self.assertEqual(case["resolver"]["kind"], "arbiter")
        self.assertEqual(case["claims"][0]["claimId"], "c1")
        self.assertEqual(case["evidenceGrants"][0]["grantId"], "g1")
        self.assertEqual(case["proposedAllocation"][0]["amount"]["amountMinor"], "2000")
        self.assertEqual(case["resolutionOperation"]["status"], "pending")

    def test_reputation_accepts_single_profile_payload(self) -> None:
        instance, _ = bridge(
            lambda *_: json_response(
                200,
                {
                    "principal_id": "p1",
                    "display_name": "Guild",
                    "party_type": "guild",
                    "visibility": "public-badges",
                    "capabilities": [
                        {
                            "capability_id": "cap_1",
                            "label": "Annotation",
                            "completed": 12,
                            "cancelled": 1,
                            "disputed": 1,
                            "evidence_refs": ["rcpt_1"],
                            "issuer": "Dirgha",
                        }
                    ],
                    "public_badges": ["12-completed"],
                    "appeal_route": "mailto:appeals@example.invalid",
                },
            )
        )
        result = instance.reputation({"principalId": "p1"})
        profile = result["profiles"][0]
        self.assertEqual(profile["principalId"], "p1")
        self.assertEqual(profile["visibility"], "public-badges")
        self.assertEqual(profile["capabilities"][0]["completed"], 12)
        self.assertEqual(profile["appealRoute"], "mailto:appeals@example.invalid")

    def test_wallet_normalizes_balances_caps_approvals_and_activity(self) -> None:
        instance, _ = bridge(
            lambda *_: json_response(
                200,
                {
                    "wallet_id": "wal_1",
                    "owner": {"principal_id": "p1", "display_name": "Workshop", "party_type": "guild"},
                    "organization": "Workshop cooperative",
                    "balances": [{"currency": "usd_cents", "available_minor": "175000", "reserved_minor": "35000", "pending_minor": "0"}],
                    "caps": [{"cap_id": "cap_1", "scope": "per-job", "limit_minor": "50000", "remaining_minor": "15000", "currency": "usd_cents", "minimum_approvals": 2, "mandate_digest": "sha256:m", "policy_revision": "rev_3"}],
                    "approvals": [{"approval_id": "ap_1", "job_id": "job_1", "job_title": "Production order", "amount": {"amount_minor": "25000", "currency": "usd_cents"}, "requester": "p1", "beneficiary": "p2", "accepted_terms_digest": "sha256:t", "remaining_cap_minor": "15000", "required_role": "treasurer", "signatures": [{"role": "treasurer", "principal_id": "p3", "state": "pending"}], "expires_at": "2027-01-01T00:00:00Z", "state": "pending"}],
                    "activity": [{"activity_id": "act_1", "at": "2026-12-26T10:00:00Z", "kind": "reservation", "amount": {"amount_minor": "35000", "currency": "usd_cents"}, "job_id": "job_1", "description": "Reserved for job_1", "status": "settled"}],
                    "linked_jobs": [{"job_id": "job_1", "title": "Production order"}],
                    "rail_status": {"state": "simulated", "label": "Simulated rail"},
                    "simulation": True,
                    "permissions": {"role": "requester", "can_fund": True, "can_approve": True},
                },
            )
        )
        result = instance.wallet({})
        self.assertEqual(result["walletId"], "wal_1")
        self.assertEqual(result["balances"][0]["availableMinor"], "175000")
        self.assertEqual(result["balances"][0]["reservedMinor"], "35000")
        self.assertEqual(result["caps"][0]["minimumApprovals"], 2)
        self.assertEqual(result["approvals"][0]["signatures"][0]["state"], "pending")
        self.assertEqual(result["activity"][0]["kind"], "reservation")
        self.assertEqual(result["linkedJobs"][0]["jobId"], "job_1")
        self.assertEqual(result["railStatus"]["state"], "simulated")
        self.assertTrue(result["simulation"])
        self.assertTrue(result["permissions"]["canApprove"])


class CommandTests(unittest.TestCase):
    def test_fund_posts_revision_and_idempotency_key(self) -> None:
        instance, transport = bridge(
            lambda *_: json_response(
                202,
                {
                    "job_id": "job_1",
                    "revision": 4,
                    "job_state": "funding-pending",
                    "funds_state": "pending",
                    "execution_state": "not_started",
                    "operation_id": "op_42",
                    "external_state": "pending",
                    "receipt_refs": ["rcpt_1"],
                    "next_allowed_actions": ["cancel"],
                },
            )
        )
        result = instance.command(
            {
                "command": "fund",
                "jobId": "job_1",
                "expectedRevision": 3,
                "idempotencyKey": "idem-1",
            }
        )
        request = transport.requests[0]
        self.assertEqual(request["method"], "POST")
        self.assertEqual(request["url"], "https://abundance.example/api/v1/jobs/job_1/fund")
        self.assertEqual(request["headers"]["Idempotency-Key"], "idem-1")
        self.assertEqual(json.loads(request["body"]), {"expectedRevision": 3})
        self.assertEqual(result["operationStatus"], "pending")
        self.assertEqual(result["operationId"], "op_42")
        self.assertEqual(result["revision"], 4)
        self.assertEqual(result["jobState"], "funding-pending")
        self.assertEqual(result["fundsState"], "pending")
        self.assertEqual(result["receiptRefs"], ["rcpt_1"])

    def test_verify_requires_milestone_and_decision(self) -> None:
        instance, transport = bridge(lambda *_: json_response(200, {}))
        with self.assertRaises(RpcError) as missing_milestone:
            instance.command(
                {"command": "verify", "jobId": "job_1", "expectedRevision": 1, "idempotencyKey": "k", "decision": "accepted"}
            )
        self.assertEqual(missing_milestone.exception.data["code"], "INVALID_REQUEST")
        with self.assertRaises(RpcError) as missing_decision:
            instance.command(
                {"command": "verify", "jobId": "job_1", "milestoneId": "ms_1", "expectedRevision": 1, "idempotencyKey": "k"}
            )
        self.assertEqual(missing_decision.exception.data["code"], "INVALID_REQUEST")
        self.assertEqual(transport.requests, [])

    def test_verify_posts_decision_and_evidence(self) -> None:
        instance, transport = bridge(
            lambda *_: json_response(200, {"job_id": "job_1", "revision": 5, "job_state": "review", "funds_state": "funded", "execution_state": "verified", "operation_status": "succeeded"})
        )
        result = instance.command(
            {
                "command": "verify",
                "jobId": "job_1",
                "milestoneId": "ms_1",
                "expectedRevision": 4,
                "idempotencyKey": "idem-2",
                "decision": "accepted",
                "evidenceRefs": ["sha256:report"],
            }
        )
        request = transport.requests[0]
        self.assertEqual(request["url"], "https://abundance.example/api/v1/jobs/job_1/milestones/ms_1/verify")
        self.assertEqual(
            json.loads(request["body"]),
            {"expectedRevision": 4, "decision": "accepted", "evidenceRefs": ["sha256:report"]},
        )
        self.assertEqual(result["operationStatus"], "succeeded")
        self.assertEqual(result["executionState"], "verified")

    def test_release_and_approve_routes(self) -> None:
        instance, transport = bridge(lambda *_: json_response(200, {"job_id": "job_1", "revision": 6}))
        instance.command(
            {
                "command": "release",
                "jobId": "job_1",
                "milestoneId": "ms_1",
                "expectedRevision": 5,
                "idempotencyKey": "idem-3",
                "amountMinor": "70000",
                "currency": "usd_cents",
            }
        )
        self.assertEqual(transport.requests[0]["url"], "https://abundance.example/api/v1/jobs/job_1/milestones/ms_1/release")
        self.assertEqual(
            json.loads(transport.requests[0]["body"]),
            {"expectedRevision": 5, "amountMinor": "70000", "currency": "usd_cents"},
        )
        instance.command(
            {
                "command": "approve",
                "jobId": "job_1",
                "approvalId": "ap_1",
                "expectedRevision": 6,
                "idempotencyKey": "idem-4",
            }
        )
        self.assertEqual(transport.requests[1]["url"], "https://abundance.example/api/v1/approvals/ap_1/decision")
        self.assertEqual(json.loads(transport.requests[1]["body"]), {"expectedRevision": 6, "decision": "approve"})

    def test_accept_bid_and_dispute_routes(self) -> None:
        instance, transport = bridge(lambda *_: json_response(200, {"job_id": "job_1", "revision": 2}))
        instance.command(
            {"command": "accept-bid", "jobId": "job_1", "bidId": "bid_9", "expectedRevision": 1, "idempotencyKey": "k1"}
        )
        self.assertEqual(transport.requests[0]["url"], "https://abundance.example/api/v1/jobs/job_1/bids/bid_9/accept")
        instance.command(
            {
                "command": "dispute",
                "jobId": "job_1",
                "milestoneId": "ms_1",
                "expectedRevision": 2,
                "idempotencyKey": "k2",
                "reason": "Deliverable incomplete",
            }
        )
        self.assertEqual(transport.requests[1]["url"], "https://abundance.example/api/v1/jobs/job_1/milestones/ms_1/dispute")
        self.assertEqual(
            json.loads(transport.requests[1]["body"]),
            {"expectedRevision": 2, "reason": "Deliverable incomplete"},
        )

    def test_command_requires_idempotency_key_and_revision(self) -> None:
        instance, transport = bridge(lambda *_: json_response(200, {}))
        with self.assertRaises(RpcError):
            instance.command({"command": "fund", "jobId": "job_1", "expectedRevision": 1})
        with self.assertRaises(RpcError):
            instance.command({"command": "fund", "jobId": "job_1", "idempotencyKey": "k"})
        self.assertEqual(transport.requests, [])


class ErrorMappingTests(unittest.TestCase):
    def assert_error(self, response: HttpResponse, code: str, retryable: bool) -> RpcError:
        instance, _ = bridge(lambda *_: response)
        with self.assertRaises(RpcError) as caught:
            instance.jobs({})
        self.assertEqual(caught.exception.data["code"], code)
        self.assertEqual(caught.exception.data["retryable"], retryable)
        self.assertTrue(caught.exception.data["correlationId"])
        self.assertNotIn("secret-token", str(caught.exception))
        return caught.exception

    def test_denied(self) -> None:
        self.assert_error(json_response(403, {"error": {"code": "forbidden"}}), "MARKETPLACE_DENIED", False)

    def test_conflict_carries_details(self) -> None:
        error = self.assert_error(
            json_response(409, {"error": {"code": "stale_revision", "current_revision": 7}}),
            "MARKETPLACE_CONFLICT",
            False,
        )
        self.assertEqual(error.data["details"]["currentRevision"], 7)

    def test_invalid(self) -> None:
        self.assert_error(json_response(422, {"error": {"code": "invalid_terms"}}), "MARKETPLACE_INVALID", False)

    def test_unavailable_is_retryable(self) -> None:
        self.assert_error(json_response(503, {}), "MARKETPLACE_UNAVAILABLE", True)
        self.assert_error(json_response(429, {}), "MARKETPLACE_UNAVAILABLE", True)

    def test_not_found(self) -> None:
        self.assert_error(json_response(404, {}), "MARKETPLACE_NOT_FOUND", False)

    def test_invalid_json(self) -> None:
        instance, _ = bridge(lambda *_: HttpResponse(200, {}, b"not json"))
        with self.assertRaises(RpcError) as caught:
            instance.jobs({})
        self.assertEqual(caught.exception.data["code"], "MARKETPLACE_INVALID_RESPONSE")

    def test_timeout_is_retryable(self) -> None:
        def fail(*_: Any) -> HttpResponse:
            raise TimeoutError("timed out")

        instance, _ = bridge(fail)
        with self.assertRaises(RpcError) as caught:
            instance.jobs({})
        self.assertEqual(caught.exception.data["code"], "MARKETPLACE_UNREACHABLE")
        self.assertTrue(caught.exception.data["retryable"])

    def test_not_configured_never_sends(self) -> None:
        transport = FakeTransport(lambda *_: json_response(200, {}))
        instance = MarketplaceBridge(transport=transport)
        with self.assertRaises(RpcError) as caught:
            instance.jobs({})
        self.assertEqual(caught.exception.data["code"], "MARKETPLACE_NOT_CONFIGURED")
        self.assertEqual(transport.requests, [])


class ServerDispatchTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp())
        self.bridge = MarketplaceBridge(
            base_url="https://abundance.example",
            transport=FakeTransport(
                lambda method, url, headers, body: json_response(
                    200,
                    {
                        "items": [],
                        "workers": [],
                        "receipts": [],
                        "disputes": [],
                        "profiles": [],
                        "job": {"job_id": "job_1"},
                        "wallet_id": "wal_1",
                    },
                )
            ),
        )
        self.app = AppServer(
            ArtifactStore(self.root / "artifacts"),
            enable_upstream=False,
            state_dir=self.root / "state",
            marketplace_bridge=self.bridge,
        )

    def request(self, method: str, params: dict[str, Any]) -> dict[str, Any]:
        response = self.app.handle_request({"jsonrpc": "2.0", "id": 1, "method": method, "params": params})
        assert response is not None
        return response

    def test_all_marketplace_methods_dispatch(self) -> None:
        calls = [
            ("marketplace/status", {}),
            ("marketplace/wallet", {}),
            ("marketplace/jobs", {}),
            ("marketplace/job", {"jobId": "job_1"}),
            ("marketplace/workers", {}),
            ("marketplace/receipts", {}),
            ("marketplace/disputes", {}),
            ("marketplace/reputation", {}),
            ("marketplace/command", {"command": "fund", "jobId": "job_1", "expectedRevision": 1, "idempotencyKey": "k"}),
        ]
        for method, params in calls:
            with self.subTest(method=method):
                response = self.request(method, params)
                self.assertIn("result", response, response)
                self.assertNotIn("error", response)

    def test_invalid_params_return_typed_error(self) -> None:
        response = self.request("marketplace/jobs", {"limit": 0})
        self.assertEqual(response["error"]["data"]["code"], "INVALID_REQUEST")
        self.assertEqual(response["error"]["code"], -32602)

    def test_unconfigured_bridge_returns_not_configured(self) -> None:
        app = AppServer(
            ArtifactStore(self.root / "artifacts-2"),
            enable_upstream=False,
            state_dir=self.root / "state-2",
            marketplace_bridge=MarketplaceBridge(),
        )
        response = app.handle_request(
            {"jsonrpc": "2.0", "id": 1, "method": "marketplace/jobs", "params": {}}
        )
        assert response is not None
        self.assertEqual(response["error"]["data"]["code"], "MARKETPLACE_NOT_CONFIGURED")


class EnvironmentTests(unittest.TestCase):
    def test_from_env_reads_configuration_and_clamps_timeout(self) -> None:
        instance = MarketplaceBridge.from_env(
            {
                "DIRGHA_MARKETPLACE_API_URL": "https://abundance.example/",
                "DIRGHA_MARKETPLACE_API_TOKEN": "tok",
                "DIRGHA_MARKETPLACE_SIMULATION": "true",
                "DIRGHA_MARKETPLACE_TIMEOUT_SECONDS": "999",
            }
        )
        self.assertTrue(instance.configured)
        self.assertEqual(instance._base_url, "https://abundance.example")
        self.assertEqual(instance._token, "tok")
        self.assertTrue(instance._simulation)
        self.assertEqual(instance._timeout, 30.0)

    def test_from_env_defaults_to_unconfigured(self) -> None:
        instance = MarketplaceBridge.from_env({})
        self.assertFalse(instance.configured)
        self.assertFalse(instance._simulation)
        self.assertEqual(instance._timeout, 8.0)


if __name__ == "__main__":
    unittest.main()
