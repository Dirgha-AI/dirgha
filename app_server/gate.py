"""Lokahi gate evaluation and canonical decision receipts for tool steps.

Every tool call made by the real app-server is proposed to the bundled
``dirgha-native-host`` kernel before the permission engine runs. The kernel
returns a verdict and appends a signed audit entry; this module normalises the
verdict, fails closed when the kernel cannot answer, and wraps the decision in
the canonical ``dirgha.decision-receipt/1`` record the desktop reads.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
from datetime import datetime, timezone
from typing import Any

from .kernel import KernelToolError, KernelUnavailable, run_gate_check

RECEIPT_SCHEMA = "dirgha.decision-receipt/1"
KERNEL_NAME = "dirgha-native-host"

_READ_TOOLS = frozenset(
    {
        "read",
        "fs_read",
        "grep",
        "glob",
        "search_grep",
        "search_glob",
        "list_dir",
        "ls",
    }
)
_WRITE_TOOLS = frozenset(
    {
        "write",
        "edit",
        "fs_write",
        "fs_edit",
        "notebook_edit",
        "transactional_write",
    }
)
_READ_ONLY_MEMORY_ACTIONS = frozenset({"list", "read", "search", "recall", "get"})
_READ_ONLY_MISC_TOOLS = frozenset(
    {
        "bash_output",
        "update_plan",
        "plan",
        "request_user_input",
        "ask_user",
        "skill",
        "load_skill",
        "skills",
        "get_goal",
    }
)
_MUTATING_MISC_TOOLS = frozenset(
    {
        "bash_kill",
        "spawn_agent",
        "wait_agent",
        "list_agents",
        "interrupt_agent",
        "send_message",
        "update_goal",
        "propose_goal_checks",
    }
)


def canonical_json(value: Any) -> str:
    """Deterministic JSON used for digests and receipt ids."""
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        default=str,
    )


def _first_string(arguments: dict[str, Any], keys: tuple[str, ...]) -> str | None:
    for key in keys:
        value = arguments.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def _patch_paths(patch: str) -> list[str]:
    paths: list[str] = []
    for line in patch.splitlines():
        stripped = line.strip()
        for prefix in (
            "*** Update File:",
            "*** Add File:",
            "*** Delete File:",
            "*** Move to:",
        ):
            if stripped.startswith(prefix):
                path = stripped[len(prefix) :].strip()
                if path:
                    paths.append(path)
        if stripped.startswith("+++ ") or stripped.startswith("--- "):
            path = stripped[4:].strip()
            if path.startswith(("a/", "b/")):
                path = path[2:]
            if path and path != "/dev/null":
                paths.append(path)
    seen: set[str] = set()
    unique: list[str] = []
    for path in paths:
        if path not in seen:
            seen.add(path)
            unique.append(path)
    return unique


def extract_gate_payload(tool_name: str, arguments: Any) -> tuple[str, str]:
    """Return the security-relevant payload and safety class for one call.

    File contents are deliberately not included: the gate evaluates the target
    path, command, URL or query, so ordinary file text cannot trip the content
    rules. Unknown and MCP tools fall back to their canonical arguments.
    """
    name = tool_name.strip().lower()
    args = arguments if isinstance(arguments, dict) else {}
    fallback = canonical_json(args) if args else name

    if name in {"bash", "shell", "exec", "execute_bash", "execute_commands"}:
        command = _first_string(args, ("command", "cmd"))
        return command or fallback, "S1Simulation"
    if name in _READ_TOOLS:
        target = _first_string(
            args,
            (
                "path",
                "file_path",
                "filePath",
                "file",
                "dir",
                "directory",
                "pattern",
                "query",
            ),
        )
        return target or fallback, "S0ReadOnly"
    if name in _WRITE_TOOLS:
        target = _first_string(
            args, ("path", "file_path", "filePath", "file", "target")
        )
        return target or fallback, "S1Simulation"
    if name == "apply_patch":
        patch = _first_string(args, ("patch", "input", "diff"))
        paths = _patch_paths(patch) if patch else []
        return ("\n".join(paths) if paths else fallback), "S1Simulation"
    if name == "web_fetch":
        target = _first_string(args, ("url", "endpoint"))
        return target or fallback, "S0ReadOnly"
    if name == "web_search":
        target = _first_string(args, ("query", "prompt", "q"))
        return target or fallback, "S0ReadOnly"
    if name == "browser":
        target = _first_string(
            args, ("url", "href", "endpoint", "selector", "action")
        )
        return target or fallback, "S1Simulation"
    if name == "memory":
        action = (_first_string(args, ("action", "op")) or "read").lower()
        note = _first_string(args, ("name", "key", "query", "id")) or ""
        payload = f"{action} {note}".strip() or fallback
        safety = (
            "S0ReadOnly"
            if action in _READ_ONLY_MEMORY_ACTIONS
            else "S1Simulation"
        )
        return payload, safety
    if name == "code":
        code = _first_string(args, ("code", "program", "script"))
        return code or fallback, "S1Simulation"
    if name in _READ_ONLY_MISC_TOOLS:
        return fallback, "S0ReadOnly"
    if name in _MUTATING_MISC_TOOLS:
        return fallback, "S1Simulation"

    target = _first_string(
        args,
        (
            "command",
            "path",
            "file_path",
            "filePath",
            "file",
            "url",
            "target",
            "query",
            "prompt",
        ),
    )
    return target or fallback, "S1Simulation"


def action_digest(tool_name: str, arguments: Any) -> str:
    """The canonical action digest recorded on the receipt."""
    material = canonical_json({"tool": tool_name, "arguments": arguments})
    return "sha256:" + hashlib.sha256(material.encode("utf-8")).hexdigest()


def _utc_now() -> str:
    return (
        datetime.now(timezone.utc)
        .isoformat(timespec="milliseconds")
        .replace("+00:00", "Z")
    )


def _normalise_verdict(
    verdict: Any, allowed: Any
) -> tuple[str, str, str, str | None] | None:
    """Return ``(decision, label, reason, rule_id)`` or None when unknown."""
    if isinstance(verdict, dict):
        if isinstance(verdict.get("Allow"), dict):
            body = verdict["Allow"]
            rule = body.get("rule_checked")
            rule_id = rule if isinstance(rule, str) and rule else None
            if allowed is not True:
                return None
            return "ALLOW", "ALLOW", rule_id or "allowed", rule_id
        if isinstance(verdict.get("Deny"), dict):
            body = verdict["Deny"]
            rule_id = body.get("rule_id")
            reason = body.get("reason") or rule_id or "denied by gate"
            return (
                "DENY",
                "FORBIDDEN",
                str(reason),
                str(rule_id) if rule_id is not None else None,
            )
        if isinstance(verdict.get("Ask"), dict):
            # `Ask` is the kernel escalating to a human: it never allows the
            # call on its own, and it is not a refusal either — the approval
            # path decides. Mapping it here is what makes a plain command
            # reach the approver instead of failing as an unknown verdict.
            body = verdict["Ask"]
            rule_id = body.get("rule_id")
            reason = body.get("reason") or rule_id or "requires human approval"
            return (
                "ESCALATE",
                "ESCALATE",
                str(reason),
                str(rule_id) if rule_id is not None else None,
            )
        if isinstance(verdict.get("DenyTimeout"), dict):
            body = verdict["DenyTimeout"]
            waited = body.get("waited_ms")
            reason = (
                f"timed out waiting for approval after {waited} ms"
                if waited is not None
                else "timed out waiting for approval"
            )
            rule_id = body.get("rule_id")
            return (
                "ESCALATE",
                "ESCALATE",
                reason,
                str(rule_id) if rule_id is not None else None,
            )
        if isinstance(verdict.get("DissentFreeze"), dict):
            body = verdict["DissentFreeze"]
            count = body.get("dissenting_verifiers")
            reason = (
                f"{count} verifier(s) dissented"
                if count is not None
                else "verifier dissent"
            )
            return "ESCALATE", "ESCALATE", reason, None
    return None


def _receipt_for(
    *,
    tool_name: str,
    call_id: str | None,
    action_digest_value: str,
    decision: str,
    reason_code: str,
    policy: dict[str, Any],
    issued_at: str,
) -> dict[str, Any]:
    action_id = f"{tool_name}:{call_id}" if call_id else f"{tool_name}:{action_digest_value}"
    unsigned: dict[str, Any] = {
        "schema": RECEIPT_SCHEMA,
        "actionId": action_id,
        "actionDigest": action_digest_value,
        "decision": decision,
        "reasonCode": reason_code,
        "policy": policy,
        "approvals": [],
        "obligations": [],
        "evidenceRefs": [],
        "outcomeRef": None,
        "issuedAt": issued_at,
        "issuer": None,
    }
    receipt_id = (
        "sha256:"
        + hashlib.sha256(canonical_json(unsigned).encode("utf-8")).hexdigest()
    )
    return {
        "schema": RECEIPT_SCHEMA,
        "receiptId": receipt_id,
        **{key: value for key, value in unsigned.items() if key != "schema"},
        "signature": None,
    }


def _failure(
    *,
    action_digest_value: str,
    decision: str,
    reason: str,
    safety_class: str,
    error_code: str,
    error_message: str,
) -> dict[str, Any]:
    return {
        "allowed": False,
        "decision": decision,
        "label": "UNMEASURABLE",
        "reason": reason,
        "ruleId": None,
        "verdict": None,
        "actionDigest": action_digest_value,
        "gateActionDigest": None,
        "receipt": None,
        "receiptHash": None,
        "auditEntry": None,
        "chainValid": False,
        "kernel": KERNEL_NAME,
        "safetyClass": safety_class,
        "error": {"code": error_code, "message": error_message},
    }


def check_tool(
    kernel: Any,
    tool_name: str,
    arguments: Any,
    *,
    call_id: str | None = None,
    safety_class: str | None = None,
) -> dict[str, Any]:
    """Evaluate one tool call through the kernel gate; never raises.

    A missing kernel, a kernel error, a malformed response, a missing audit
    entry or an invalid audit chain all fail closed with no receipt.
    """
    payload, default_safety = extract_gate_payload(tool_name, arguments)
    resolved_safety = safety_class or default_safety
    digest = action_digest(tool_name, arguments)
    proposal = {
        "tool_name": tool_name,
        "payload": payload,
        "safety_class": resolved_safety,
        "human_signature_verified": False,
        "approval_wait_ms": 0,
    }
    try:
        result = run_gate_check(kernel, proposal)
    except KernelUnavailable as error:
        return _failure(
            action_digest_value=digest,
            decision="kernel_unavailable",
            reason=f"kernel unavailable: {error}",
            safety_class=resolved_safety,
            error_code="kernel_unavailable",
            error_message=str(error),
        )
    except KernelToolError as error:
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason=f"gate check failed: {error}",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message=str(error),
        )
    except Exception as error:  # noqa: BLE001 - gate boundary fails closed
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason=f"gate check failed: {type(error).__name__}: {error}",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message=f"{type(error).__name__}: {error}",
        )

    if not isinstance(result, dict):
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason="gate returned a malformed response",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message="gate returned a malformed response",
        )

    verdict = result.get("verdict")
    normalised = _normalise_verdict(verdict, result.get("allowed"))
    if normalised is None:
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason="gate returned an unrecognised verdict",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message="gate returned an unrecognised verdict",
        )
    decision, label, reason, rule_id = normalised

    audit_entry = result.get("audit_entry")
    chain_valid = result.get("chain_valid") is True
    entry_hash = (
        audit_entry.get("entry_hash") if isinstance(audit_entry, dict) else None
    )
    if (
        not isinstance(audit_entry, dict)
        or not isinstance(entry_hash, str)
        or len(entry_hash) != 64
        or any(char not in "0123456789abcdef" for char in entry_hash.lower())
    ):
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason="gate returned no valid audit entry",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message="gate returned no valid audit entry",
        )
    if audit_entry.get("tool_name") != tool_name:
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason="gate audit entry does not match this tool call",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message="gate audit entry does not match this tool call",
        )
    if not chain_valid:
        return _failure(
            action_digest_value=digest,
            decision="gate_check_failed",
            reason="kernel audit chain is invalid",
            safety_class=resolved_safety,
            error_code="gate_check_failed",
            error_message="kernel audit chain is invalid",
        )

    allowed = decision == "ALLOW"
    gate_action_digest = audit_entry.get("action_digest")
    issued_at = _utc_now()
    policy = {
        "engine": "lokahi",
        "kernel": KERNEL_NAME,
        "tool": tool_name,
        "safetyClass": resolved_safety,
        "verdict": verdict,
        "allowed": allowed,
        "decision": decision,
        "reason": reason,
        "ruleId": rule_id,
        "actionDigest": digest,
        "kernelActionDigest": gate_action_digest,
        "auditEntryHash": audit_entry.get("entry_hash"),
        "auditSeq": audit_entry.get("seq"),
        "chainValid": chain_valid,
        "auditEntry": audit_entry,
    }
    receipt = _receipt_for(
        tool_name=tool_name,
        call_id=call_id,
        action_digest_value=digest,
        decision=decision,
        reason_code=rule_id or reason,
        policy=policy,
        issued_at=issued_at,
    )
    return {
        "allowed": allowed,
        "decision": decision.lower(),
        "label": label,
        "reason": reason,
        "ruleId": rule_id,
        "verdict": verdict,
        "actionDigest": digest,
        "gateActionDigest": gate_action_digest,
        "receipt": receipt,
        "receiptHash": receipt["receiptId"],
        "auditEntry": audit_entry,
        "chainValid": chain_valid,
        "kernel": KERNEL_NAME,
        "safetyClass": resolved_safety,
        "error": None,
    }


def make_gate_checker(kernel_provider: Any) -> Any:
    """Build the async gate checker the agent runtime calls for each tool."""

    async def gate_checker(
        tool_name: str, arguments: Any, *, call_id: str | None = None
    ) -> dict[str, Any]:
        kernel = kernel_provider()
        return await asyncio.to_thread(
            check_tool, kernel, tool_name, arguments, call_id=call_id
        )

    return gate_checker
