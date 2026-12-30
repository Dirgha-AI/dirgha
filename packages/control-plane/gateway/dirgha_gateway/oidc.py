"""OIDC/OAuth asymmetric JWS verification with pinned JWKS discovery.

The metadata and JWKS are fetched over authenticated HTTPS (loopback HTTP is an
explicit test exception).  No token-provided key URL is ever fetched.  Only keys
from the issuer's verified, bounded discovery document participate in signature
verification.  Invalid and unavailable credentials are both fail-closed.
"""
from __future__ import annotations

import base64
import binascii
import ipaddress
import json
import math
import threading
import time
from dataclasses import dataclass
from collections.abc import Callable, Mapping
from typing import Any, Protocol, cast
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, HTTPSHandler, Request, build_opener

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, padding, rsa
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from cryptography.hazmat.primitives.hashes import SHA256, SHA384, SHA512

from .errors import GatewayError, identity_unavailable, invalid_token
from .model import Principal, PrincipalKind

MAX_JSON_BYTES = 128 * 1024
MAX_TOKEN_BYTES = 16 * 1024
KEY_REFRESH_COOLDOWN_SECONDS = 15.0
MAX_NEGATIVE_KIDS = 256
ALGORITHMS = {
    "RS256": (SHA256, "RSA"), "RS384": (SHA384, "RSA"), "RS512": (SHA512, "RSA"),
    "PS256": (SHA256, "RSA"), "PS384": (SHA384, "RSA"), "PS512": (SHA512, "RSA"),
    "ES256": (SHA256, "EC"), "ES384": (SHA384, "EC"), "ES512": (SHA512, "EC"),
    "EdDSA": (None, "OKP"),
}
PublicKey = rsa.RSAPublicKey | ec.EllipticCurvePublicKey | ed25519.Ed25519PublicKey


class JsonTransport(Protocol):
    """Synchronous JSON transport. Deployment transports must retain URL policy."""

    def get(self, url: str, timeout_seconds: float) -> object: ...


def secure_url(url: str, *, allow_loopback: bool = False) -> None:
    if not isinstance(url, str) or len(url) > 4096:
        raise ValueError("URL is not valid")
    parsed = urlsplit(url)
    if parsed.username or parsed.password or parsed.fragment or not parsed.hostname:
        raise ValueError("URL credentials, fragment and missing hosts are forbidden")
    try:
        if parsed.scheme == "https":
            if parsed.port not in (None, 443):
                raise ValueError("Identity provider HTTPS must use the standard TLS port")
        elif parsed.scheme == "http" and allow_loopback:
            if parsed.hostname not in ("localhost",) and not ipaddress.ip_address(parsed.hostname).is_loopback:
                raise ValueError("Plain HTTP identity endpoints are limited to literal loopback")
        else:
            raise ValueError("Identity provider must use authenticated HTTPS")
    except ValueError as exc:
        raise ValueError("Identity provider URL is invalid") from exc


def _origin(url: str) -> str:
    parsed = urlsplit(url)
    # secure_url has already established an explicit default port and hostname.
    return f"{parsed.scheme.lower()}://{parsed.hostname}:{parsed.port or (443 if parsed.scheme == 'https' else 80)}"


def _allowed_jwks_origins(
    issuer: str, origins: frozenset[str] | None, *, allow_loopback: bool,
) -> frozenset[str]:
    if origins is None:
        return frozenset({_origin(issuer)})
    if not origins or len(origins) > 16:
        raise ValueError("At least one and at most sixteen pinned JWKS origins are required")
    trusted: set[str] = set()
    for origin in origins:
        secure_url(origin, allow_loopback=allow_loopback)
        parsed = urlsplit(origin)
        if parsed.path not in ("", "/") or parsed.query:
            raise ValueError("A JWKS trust origin must be a scheme and host, not a path or query")
        trusted.add(_origin(origin))
    return frozenset(trusted)


class _NoRedirect(HTTPRedirectHandler):
    def _reject_redirect(
        self, req: Request, fp: Any, code: int, msg: str, headers: Any,
    ) -> None:
        # Never let another registered redirect handler receive the response.
        fp.close()
        raise HTTPError(req.full_url, code, "Identity redirects are forbidden", headers, None)

    http_error_301 = _reject_redirect
    http_error_302 = _reject_redirect
    http_error_303 = _reject_redirect
    http_error_307 = _reject_redirect
    http_error_308 = _reject_redirect


