"""Explicit profiles for authenticated human and service calls."""
from __future__ import annotations

import hmac
from typing import Protocol

from .errors import invalid_token
from .model import Principal, Profile
from .oidc import OidcProvider, _decode_jws


class Authenticator(Protocol):
    def authenticate(self, token: str, now: int) -> Principal: ...


class OidcAuthenticator:
    """Select a pinned trust anchor by untrusted issuer, then verify every claim.

    Reading the untrusted issuer is merely a lookup. It is not accepted as
    identity: ``OidcProvider.verify`` repeats signature and issuer validation
    before the principal can reach a directory.
    """

    def __init__(self, providers: list[OidcProvider]) -> None:
        if not providers:
            raise ValueError("Production authentication requires at least one OIDC provider")
        self._providers: dict[str, OidcProvider] = {}
        for provider in providers:
            if not isinstance(provider, OidcProvider):
                raise TypeError("Production authentication requires configured OIDC providers")
            if provider.allow_insecure_loopback:
                raise ValueError("Plaintext loopback discovery is test-only, never a production profile")
            if provider.issuer in self._providers:
                raise ValueError("Each issuer may have only one trust configuration")
            self._providers[provider.issuer] = provider

    def authenticate(self, token: str, now: int) -> Principal:
        claims = _decode_jws(token).claims
        issuer = claims.get("iss")
        if not isinstance(issuer, str):
            raise invalid_token()
        provider = self._providers.get(issuer)
        if provider is None:
            raise invalid_token()
        return provider.verify(token, now)


class LocalBearerAuthenticator:
    """Opaque local bearer, for an explicitly loopback-bound development server.

    This is not minted by an external identity provider and is never accepted by
    ``OidcAuthenticator``. ``IdentityGateway(profile='local')`` additionally
    requires a literal IPv4/IPv6 loopback peer on every call.
    """

    def __init__(self, secret: str) -> None:
        if not isinstance(secret, str) or len(secret) < 32 or len(secret) > 4096:
            raise ValueError("Local bearer secret must contain 32..4096 characters")
        self._secret = secret.encode("utf-8")

    def authenticate(self, token: str, now: int) -> Principal:
        if not isinstance(token, str):
            raise invalid_token()
        try:
            candidate = token.encode("utf-8")
        except UnicodeEncodeError:
            raise invalid_token() from None
        if not hmac.compare_digest(candidate, self._secret):
            raise invalid_token()
        return Principal("local-loopback", "local:operator", "user", None,
                         frozenset({"dag.local"}), "local-session")
