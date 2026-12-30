"""Exact, request-time organization / tenant / root / repository bindings.

Role claims are intentionally not read. The directory is a separate authority,
looked up only after token verification. The bundled SQLite directory gives a
small deployment a durable host-integrated value; ``BindingDirectory`` is the
boundary for an organization's existing authoritative identity directory.
"""
from __future__ import annotations

import re
import sqlite3
from abc import ABC, abstractmethod
from collections.abc import Iterator, Mapping
from contextlib import contextmanager
from dataclasses import dataclass, replace
from pathlib import Path

from .errors import forbidden
from .model import Principal

MAX_BINDINGS = 1000
ENTITY = re.compile(r"^[a-z0-9][a-z0-9._:-]{0,127}$")
REPOSITORY = re.compile(r"^[a-z0-9][a-z0-9._-]{0,127}/[a-z0-9][a-z0-9._-]{0,127}$", re.IGNORECASE)


def _identifier(value: str, label: str) -> str:
    if not isinstance(value, str) or not ENTITY.fullmatch(value):
        raise ValueError(f"{label} is not a bounded canonical identifier")
    return value


@dataclass(frozen=True)
class RoleBinding:
    organization_id: str
    tenant_id: str
    root_dag_id: str
    repository_id: str
    role: str

    def __post_init__(self) -> None:
        _identifier(self.organization_id, "organization_id")
        _identifier(self.tenant_id, "tenant_id")
        _identifier(self.root_dag_id, "root_dag_id")
        if not isinstance(self.repository_id, str) or not REPOSITORY.fullmatch(self.repository_id):
            raise ValueError("repository_id must be a canonical owner/repository identifier")
        _identifier(self.role, "role")
        if self.role == "*":
            raise ValueError("Wildcard role bindings are forbidden")


@dataclass(frozen=True)
class RequestContext:
    organization_id: str
    tenant_id: str
    root_dag_id: str
    repository_id: str

    def __post_init__(self) -> None:
        # Same validation as the authoritative binding, constructing a typed
        # selector rather than forwarding any raw header to an authorization DB.
        RoleBinding(self.organization_id, self.tenant_id, self.root_dag_id,
                    self.repository_id, "untrusted-role")


class BindingDirectory(ABC):
    """Host-owned identity directory, queried for every operation."""

    @abstractmethod
    def resolve(self, principal: Principal, request: RequestContext, now: int) -> RoleBinding:
        """Return the one exact active grant, or throw a non-forwardable 403."""


class InMemoryBindingDirectory(BindingDirectory):
    """Explicit test/dev directory with tuple-valued principal keys.

    Keys are ``(issuer, kind, subject)`` or ``(issuer, kind, subject, tenant)``.
    There is deliberately no delimiter parser: valid identifier characters may
    not be used to confuse one principal, subject, or tenant with another.
    Production deployments should use SQLite or implement ``BindingDirectory``
    against the shared organization directory. No claim-derived key is accepted.
    """

    def __init__(self, values: Mapping[
        tuple[str, str, str] | tuple[str, str, str, str], RoleBinding,
    ]) -> None:
        seen: set[tuple[str, str, str, str]] = set()
        self._bindings: dict[tuple[str, str, str, str | None], RoleBinding] = {}
        for key, value in values.items():
            if len(key) not in (3, 4) or key[1] not in ("user", "service") or any(not part for part in key):
                raise ValueError("Binding key must be (issuer, kind, subject[, tenant]) tuples")
            tenant = key[3] if len(key) == 4 else value.tenant_id
            selector = (key[0], key[1], key[2], tenant)
            if tenant != value.tenant_id or selector in seen:
                raise ValueError("A principal has conflicting in-memory bindings for this tenant")
            seen.add(selector)
            self._bindings[(key[0], key[1], key[2], key[3] if len(key) == 4 else None)] = value
        self.revocations: set[tuple[str, str, str]] = set()

    def resolve(self, principal: Principal, request: RequestContext, now: int) -> RoleBinding:
        identity = (principal.issuer, principal.kind, principal.subject)
        if identity in self.revocations:
            raise forbidden("binding_revoked", "The identity binding has been revoked")
        # A tenant-scoped fallback is only the configured grant for the same
        # principal in the same tenant; never a name/claim/organization fallback.
        binding = self._bindings.get((*identity, request.tenant_id), self._bindings.get((*identity, None)))
        if binding is None:
            raise forbidden("no_binding", "The verified identity has no binding for this tenant")
        if binding != RoleBinding(request.organization_id, request.tenant_id,
                                  request.root_dag_id, request.repository_id, binding.role):
            raise forbidden("cross_tenant_access", "The request is outside the exact tenant/root/repository binding")
        return binding


