"""Immutable child contracts; PostgreSQL, not these values, owns admission."""
import hashlib
import json
import posixpath
import re
from dataclasses import dataclass
from typing import Mapping, Tuple

from .db import DagError

BUDGET_KEYS = ("tokens", "cost_micros", "storage_bytes", "effects")


def _jsonb_text(value):
    # Constrained v1 manifests: sorted paths, fixed integer budgets/versions.
    # JSONB object keys are ordered by encoded length, then lexicographically.
    if isinstance(value, dict):
        if not all(isinstance(key, str) for key in value):
            raise DagError("invalid_manifest", "manifest keys must be text")
        keys = sorted(value, key=lambda key: (len(key.encode()), key.encode()))
        return "{" + ", ".join(json.dumps(k, ensure_ascii=False) + ": " + _jsonb_text(value[k]) for k in keys) + "}"
    if isinstance(value, list):
        return "[" + ", ".join(_jsonb_text(item) for item in value) + "]"
    if value is None or isinstance(value, (str, int)) and not isinstance(value, bool):
        return json.dumps(value, ensure_ascii=False, allow_nan=False)
    raise DagError("invalid_manifest", "manifest values must be text, integers, arrays, objects, or null")


def _digest(value):
    return "sha256:" + hashlib.sha256(_jsonb_text(value).encode()).hexdigest()


def _path(value):
    if not isinstance(value, str) or "\\" in value or value.startswith("/") or not value or ".." in value.split("/"):
        raise DagError("invalid_path", "path must be nonempty, relative POSIX text")
    if any(ord(c) < 32 or ord(c) == 127 for c in value):
        raise DagError("invalid_path", "control characters are not paths")
    directory = value.endswith("/")
    result = posixpath.normpath(value)
    if result == ".." or result.startswith("../") or "\x00" in result:
        raise DagError("invalid_path", "path escapes its repository")
    if result != "." and directory:
        result += "/"
    return result


@dataclass(frozen=True)
class PathGrant:
    repo_id: str
    path: str

    def __post_init__(self):
        if not isinstance(self.repo_id, str) or not self.repo_id or self.repo_id.strip() != self.repo_id or "/" in self.repo_id:
            raise DagError("invalid_repo", "path grant has an invalid repository")
        object.__setattr__(self, "path", _path(self.path))

    def as_json(self):
        return {"repo_id": self.repo_id, "path": self.path}


@dataclass(frozen=True)
class Budget:
    tokens: int = 0
    cost_micros: int = 0
    storage_bytes: int = 0
    effects: int = 0

    def __post_init__(self):
        for key, value in self.as_dict().items():
            if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= 2**63 - 1:
                raise DagError("invalid_budget", f"{key} must be a bounded non-negative integer")

    def as_dict(self):
        return {key: getattr(self, key) for key in BUDGET_KEYS}


@dataclass(frozen=True)
class ChildCard:
    parent_domain_id: str
    expected_parent_version: int
    budget: Budget
    read_paths: Tuple[PathGrant, ...] = ()
    write_paths: Tuple[PathGrant, ...] = ()


@dataclass(frozen=True)
class ChildRequest:
    domain_id: str
    idempotency_key: str
    manifest_digest: str
    body: Mapping


def child_request(card):
    if not isinstance(card, ChildCard) or not isinstance(card.budget, Budget):
        raise DagError("invalid_child", "a typed child card and budget are required")
    if not isinstance(card.expected_parent_version, int) or isinstance(card.expected_parent_version, bool) or card.expected_parent_version < 1:
        raise DagError("invalid_parent_version", "parent version must be a positive integer")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}", card.parent_domain_id if isinstance(card.parent_domain_id, str) else ""):
        raise DagError("invalid_parent", "parent identity is required")
    if card.expected_parent_version > 2**63 - 1:
        raise DagError("invalid_parent_version", "parent version exceeds PostgreSQL bigint")
    paths = {}
    for kind in ("read_paths", "write_paths"):
        values = getattr(card, kind)
        if not all(isinstance(value, PathGrant) for value in values):
            raise DagError("invalid_path", "path grants must be typed PathGrant values")
        paths[kind] = sorted(values, key=lambda value: (value.repo_id, value.path))
        if len(paths[kind]) != len({(v.repo_id, v.path) for v in paths[kind]}):
            raise DagError("duplicate_path", f"{kind} contains a duplicate")
    body = {"parent_domain_id": card.parent_domain_id, "expected_parent_version": card.expected_parent_version,
            "budget": card.budget.as_dict(),
            "read_paths": [v.as_json() for v in paths["read_paths"]],
            "write_paths": [v.as_json() for v in paths["write_paths"]]}
    digest = _digest(body)
    return ChildRequest("child-" + digest[7:31], digest, digest, body)