class HttpsJsonTransport:
    """A bounded fetcher which refuses cross-origin redirects and private-key URLs."""

    def __init__(self, *, allow_loopback: bool = False) -> None:
        self._allow_loopback = allow_loopback
        self._opener = build_opener(_NoRedirect(), HTTPSHandler())

    def get(self, url: str, timeout_seconds: float) -> object:
        try:
            secure_url(url, allow_loopback=self._allow_loopback)
        except ValueError as exc:
            raise OSError(str(exc)) from exc
        request = Request(url, headers={"Accept": "application/json"}, method="GET")
        try:
            with self._opener.open(request, timeout=timeout_seconds) as response:
                if response.geturl() != url:
                    raise OSError("Identity provider redirected the pinned endpoint")
                length = response.headers.get("Content-Length")
                if length is not None and int(length) > MAX_JSON_BYTES:
                    raise OSError("JSON document is too large")
                body = response.read(MAX_JSON_BYTES + 1)
                if len(body) > MAX_JSON_BYTES:
                    raise OSError("JSON document is too large")
                return json.loads(body)
        except HTTPError as exc:
            # A response body, including a redirect target, remains unread as
            # an error rather than becoming an identity endpoint.
            exc.close()
            raise OSError("Identity provider rejected metadata request") from exc
        except (OSError, ValueError, UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise OSError("Identity provider returned unusable JSON") from exc


class StaticTransport:
    """Deterministic metadata transport for offline contract tests, not a token bypass."""

    def __init__(self, documents: Mapping[str, object]) -> None:
        self.documents = {key: copy_json(value) for key, value in documents.items()}
        self.requests: list[str] = []

    def get(self, url: str, timeout_seconds: float) -> object:
        if timeout_seconds <= 0:
            raise OSError("Timeout must be positive")
        self.requests.append(url)
        if url not in self.documents:
            raise OSError("Endpoint not available")
        return copy_json(self.documents[url])


def copy_json(value: object) -> object:
    return json.loads(json.dumps(value))


def _pairs(pairs: list[tuple[str, object]]) -> dict[str, object]:
    result: dict[str, object] = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("Duplicate JSON member")
        result[key] = value
    return result


def _segment(raw: str) -> bytes:
    if not raw or len(raw) % 4 == 1 or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_" for c in raw):
        raise invalid_token()
    try:
        encoded = raw.encode("ascii")
        value = base64.b64decode(encoded + b"=" * (-len(raw) % 4), altchars=b"-_", validate=True)
        if base64.urlsafe_b64encode(value).rstrip(b"=") != encoded:
            raise invalid_token()
        return value
    except (ValueError, UnicodeEncodeError, binascii.Error) as exc:
        if isinstance(exc, GatewayError):
            raise
        raise invalid_token() from exc


def _object(segment: object) -> dict[str, object]:
    if not isinstance(segment, dict):
        raise invalid_token()
    return segment


def _decode_json(segment: bytes) -> object:
    if len(segment) > MAX_TOKEN_BYTES:
        raise invalid_token()
    try:
        return json.loads(segment, object_pairs_hook=_pairs, parse_constant=lambda _: (_ for _ in ()).throw(ValueError()))
    except (UnicodeDecodeError, ValueError, json.JSONDecodeError) as exc:
        raise invalid_token() from exc


def _text(obj: Mapping[str, object], key: str, *, maximum: int = 512) -> str:
    value = obj.get(key)
    if not isinstance(value, str) or not value or len(value) > maximum or value != value.strip():
        raise invalid_token()
    return value


def _number(obj: Mapping[str, object], key: str, *, required: bool = True) -> int | None:
    value = obj.get(key)
    if value is None and not required:
        return None
    if isinstance(value, bool):
        raise invalid_token()
    if isinstance(value, int):
        return value
    # JSON permits exact integral NumericDates; a finite double is enough here
    # without converting an arbitrary-precision integer through float first.
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return int(value)
    raise invalid_token()


def _integer(segment: object, *, name: str) -> int:
    raw = _segment(_text({"value": segment}, "value", maximum=8192))
    if len(raw) > 1 and raw[0] == 0:
        raise invalid_token(f"JWK {name} is not a minimally encoded positive integer")
    return int.from_bytes(raw)


@dataclass(frozen=True)
class _Jws:
    algorithm: str
    key_id: str
    type: str | None
    claims: dict[str, object]
    signing_input: bytes
    signature: bytes


def _decode_jws(token: str) -> _Jws:
    if not isinstance(token, str) or len(token) > MAX_TOKEN_BYTES:
        raise invalid_token()
    parts = token.split(".")
    if len(parts) != 3:
        raise invalid_token()
    try:
        header = _object(_decode_json(_segment(parts[0])))
        claims = _object(_decode_json(_segment(parts[1])))
        algorithm = _text(header, "alg", maximum=16)
        key_id = _text(header, "kid", maximum=256)
        token_type = header.get("typ")
        if token_type is not None and token_type not in ("JWT", "at+jwt"):
            raise invalid_token()
        if algorithm not in ALGORITHMS or header.get("crit") is not None or header.get("b64") is not None:
            raise invalid_token()
        if any(key in header for key in ("jku", "x5u", "x5c")):
            raise invalid_token()
        if not parts[2]:
            raise invalid_token()
        signature = _segment(parts[2])
        return _Jws(algorithm, key_id, token_type, claims,
                    (parts[0] + "." + parts[1]).encode("ascii"), signature)
    except (UnicodeEncodeError, KeyError):
        raise invalid_token() from None


def _key(jwk: object, algorithm: str) -> PublicKey:
    doc = _object(jwk)
    allowed = {
        "kty", "kid", "alg", "use", "key_ops", "n", "e", "crv", "x", "y",
        # Registered certificate metadata never replaces the verified public
        # key parameters, and x5u is deliberately never fetched.
        "x5c", "x5t", "x5t#S256", "x5u",
    }
    if set(doc) - allowed or doc.get("use", "sig") != "sig" or doc.get("key_ops", ["verify"]) != ["verify"]:
        raise invalid_token()
    # RFC 7517 makes alg/use/key_ops optional. When present, however, they must
    # be compatible with this exact signature verification, not just present.
    if "alg" in doc and _text(doc, "alg", maximum=16) != algorithm:
        raise invalid_token()
    if _text(doc, "kty", maximum=8) != ALGORITHMS[algorithm][1]:
        raise invalid_token()
    try:
        if algorithm.startswith(("RS", "PS")):
            modulus = _integer(doc.get("n"), name="n")
            exponent = _integer(doc.get("e"), name="e")
            if modulus.bit_length() < 2048 or exponent < 3 or exponent % 2 == 0 or exponent > 65537:
                raise invalid_token()
            return rsa.RSAPublicNumbers(exponent, modulus).public_key()
        if algorithm == "EdDSA":
            if doc.get("crv") != "Ed25519" or not {"kty", "kid", "crv", "x"} <= set(doc):
                raise invalid_token()
            raw = _segment(_text(doc, "x", maximum=64))
            if len(raw) != 32:
                raise invalid_token()
            return ed25519.Ed25519PublicKey.from_public_bytes(raw)
        curves = {"ES256": ("P-256", ec.SECP256R1()), "ES384": ("P-384", ec.SECP384R1()), "ES512": ("P-521", ec.SECP521R1())}
        crv, curve = curves[algorithm]
        if doc.get("crv") != crv or not {"kty", "kid", "crv", "x", "y"} <= set(doc):
            raise invalid_token()
        field_bytes = ("P-256", "P-384", "P-521").index(str(doc.get("crv")))
        size = (32, 48, 66)[field_bytes]
        x_bytes = _segment(_text(doc, "x", maximum=128))
        y_bytes = _segment(_text(doc, "y", maximum=128))
        if len(x_bytes) != size or len(y_bytes) != size:
            raise invalid_token()
        x, y = int.from_bytes(x_bytes), int.from_bytes(y_bytes)
        return ec.EllipticCurvePublicNumbers(x, y, curve).public_key()
    except (ValueError, TypeError, binascii.Error) as exc:
        if isinstance(exc, GatewayError):
            raise
        raise invalid_token() from exc


def _verify_signature(key: PublicKey, jws: _Jws) -> None:
    digest = ALGORITHMS[jws.algorithm][0]
    try:
        if isinstance(key, rsa.RSAPublicKey):
            if digest is None:
                raise invalid_token()
            pad: padding.AsymmetricPadding
            if jws.algorithm.startswith("PS"):
                # RFC 7518 PS*: the salt length is the digest length.
                pad = padding.PSS(mgf=padding.MGF1(digest()), salt_length=digest().digest_size)
            else:
                pad = padding.PKCS1v15()
            key.verify(jws.signature, jws.signing_input, pad, digest())
        elif isinstance(key, ec.EllipticCurvePublicKey):
            if digest is None:
                raise invalid_token()
            size = (key.curve.key_size + 7) // 8
            if len(jws.signature) != size * 2:
                raise InvalidSignature
            r = int.from_bytes(jws.signature[:size])
            s = int.from_bytes(jws.signature[size:])
            key.verify(encode_dss_signature(r, s), jws.signing_input, ec.ECDSA(digest()))
        elif isinstance(key, ed25519.Ed25519PublicKey) and digest is None and jws.algorithm == "EdDSA":
            key.verify(jws.signature, jws.signing_input)
        else:
            raise invalid_token()
    except (InvalidSignature, ValueError, TypeError) as exc:
        if isinstance(exc, GatewayError):
            raise
        raise invalid_token() from exc


class OidcProvider:
    """One issuer/audience/kind trust anchor. Does not bind tenants or roles."""

    def __init__(
        self,
        *,
        issuer: str,
        audience: str,
        principal_kind: PrincipalKind = "user",
        required_scopes: frozenset[str],
        transport: JsonTransport | None = None,
        clock_skew_seconds: int = 60,
        allow_insecure_loopback: bool = False,
        timeout_seconds: float = 5.0,
        allowed_jwks_origins: frozenset[str] | None = None,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        if not audience or len(audience) > 512 or audience != audience.strip():
            raise ValueError("Audience must be a nonempty bounded identifier")
        try:
            secure_url(issuer, allow_loopback=allow_insecure_loopback)
        except ValueError as exc:
            raise ValueError(str(exc)) from exc
        if principal_kind not in ("user", "service"):
            raise ValueError("Principal kind must be user or service")
        normalized_scopes = frozenset(required_scopes)
        if not normalized_scopes or any(not s or s != s.strip() or any(c.isspace() for c in s) for s in normalized_scopes):
            raise ValueError("Every issuer needs at least one valid required scope")
        if isinstance(clock_skew_seconds, bool) or not (0 <= clock_skew_seconds <= 300):
            raise ValueError("Clock skew must be an integer from 0 to 300 seconds")
        if not (0 < timeout_seconds <= 30):
            raise ValueError("Discovery timeout must be between 0 and 30 seconds")
        if issuer.endswith("/"):
            raise ValueError("OIDC issuer must not end with a slash") from None
        self.issuer = issuer
        self.audience = audience
        self.kind = principal_kind
        self.required_scopes = normalized_scopes
        self.skew = clock_skew_seconds
        self.timeout = timeout_seconds
        self._allow_loopback = allow_insecure_loopback
        self._allowed_jwks_origins = _allowed_jwks_origins(
            issuer, allowed_jwks_origins, allow_loopback=allow_insecure_loopback,
        )
        self._monotonic = monotonic
        self._transport = transport or HttpsJsonTransport(allow_loopback=allow_insecure_loopback)
        self._lock = threading.RLock()
        self._jwks: dict[str, object] | None = None
        self._jwks_at = 0.0
        self._algorithms: set[str] | None = None
        self._unknown_kids: dict[str, float] = {}
        self._last_unknown_refresh = float("-inf")

    @property
    def allow_insecure_loopback(self) -> bool:
        return self._allow_loopback

    def _metadata_and_keys(self, now: float, *, force: bool = False) -> tuple[dict[str, object], set[str]]:
        if not force and self._jwks is not None and self._algorithms is not None and now - self._jwks_at < 300:
            return self._jwks, self._algorithms
        with self._lock:
            if not force and self._jwks is not None and self._algorithms is not None and now - self._jwks_at < 300:
                return self._jwks, self._algorithms
            try:
                metadata = _object(self._transport.get(self.issuer + "/.well-known/openid-configuration", self.timeout))
            except OSError as exc:
                raise identity_unavailable() from exc
            if _text(metadata, "issuer", maximum=4096) != self.issuer:
                raise invalid_token("OIDC metadata issuer is not the configured issuer")
            jwks_url = _text(metadata, "jwks_uri", maximum=4096)
            try:
                secure_url(jwks_url, allow_loopback=self._allow_loopback)
                if _origin(jwks_url) not in self._allowed_jwks_origins:
                    raise ValueError("OIDC key origin is not operator-pinned")
            except ValueError as exc:
                raise invalid_token("OIDC key URL is not an authenticated provider URL") from exc
            alg_values = metadata.get("id_token_signing_alg_values_supported")
            if (not isinstance(alg_values, list) or not alg_values
                    or any(not isinstance(value, str) or not value for value in alg_values)):
                raise invalid_token("OIDC metadata does not advertise asymmetric signing algorithms")
            advertised = {value for value in alg_values if isinstance(value, str)}
            allowed = advertised & ALGORITHMS.keys()
            # An IdP can support algorithms this verifier does not. Unsupported
            # alternatives remain unusable because verify requires the selected
            # token algorithm to be in this supported intersection.
            if not allowed:
                raise invalid_token("OIDC provider advertises no supported asymmetric signing algorithms")
            try:
                doc = _object(self._transport.get(jwks_url, self.timeout))
            except OSError as exc:
                raise identity_unavailable() from exc
            rows = doc.get("keys")
            if not isinstance(rows, list) or not rows or len(rows) > 100:
                raise invalid_token("OIDC provider has no usable bounded key set")
            keys: dict[str, object] = {}
            for row in rows:
                entry = _object(row)
                kid = _text(entry, "kid", maximum=256)
                if kid in keys:
                    raise invalid_token("OIDC providers may not publish duplicate key identifiers")
                keys[kid] = row
            # Cache only provider metadata and public keys, never bearer tokens.
            self._jwks, self._algorithms, self._jwks_at = keys, allowed, now
            return keys, allowed

    def _refresh_key(self, key_id: str) -> tuple[object, set[str]]:
        """One unknown-kid refresh per cooldown, shared by concurrent callers."""
        now = self._monotonic()
        with self._lock:
            negative_at = self._unknown_kids.get(key_id)
            if ((negative_at is not None and now - negative_at < KEY_REFRESH_COOLDOWN_SECONDS)
                    or now - self._last_unknown_refresh < KEY_REFRESH_COOLDOWN_SECONDS):
                raise invalid_token()
            # Set this before network I/O. Failures fail closed but cannot be
            # used to amplify each unauthenticated token into another fetch.
            self._last_unknown_refresh = now
            try:
                keys, algorithms = self._metadata_and_keys(now, force=True)
            finally:
                self._unknown_kids = {
                    kid: timestamp for kid, timestamp in self._unknown_kids.items()
                    if now - timestamp < 300
                }
                self._unknown_kids[key_id] = now
                while len(self._unknown_kids) > MAX_NEGATIVE_KIDS:
                    oldest = min(self._unknown_kids, key=self._unknown_kids.__getitem__)
                    del self._unknown_kids[oldest]
            if key_id not in keys:
                raise invalid_token()
            return keys[key_id], algorithms

    def verify(self, token: str, now: int) -> Principal:
        if isinstance(now, bool) or not isinstance(now, int):
            raise ValueError("Authority clock must be integer epoch seconds")
        jws = _decode_jws(token)
        keys, allowed = self._metadata_and_keys(self._monotonic())
        if self.kind == "service" and jws.type != "at+jwt":
            raise invalid_token()
        raw_key = keys.get(jws.key_id)
        if raw_key is None:
            raw_key, allowed = self._refresh_key(jws.key_id)
        # A cached algorithm list must be reloaded with a newly discovered kid
        # before deciding whether its algorithm is authorized. The refreshed
        # metadata is still the exact same issuer and trusted-key origin.
        if jws.algorithm not in allowed:
            raise invalid_token()
        _verify_signature(_key(raw_key, jws.algorithm), jws)
        claims = jws.claims
        if _text(claims, "iss", maximum=4096) != self.issuer:
            raise invalid_token()
        audience = claims.get("aud")
        if isinstance(audience, str):
            audiences = [audience]
        elif isinstance(audience, list) and all(isinstance(value, str) for value in audience):
            audiences = cast("list[str]", audience)
        else:
            raise invalid_token()
        if not audiences or len(set(audiences)) != len(audiences) or self.audience not in audiences:
            raise invalid_token()
        if len(audiences) > 1 and claims.get("azp") != self.audience:
            raise invalid_token()
        issued_at = _number(claims, "iat")
        expires_at = _number(claims, "exp")
        assert issued_at is not None and expires_at is not None
        not_before = _number(claims, "nbf", required=False)
        if expires_at <= issued_at or expires_at + self.skew <= now or issued_at - self.skew > now:
            raise invalid_token()
        if not_before is not None and not_before - self.skew > now:
            raise invalid_token()
        subject = _text(claims, "sub", maximum=512)
        token_id = _text(claims, "jti", maximum=512)
        scopes = claims.get("scope")
        if not isinstance(scopes, str):
            raise invalid_token()
        scopeset = frozenset(scopes.split())
        if len(scopeset) > 100 or not self.required_scopes <= scopeset:
            raise invalid_token()
        client_id = claims.get("client_id")
        if self.kind == "service":
            if not isinstance(client_id, str) or client_id != subject or claims.get("nonce") is not None:
                raise invalid_token()
        elif client_id is not None:
            if not isinstance(client_id, str) or not client_id or len(client_id) > 512:
                raise invalid_token()
            # A workload proof cannot be relabelled "user" by presenting it to a
            # human trust anchor. Kinds are assigned by separately configured
            # issuer/audience policies, not inferred from a tenant claim.
            if client_id == subject:
                raise invalid_token()
        return Principal(self.issuer, subject, self.kind,
                         client_id, scopeset, token_id)