class SqliteBindingDirectory(BindingDirectory):
    """Durable grants with one active grant per principal / tenant / root.

    Each row includes repository and organization, preventing accidental
    tenant-only widening. Grant replacement and revocation write the same
    database that the gateway reads; no startup-only grant snapshot is trusted.
    """

    def __init__(self, path: str) -> None:
        if not isinstance(path, str) or path == ":memory:":
            raise ValueError("A durable SQLite file path is required; use InMemoryBindingDirectory for tests")
        self.path = str(Path(path))
        Path(self.path).parent.mkdir(parents=True, exist_ok=True)
        self._initialize()

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        # sqlite3.Connection's context manager handles transactions, not close.
        # Always close each connection, including revoked and read-only lookups.
        conn = sqlite3.connect(self.path, timeout=5.0)
        try:
            conn.row_factory = sqlite3.Row
            conn.execute("PRAGMA foreign_keys=ON")
            conn.execute("PRAGMA busy_timeout=5000")
            conn.execute("PRAGMA journal_mode=WAL")
            with conn:
                yield conn
        finally:
            conn.close()

    def _initialize(self) -> None:
        with self._connect() as conn:
            conn.executescript("""
                CREATE TABLE IF NOT EXISTS identity_bindings (
                    issuer TEXT NOT NULL,
                    kind TEXT NOT NULL CHECK(kind IN ('user','service')),
                    subject TEXT NOT NULL,
                    organization_id TEXT NOT NULL,
                    tenant_id TEXT NOT NULL,
                    root_dag_id TEXT NOT NULL,
                    repository_id TEXT NOT NULL,
                    role TEXT NOT NULL,
                    revoked_at INTEGER,
                    PRIMARY KEY (issuer, kind, subject, tenant_id, root_dag_id)
                );
                CREATE INDEX IF NOT EXISTS identity_binding_lookup
                    ON identity_bindings(issuer, kind, subject, tenant_id);
            """)

    def put(self, issuer: str, kind: str, subject: str, value: RoleBinding) -> None:
        if kind not in ("user", "service") or not issuer or not subject or len(issuer) > 4096 or len(subject) > 512:
            raise ValueError("Invalid verified principal")
        RoleBinding(value.organization_id, value.tenant_id, value.root_dag_id,
                    value.repository_id, value.role)
        with self._connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            existing = conn.execute("""
                SELECT 1 FROM identity_bindings
                WHERE issuer=? AND kind=? AND subject=? AND tenant_id=? AND root_dag_id=?
            """, (issuer, kind, subject, value.tenant_id, value.root_dag_id)).fetchone()
            if existing is None:
                count = conn.execute("SELECT COUNT(*) FROM identity_bindings WHERE issuer=? AND kind=? AND subject=?",
                                     (issuer, kind, subject)).fetchone()[0]
                if count >= MAX_BINDINGS:
                    raise ValueError("Per-principal binding limit reached")
            conn.execute("""
                INSERT INTO identity_bindings
                    (issuer,kind,subject,organization_id,tenant_id,root_dag_id,repository_id,role,revoked_at)
                VALUES (?,?,?,?,?,?,?,?,NULL)
                ON CONFLICT(issuer,kind,subject,tenant_id,root_dag_id) DO UPDATE SET
                    organization_id=excluded.organization_id,
                    repository_id=excluded.repository_id,
                    role=excluded.role,
                    revoked_at=NULL
            """, (issuer, kind, subject, value.organization_id, value.tenant_id,
                  value.root_dag_id, value.repository_id, value.role))

    def revoke(self, issuer: str, kind: str, subject: str, *, revoked_at: int) -> None:
        if isinstance(revoked_at, bool) or not isinstance(revoked_at, int) or revoked_at < 0:
            raise ValueError("Revocation time must be epoch seconds")
        with self._connect() as conn:
            conn.execute("UPDATE identity_bindings SET revoked_at=? WHERE issuer=? AND kind=? AND subject=?",
                         (revoked_at, issuer, kind, subject))

    def resolve(self, principal: Principal, request: RequestContext, now: int) -> RoleBinding:
        with self._connect() as conn:
            row = conn.execute("""
                SELECT organization_id, tenant_id, root_dag_id, repository_id, role, revoked_at
                FROM identity_bindings
                WHERE issuer=? AND kind=? AND subject=? AND tenant_id=?
                ORDER BY CASE WHEN root_dag_id=? THEN 0 ELSE 1 END
            """, (principal.issuer, principal.kind, principal.subject,
                  request.tenant_id, request.root_dag_id)).fetchone()
        if row is None:
            raise forbidden("no_binding", "The verified identity has no binding for this tenant")
        if row["revoked_at"] is not None:
            raise forbidden("binding_revoked", "The identity binding has been revoked")
        actual = RoleBinding(str(row["organization_id"]), str(row["tenant_id"]),
                             str(row["root_dag_id"]), str(row["repository_id"]), str(row["role"]))
        if actual != replace(actual, **{
            "organization_id": request.organization_id,
            "tenant_id": request.tenant_id,
            "root_dag_id": request.root_dag_id,
            "repository_id": request.repository_id,
        }):
            raise forbidden("cross_tenant_access", "The request is outside the binding")
        return actual
