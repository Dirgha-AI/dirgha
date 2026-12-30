"""Scoped PostgreSQL domains; the trusted gateway supplies tenant settings."""
import json
from dataclasses import dataclass
from types import MappingProxyType
from typing import Mapping

from .child_graph import BUDGET_KEYS, Budget, PathGrant, _digest, child_request
from .db import DagError


@dataclass(frozen=True)
class Scope:
    org_id: str
    tenant_id: str
    repo_id: str
    root_dag_id: str

    def __post_init__(self):
        for value in self.__dict__.values():
            if not isinstance(value, str) or not value.strip() or value != value.strip():
                raise DagError("invalid_scope", "all tenant context fields must be explicit")


@dataclass(frozen=True)
class Domain:
    scope: Scope
    domain_id: str
    parent_domain_id: str
    version: int
    depth: int
    budget: Budget
    available: Mapping
    paths: tuple


class DomainRegistry:
    def __init__(self, connection, scope):
        self.conn, self.scope = connection, scope
        if not isinstance(scope, Scope):
            raise DagError("invalid_scope", "gateway scope is required")

    def _check_scope(self):
        row = self.conn.execute("SELECT current_setting('app.org_id', true), current_setting('app.tenant_id', true), current_setting('app.repo_id', true), current_setting('app.root_dag_id', true)").fetchone()
        actual = Scope(*row) if row and all(row) else None
        if actual != self.scope:
            raise DagError("tenant_context_mismatch", "gateway transaction context does not match the authorized scope")
        return actual

    @staticmethod
    def _response(row):
        value = row[0] if isinstance(row, (list, tuple)) else row
        if isinstance(value, dict):
            return value
        return json.loads(value)

    def install_root(self, budgets, read_paths=()):
        """Typed-import hook; production must grant it to a separate importer role."""
        self._check_scope()
        paths = tuple(sorted(read_paths, key=lambda v: (v.repo_id, v.path)))
        if not all(isinstance(p, PathGrant) for p in paths) or len(paths) != len({(p.repo_id, p.path) for p in paths}):
            raise DagError("duplicate_path", "root read paths must be unique typed grants")
        body = {"budgets": Budget(**budgets).as_dict(), "read_paths": [p.as_json() for p in paths],
                "child_bound": 256, "depth_bound": 16}
        row = self.conn.execute("SELECT dag_tenant.register_root(%s::jsonb)",
                                (json.dumps(body, ensure_ascii=False),)).fetchone()
        response = self._response(row)
        if response["manifest"] != body or response["domain_id"] != self.scope.root_dag_id:
            raise DagError("registry_response_mismatch", "server returned a different root contract")
        if response["manifest_digest"] != _digest(response["manifest"]):
            raise DagError("registry_digest_mismatch", "client and server must share canonical JSONB hashing")
        return self.domain(self.scope.root_dag_id)
    def create_child(self, card):
        self._check_scope()
        req = child_request(card)
        try:
            row = self.conn.execute("SELECT dag_tenant.register_child(%s::jsonb)", (json.dumps(req.body, ensure_ascii=False),)).fetchone()
            response = self._response(row)
        except Exception as exc:
            message = str(exc)
            for code in ("blocked_budget", "parent_not_found", "stale_parent_version", "idempotency_conflict",
                         "read_path_expansion", "write_path_expansion", "write_not_readable", "tenant_context_mismatch"):
                if code in message:
                    raise DagError(code, message) from exc
            raise
        if response["manifest"] != req.body or response["manifest_digest"] != req.manifest_digest or response["domain_id"] != req.domain_id:
            raise DagError("registry_response_mismatch", "server returned a different child contract")
        return self.domain(req.domain_id)

    def domain(self, domain_id):
        self._check_scope()
        values = (*self.scope.__dict__.values(), domain_id)
        predicate = "(org_id,tenant_id,repo_id,root_dag_id,domain_id)=(%s,%s,%s,%s,%s)"
        row = self.conn.execute(f"""SELECT org_id,tenant_id,repo_id,root_dag_id,domain_id,parent_domain_id,parent_version,depth,
          tokens_limit,cost_micros_limit,storage_bytes_limit,effects_limit,
          tokens_available,cost_micros_available,storage_bytes_available,effects_available
          FROM dag_tenant.domains WHERE {predicate}""", values).fetchone()
        if not row:
            raise DagError("domain_not_found", "domain is outside the authorized scope")
        actual_scope = Scope(*row[:4])
        if actual_scope != self.scope: raise DagError("scope_readback_mismatch", "database returned a domain outside the authorized scope")
        paths = tuple(PathGrant(r[0], r[1]) for r in self.conn.execute(
            f"SELECT path_repo_id,path FROM dag_tenant.domain_paths WHERE {predicate} ORDER BY kind,ordinal", values))
        return Domain(actual_scope, row[4], row[5], row[6], row[7], Budget(*row[8:12]),
                      MappingProxyType(dict(zip(BUDGET_KEYS, row[12:16]))), paths)
