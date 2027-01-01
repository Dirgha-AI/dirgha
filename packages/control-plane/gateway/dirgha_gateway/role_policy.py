"""Explicit authorization schema. A role is never accepted from token claims."""
from collections.abc import Mapping

from .errors import forbidden
from .tenant import RoleBinding


DEFAULT_ROLE_PERMISSIONS: Mapping[str, frozenset[str]] = {
    "read": frozenset({"viewer", "operator", "maintainer", "admin"}),
    "write": frozenset({"operator", "maintainer", "admin"}),
    "claim": frozenset({"operator", "maintainer", "admin"}),
    "approve": frozenset({"maintainer", "admin"}),
    "merge": frozenset({"maintainer", "admin"}),
    "admin": frozenset({"admin"}),
}


def _name(value: str, label: str) -> str:
    if not isinstance(value, str) or not value or len(value) > 128:
        raise ValueError(f"{label} must be a nonempty bounded identifier")
    if value == "*" or any(c not in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._:-" for c in value):
        raise ValueError(f"{label} must be a bounded identifier, not a wildcard")
    return value


class RolePolicy:
    """Deny-all policy for operations without an explicit role allowlist.

    This is the G2.1 identity-to-role bridge, not a full Lokahi decision engine.
    Roster maps, quorum and fused commit checks remain their own DAG domains;
    later roadmap adapters must compose them before protected operations.
    """

    def __init__(self, permissions: Mapping[str, frozenset[str]] | None = None) -> None:
        source = DEFAULT_ROLE_PERMISSIONS if permissions is None else permissions
        if not source:
            raise ValueError("The role policy must name at least one explicit action")
        self._roles = {_name(action, "action"): self._role_set(roles)
                       for action, roles in source.items()}

    @staticmethod
    def _role_set(roles: frozenset[str]) -> frozenset[str]:
        if not isinstance(roles, frozenset) or not roles:
            raise ValueError("Every action requires a nonempty frozenset of roles")
        return frozenset(_name(role, "role") for role in roles)

    def role_schema(self, action: str) -> tuple[str, ...]:
        return tuple(sorted(self._roles.get(action, frozenset())))

    def is_authorized(self, action: str, binding: RoleBinding) -> bool:
        return binding.role in self._roles.get(action, frozenset())

    def require(self, action: str, binding: RoleBinding) -> None:
        if not self.is_authorized(action, binding):
            raise forbidden("insufficient_role", "The resolved role cannot perform this action")
