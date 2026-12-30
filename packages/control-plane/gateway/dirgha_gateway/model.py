"""Shared immutable identity vocabulary; none of these fields are client-granted."""
from dataclasses import dataclass
from typing import Literal

Profile = Literal["local", "oidc"]
PrincipalKind = Literal["user", "service"]


@dataclass(frozen=True)
class Principal:
    issuer: str
    subject: str
    kind: PrincipalKind
    client_id: str | None
    scopes: frozenset[str]
    token_id: str

    @property
    def canonical_id(self) -> str:
        return f"{self.kind}:{self.issuer}:{self.subject}"
