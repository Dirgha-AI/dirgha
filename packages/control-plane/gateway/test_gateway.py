"""End-to-end and adversarial component tests for the identity gateway."""
from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import json
import sqlite3
import tempfile
import unittest
from contextlib import closing
from collections.abc import Iterable, Iterator, Mapping
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, TypeAlias, cast
from wsgiref.util import setup_testing_defaults

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.x509.oid import NameOID
from cryptography.hazmat.primitives.asymmetric import ec, ed25519, padding, rsa

from dirgha_gateway import (
    GatewayError,
    IdentityGateway,
    InMemoryBindingDirectory,
    LocalBearerAuthenticator,
    OidcAuthenticator,
    OidcProvider,
    RoleBinding,
    RolePolicy,
    Route,
    SqliteBindingDirectory,
    StaticTransport,
)
from dirgha_gateway.oidc import HttpsJsonTransport
from dirgha_gateway.tenant import MAX_BINDINGS
from dirgha_gateway.wsgi import AuthorizedRequest, WsgiApplication, call

ISSUER = "https://id.example.com"
NOW = 1_700_000_000
KEY = rsa.generate_private_key(public_exponent=65537, key_size=2048)
PUBLIC = KEY.public_key().public_bytes(
    serialization.Encoding.PEM, serialization.PublicFormat.SubjectPublicKeyInfo
)


def compact(value: dict[str, Any]) -> str:
    return base64.urlsafe_b64encode(
        json.dumps(value, sort_keys=True, separators=(",", ":")).encode()
    ).rstrip(b"=").decode()


def issue(*, header_changes: Mapping[str, object] | None = None, **changes: Any) -> str:
    header = {"alg": "RS256", "kid": "current", "typ": "at+jwt", **(header_changes or {})}
    body: dict[str, Any] = {
        "iss": ISSUER,
        "sub": "alice",
        "aud": ["other-api", "dirgha-control-plane"],
        "azp": "dirgha-control-plane",
        "client_id": "dirgha-control-plane",
        "scope": "openid dag.read",
        "iat": NOW - 1,
        "exp": NOW + 300,
        "jti": "a-unique-token-id",
    }
    body.update(changes)
    for key, value in list(body.items()):
        if value is None:
            body.pop(key)
    signed = compact(header) + "." + compact(body)
    signature = KEY.sign(
        signed.encode(), padding.PKCS1v15(), hashes.SHA256()
    )
    return signed + "." + base64.urlsafe_b64encode(signature).rstrip(b"=").decode()


def jwks(**changes: Any) -> dict[str, Any]:
    numbers = KEY.public_key().public_numbers()
    jwk: dict[str, Any] = {
        "kty": "RSA",
        "kid": "current",
        "use": "sig",
        "alg": "RS256",
        "key_ops": ["verify"],
        "n": compact_int(numbers.n),
        "e": compact_int(numbers.e),
    }
    jwk.update(changes)
    return {"keys": [jwk]}


def compact_int(value: int) -> str:
    size = max(1, (value.bit_length() + 7) // 8)
    return base64.urlsafe_b64encode(value.to_bytes(size)).rstrip(b"=").decode()


def discovery(**changes: Any) -> dict[str, Any]:
    doc: dict[str, Any] = {
        "issuer": ISSUER,
        "jwks_uri": ISSUER + "/keys",
        "id_token_signing_alg_values_supported": ["RS256"],
    }
    doc.update(changes)
    return doc


def provider(**changes: Any) -> OidcProvider:
    options: dict[str, Any] = {
        "issuer": ISSUER,
        "audience": "dirgha-control-plane",
        "required_scopes": frozenset({"dag.read"}),
        "transport": StaticTransport(
            {ISSUER + "/.well-known/openid-configuration": discovery(),
             ISSUER + "/keys": jwks()}
        ),
    }
    options.update(changes)
    return OidcProvider(**cast(Any, options))


def binding(**changes: Any) -> RoleBinding:
    fields: dict[str, Any] = {
        "organization_id": "org.example",
        "tenant_id": "tenant-a",
        "root_dag_id": "dag.root-001",
        "repository_id": "dirgha-ai/repo",
        "role": "operator",
    }
    fields.update(changes)
    return RoleBinding(**cast(Any, fields))


def request(
    credential: str,
    tenant: str = "tenant-a",
    root: str = "dag.root-001",
    repository: str = "dirgha-ai/repo",
    org: str = "org.example",
) -> dict[str, str]:
    return {
        "credential": credential,
        "tenant_id": tenant,
        "root_dag_id": root,
        "repository_id": repository,
        "organization_id": org,
    }


def gateway(
    *,
    directory: SqliteBindingDirectory | InMemoryBindingDirectory | None = None,
    rules: dict[str, frozenset[str]] | None = None,
    application: WsgiApplication | None = None,
    routes: list[Route] | None = None,
) -> IdentityGateway:
    return IdentityGateway(
        profile="oidc",
        authenticator=OidcAuthenticator([provider()]),
        directory=directory or InMemoryBindingDirectory(
            {(ISSUER, "user", "alice"): binding()}
        ),
        policy=RolePolicy(rules or {"read": frozenset({"viewer", "operator"})}),
        routes=routes or [Route("POST", "/v1/boards:query", "read")],
        application=application,
        now=lambda: NOW,
    )


def reject(context: dict[str, object] | str, status: int, code: str) -> None:
    raise AssertionError(f"Expected HTTP {status}/{code}, got {context!r}")


class GatewayTest(unittest.TestCase):
    def test_documented_api_authenticates_binds_and_calls_real_python_host(self) -> None:
        status, result = call(gateway(), request(issue()))
        self.assertEqual((status, result["identity"]), (200, "user:https://id.example.com:alice"))
        self.assertEqual(result["role"], "operator")
        self.assertEqual(result["root_dag_id"], "dag.root-001")

        for changes in (
            {"iss": "https://attacker.example"},
            {"aud": "other-api", "azp": "other-api", "client_id": "other-api"},
            {"exp": NOW - 61},
            {"scope": "openid"},
            {"jti": None},
        ):
            with self.subTest(changes=changes):
                status, body = call(gateway(), request(issue(**changes)))
                if status == 200:
                    reject(body, 401, "invalid_token")
                self.assertEqual(status, 401)

        status, body = call(gateway(), request(issue()[:-2] + "AA"))
        self.assertEqual(status, 401)
        self.assertNotIn("identity", body)

    def test_verifies_ec_p256_and_rejects_ps256_pss_salt_length_mismatch(self) -> None:
        key = ec.generate_private_key(ec.SECP256R1())
        numbers = key.public_key().public_numbers()
        curve = {
            "kty": "EC", "kid": "ec", "use": "sig", "alg": "ES256", "crv": "P-256", "key_ops": ["verify"],
            "x": compact_int(numbers.x), "y": compact_int(numbers.y),
        }
        transport = StaticTransport({
            ISSUER + "/.well-known/openid-configuration": discovery(
                id_token_signing_alg_values_supported=["ES256", "PS256"]),
            ISSUER + "/keys": {"keys": [curve]},
        })
        p = provider(transport=transport)
        signed = compact({"alg": "ES256", "kid": "ec"}) + "." + compact({
            "iss": ISSUER, "sub": "ec-user", "aud": "dirgha-control-plane", "scope": "dag.read",
            "iat": NOW, "exp": NOW + 60, "jti": "ec-token",
        })
        signature = key.sign(signed.encode(), ec.ECDSA(hashes.SHA256()))
        from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
        r, s = decode_dss_signature(signature)
        token = signed + "." + base64.urlsafe_b64encode(r.to_bytes(32) + s.to_bytes(32)).rstrip(b"=").decode()
        principal = p.verify(token, NOW)
        self.assertEqual(principal.subject, "ec-user")

        rsa_provider = provider(transport=StaticTransport({
            ISSUER + "/.well-known/openid-configuration": discovery(
                id_token_signing_alg_values_supported=["PS256"]),
            ISSUER + "/keys": jwks(alg="PS256"),
        }))
        signing_input = ".".join(issue(header_changes={"alg": "PS256"}).split(".")[:2])
        bad_signature = KEY.sign(signing_input.encode(), padding.PSS(
            mgf=padding.MGF1(hashes.SHA256()), salt_length=20,
        ), hashes.SHA256())
        bad_token = signing_input + "." + base64.urlsafe_b64encode(bad_signature).rstrip(b"=").decode()
        with self.assertRaises(GatewayError) as caught:
            rsa_provider.verify(bad_token, NOW)
        self.assertEqual(caught.exception.status, 401)
        good_signature = KEY.sign(signing_input.encode(), padding.PSS(
            mgf=padding.MGF1(hashes.SHA256()), salt_length=32,
        ), hashes.SHA256())
        good_token = signing_input + "." + base64.urlsafe_b64encode(good_signature).rstrip(b"=").decode()
        self.assertEqual(rsa_provider.verify(good_token, NOW).subject, "alice")

    def test_standard_jwks_members_and_mixed_advertised_algorithms(self) -> None:
        name = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "offline-jwks-test")])
        certificate = (
            x509.CertificateBuilder().subject_name(name).issuer_name(name)
            .public_key(KEY.public_key()).serial_number(x509.random_serial_number())
            .not_valid_before(datetime(2023, 1, 1, tzinfo=timezone.utc))
            .not_valid_after(datetime(2033, 1, 1, tzinfo=timezone.utc))
            .sign(KEY, hashes.SHA256())
        )
        der = certificate.public_bytes(serialization.Encoding.DER)
        original = jwks()["keys"][0]
        minimal = {key: original[key] for key in ("kty", "kid", "n", "e")}
        minimal["kid"] = "minimal"
        certified = jwks(
            kid="certified",
            x5c=[base64.b64encode(der).decode()],
            x5t=base64.urlsafe_b64encode(hashlib.sha1(der).digest()).rstrip(b"=").decode(),
            x5u="https://certificates.example/signing.cer",
            **{"x5t#S256": base64.urlsafe_b64encode(hashlib.sha256(der).digest()).rstrip(b"=").decode()},
        )["keys"][0]
        transport = StaticTransport({
            ISSUER + "/.well-known/openid-configuration": discovery(
                id_token_signing_alg_values_supported=["RS256", "HS256"]),
            ISSUER + "/keys": {"keys": [minimal, certified]},
        })
        p = provider(transport=transport)
        for kid in ("minimal", "certified"):
            with self.subTest(kid=kid):
                self.assertEqual(p.verify(issue(header_changes={"kid": kid}), NOW).subject, "alice")
        self.assertNotIn("https://certificates.example/signing.cer", transport.requests)

        for changes in ({"use": "enc"}, {"key_ops": ["sign"]}, {"alg": "PS256"}):
            with self.subTest(incompatible_key=changes):
                incompatible = provider(transport=StaticTransport({
                    ISSUER + "/.well-known/openid-configuration": discovery(
                        id_token_signing_alg_values_supported=["RS256", "HS256"]),
                    ISSUER + "/keys": jwks(**changes),
                }))
                with self.assertRaises(GatewayError):
                    incompatible.verify(issue(), NOW)

    def test_ed25519_signatures_are_verified_without_a_non_eddsa_digest(self) -> None:
        key = ed25519.Ed25519PrivateKey.generate()
        encoded = key.public_key().public_bytes(
            serialization.Encoding.Raw, serialization.PublicFormat.Raw,
        )
        transport = StaticTransport({
            ISSUER + "/.well-known/openid-configuration": discovery(
                id_token_signing_alg_values_supported=["EdDSA"]),
            ISSUER + "/keys": {"keys": [{
                "kty": "OKP", "kid": "ed25519", "use": "sig", "alg": "EdDSA",
                "key_ops": ["verify"], "crv": "Ed25519",
                "x": base64.urlsafe_b64encode(encoded).rstrip(b"=").decode(),
            }]},
        })
        p = provider(transport=transport)
        signing_input = compact({"alg": "EdDSA", "kid": "ed25519"}) + "." + compact({
            "iss": ISSUER, "sub": "ed-user", "aud": "dirgha-control-plane",
            "scope": "dag.read", "iat": NOW, "exp": NOW + 60, "jti": "ed-token",
        })
        signature = key.sign(signing_input.encode())
        token = signing_input + "." + base64.urlsafe_b64encode(signature).rstrip(b"=").decode()
        self.assertEqual(p.verify(token, NOW).subject, "ed-user")
        with self.assertRaises(GatewayError):
            p.verify(token[:-2] + "AA", NOW)

    def test_unknown_key_refreshes_are_bounded_and_coalesced(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        transport = StaticTransport({
            ISSUER + "/.well-known/openid-configuration": discovery(),
            ISSUER + "/keys": jwks(),
        })
        p = provider(transport=transport, monotonic=lambda: 1.0)
        self.assertEqual(p.verify(issue(), NOW).subject, "alice")

        def rejected_bogus_key(index: int) -> int:
            token = issue(header_changes={"kid": f"bogus-{index}"}, exp=NOW - 1)
            with self.assertRaises(GatewayError) as caught:
                p.verify(token, NOW)
            return caught.exception.status

        # 64 distinct unauthenticated IDs cannot cause 64 metadata refreshes.
        with ThreadPoolExecutor(max_workers=16) as executor:
            self.assertEqual(set(executor.map(rejected_bogus_key, range(64))), {401})
        # Initial metadata/JWKS are the first two responses. At most one
        # unknown-kid discovery/JWKS pair may be shared by all 64 callers.
        self.assertLessEqual(len(transport.requests), 4)
        self.assertLessEqual(len(p._unknown_kids), 256)

    def test_https_transport_refuses_redirects_and_final_url_substitution(self) -> None:
        from http.server import BaseHTTPRequestHandler, HTTPServer
        from threading import Thread

        class Redirect(BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                self.send_response(302)
                self.send_header("Location", "http://attacker.invalid/jwks")
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                pass

        server = HTTPServer(("127.0.0.1", 0), Redirect)
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            transport = HttpsJsonTransport(allow_loopback=True)
            url = f"http://127.0.0.1:{server.server_port}/keys"
            with self.assertRaises(OSError):
                transport.get(url, 2.0)

            class Response:
                headers: dict[str, str] = {}

                def __enter__(self) -> Response:
                    return self

                def __exit__(self, *args: object) -> None:
                    return None

                def geturl(self) -> str:
                    return "https://attacker.invalid/jwks"

            class Opener:
                def open(self, request: object, *, timeout: float) -> Response:
                    return Response()

            cast(Any, transport)._opener = Opener()
            with self.assertRaises(OSError):
                transport.get(ISSUER + "/keys", 2.0)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=2.0)

    def test_numeric_dates_do_not_overflow_into_a_503(self) -> None:
        for changes in ({"iat": 10**400}, {"nbf": 10**400}, {"iat": 1.5}):
            with self.subTest(changes=changes):
                self.assertEqual(call(gateway(), request(issue(**changes)))[0], 401)

    def test_production_and_jwks_trust_origins_are_explicit(self) -> None:
        loopback_provider = provider(
            issuer="http://127.0.0.1:8080", allow_insecure_loopback=True,
        )
        with self.assertRaises(ValueError):
            OidcAuthenticator([loopback_provider])

        for origin in ("https://127.0.0.1/internal-admin", "https://untrusted.example/keys"):
            transport = StaticTransport({
                ISSUER + "/.well-known/openid-configuration": discovery(jwks_uri=origin),
                origin: jwks(),
            })
            p = provider(transport=transport)
            with self.assertRaises(GatewayError):
                p.verify(issue(), NOW)
            self.assertNotIn(origin, transport.requests)
        pinned = provider(
            transport=StaticTransport({
                ISSUER + "/.well-known/openid-configuration": discovery(
                    jwks_uri="https://keys.example/jwks"),
                "https://keys.example/jwks": jwks(),
            }),
            allowed_jwks_origins=frozenset({"https://keys.example"}),
        )
        self.assertEqual(pinned.verify(issue(), NOW).subject, "alice")

    def test_repository_route_placeholder_and_header_must_agree(self) -> None:
        routed = gateway(routes=[Route(
            "POST", "/v1/tenants/{tenant_id}/repositories/{repository_id}", "read",
        )])
        path = "/v1/tenants/tenant-a/repositories/dirgha-ai/repo"
        self.assertEqual(call(routed, request(issue()), path=path)[0], 200)
        mismatched = request(issue(), repository="another-org/repository")
        self.assertEqual(call(routed, mismatched, path=path)[0], 400)

    def test_service_identity_is_distinct_and_requires_client_id_and_scopes(self) -> None:
        p = provider(principal_kind="service", required_scopes=frozenset({"dag.claim"}))
        token = issue(sub="build-17", client_id="build-17", scope="dag.claim")
        principal = p.verify(token, NOW)
        self.assertEqual((principal.kind, principal.client_id), ("service", "build-17"))

        claims: dict[str, Any]
        for claims in (
            {"sub": "builder", "client_id": "different-client", "scope": "dag.claim"},
            {"sub": "builder", "client_id": "builder", "scope": "dag.claim", "nonce": "interactive-login"},
        ):
            with self.subTest(claims=claims):
                with self.assertRaises(GatewayError):
                    p.verify(issue(**cast("dict[str, Any]", claims)), NOW)

    def test_service_and_user_subjects_do_not_share_a_binding(self) -> None:
        directory = InMemoryBindingDirectory({
            (ISSUER, "service", "alice"): binding(),
            (ISSUER, "user", "another"): binding(),
        })
        service_gateway = IdentityGateway(
            profile="oidc",
            authenticator=OidcAuthenticator([
                provider(principal_kind="service", required_scopes=frozenset({"dag.read"}))
            ]),
            directory=directory,
            policy=RolePolicy({"read": frozenset({"operator"})}),
            routes=[Route("POST", "/v1/boards:query", "read")],
            now=lambda: NOW,
        )
        self.assertEqual(call(service_gateway, request(issue(client_id="alice")))[0], 200)
        self.assertEqual(call(gateway(directory=directory), request(issue()))[0], 403)
        self.assertEqual(call(service_gateway, request(issue(client_id="different")))[0], 401)

    def test_jwks_rotation_refreshes_pinned_keys_and_algorithms(self) -> None:
        transport = StaticTransport({
            ISSUER + "/.well-known/openid-configuration": discovery(),
            ISSUER + "/keys": jwks(),
        })
        clock: list[float] = [0.0]
        p = provider(transport=transport, monotonic=lambda: clock[0])
        self.assertEqual(p.verify(issue(), NOW).subject, "alice")
        # A known, already-cached key remains valid until the discovery TTL.
        transport.documents[ISSUER + "/keys"] = jwks(kid="old")
        self.assertEqual(p.verify(issue(), NOW).subject, "alice")
        parts = issue().split(".")
        unknown_key_token = compact({"alg": "RS256", "kid": "unknown"}) + "." + parts[1] + "." + parts[2]
        with self.assertRaises(GatewayError):
            p.verify(unknown_key_token, NOW)
        # Pinning a different algorithm set must not evict a currently valid
        # cached key, even though a later refresh may replace both policies.
        transport.documents[ISSUER + "/.well-known/openid-configuration"] = discovery(
            id_token_signing_alg_values_supported=["PS256"],
        )
        transport.documents[ISSUER + "/keys"] = jwks(kid="next", alg="PS256")
        signed = compact({"alg": "PS256", "kid": "next", "typ": "at+jwt"}) + "." + compact({
            "iss": ISSUER, "sub": "rotation", "aud": "dirgha-control-plane",
            "scope": "dag.read", "iat": NOW, "exp": NOW + 60, "jti": "rotated",
        })
        signature = KEY.sign(signed.encode(), padding.PSS(
            mgf=padding.MGF1(hashes.SHA256()), salt_length=32,
        ), hashes.SHA256())
        token = signed + "." + base64.urlsafe_b64encode(signature).rstrip(b"=").decode()
        clock[0] += 46.0  # Allow a new kid to trigger a pinned JWKS refresh.
        self.assertEqual(p.verify(token, NOW).subject, "rotation")
        self.assertGreater(transport.requests.count(ISSUER + "/keys"), 1)

    def test_discovery_is_pinned_and_unavailable_metadata_fails_closed(self) -> None:
        tests = [
            (discovery(issuer="https://evil.example"), "invalid_token"),
            (discovery(jwks_uri="http://192.0.2.1/keys"), "invalid_token"),
            (discovery(id_token_signing_alg_values_supported=["none"]), "invalid_token"),
            (discovery(id_token_signing_alg_values_supported=["RS256", 1]), "invalid_token"),
            ({"jwks_uri": ISSUER + "/keys"}, "invalid_token"),
        ]
        for metadata, _code in tests:
            p = provider(transport=StaticTransport({
                ISSUER + "/.well-known/openid-configuration": metadata,
                ISSUER + "/keys": jwks(),
            }))
            with self.assertRaises(GatewayError):
                p.verify(issue(), NOW)
        p = provider(transport=StaticTransport({}))
        with self.assertRaises(GatewayError) as caught:
            p.verify(issue(), NOW)
        self.assertEqual(caught.exception.status, 503)
        self.assertNotIn("error", repr({"token": issue()}))

    def test_binding_graph_is_exact_and_current_not_claim_derived(self) -> None:
        d = InMemoryBindingDirectory({
            (ISSUER, "user", "alice"): binding(),
            (ISSUER, "user", "alice", "tenant-b"): binding(tenant_id="tenant-b"),
        })
        with self.assertRaises(ValueError):
            binding(tenant_id="tenant/evil")
        for changes in (
            {"tenant_id": "tenant-b", "organization_id": "org.evil"},
            {"root_dag_id": "some-other-root"},
            {"repository_id": "attacker/repo"},
            {"organization_id": "org.evil"},
        ):
            with self.subTest(changes=changes):
                attacked = request(issue())
                attacked.update(changes)
                status, body = call(gateway(directory=d), attacked)
                self.assertEqual(status, 403)
                self.assertNotIn("identity", body)

    def test_in_memory_rejects_conflicting_roots_for_one_principal_tenant(self) -> None:
        with self.assertRaises(ValueError):
            InMemoryBindingDirectory({
                (ISSUER, "user", "alice"): binding(),
                (ISSUER, "user", "alice", "tenant-a"): binding(root_dag_id="dag.root-002"),
            })

    def test_durable_revocation_and_missing_binding_are_enforced_on_every_request(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "bindings.db")
            d = SqliteBindingDirectory(path)
            d.put("https://id.example.com", "user", "alice", binding())
            self.assertEqual(call(gateway(directory=d), request(issue()))[0], 200)
            d.revoke("https://id.example.com", "user", "alice", revoked_at=NOW)
            status, body = call(gateway(directory=d), request(issue()))
            self.assertEqual(status, 403)
            self.assertNotIn("identity", body)
            with closing(sqlite3.connect(path)) as conn:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM identity_bindings").fetchone()[0], 1)

    def test_sqlite_replaces_an_existing_binding_at_the_capacity_limit(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "bindings.db")
            directory = SqliteBindingDirectory(path)
            with closing(sqlite3.connect(path)) as conn:
                conn.executemany("""
                    INSERT INTO identity_bindings
                        (issuer,kind,subject,organization_id,tenant_id,root_dag_id,repository_id,role,revoked_at)
                    VALUES (?,?,?,?,?,?,?,?,?)
                """, (
                    (ISSUER, "user", "alice", "org.example", f"tenant-{index}", "dag.root-001",
                     "dirgha-ai/repo", "operator", NOW if index == 0 else None)
                    for index in range(MAX_BINDINGS)
                ))
                conn.commit()
            directory.put(ISSUER, "user", "alice", binding(tenant_id="tenant-0", role="viewer"))
            with closing(sqlite3.connect(path)) as conn:
                updated = conn.execute("""
                    SELECT role, revoked_at FROM identity_bindings
                    WHERE issuer=? AND kind=? AND subject=? AND tenant_id=? AND root_dag_id=?
                """, (ISSUER, "user", "alice", "tenant-0", "dag.root-001")).fetchone()
                self.assertEqual(tuple(updated), ("viewer", None))
            with self.assertRaises(ValueError):
                directory.put(ISSUER, "user", "alice", binding(tenant_id="tenant-overflow"))
            with closing(sqlite3.connect(path)) as conn:
                count = conn.execute("SELECT COUNT(*) FROM identity_bindings").fetchone()[0]
                self.assertEqual(count, MAX_BINDINGS)

    def test_no_claim_or_request_can_choose_the_role_or_organization(self) -> None:
        d = InMemoryBindingDirectory({})  # Exact subject, no claim-tenant fallback.
        cases = [
            issue(sub="tenant-a"),
            issue(sub="alice", tenant="tenant-a", org="org.example", role="admin", groups=["admin"]),
            issue(sub="alice", tenant_id="tenant-a", root_dag_id="dag.root-001", roles=["admin"]),
        ]
        for token in cases:
            status, body = call(gateway(directory=d), request(token))
            self.assertEqual(status, 403)
            self.assertNotIn("identity", body)
        unregistered = request(issue(), org="org.other")
        self.assertEqual(call(gateway(), unregistered)[0], 403)
        self.assertEqual(call(gateway(), request(issue().replace(".", "Bearer ")))[0], 401)

    def test_role_schema_for_request_and_denies_unknown_or_unbound_commands(self) -> None:
        g = gateway(rules={"write": frozenset({"maintainer"})})
        self.assertEqual(call(g, request(issue()))[0], 403)
        schema = g.role_schema_for_request(request(issue(), root="does-not-exist"))
        self.assertEqual(schema, [])
        with self.assertRaises(ValueError):
            RolePolicy({"read": frozenset(), "*": frozenset({"admin"})})
        with self.assertRaises(GatewayError):
            g.authorize("read", request(issue()))
        no_routes = IdentityGateway(
            profile="oidc", authenticator=OidcAuthenticator([provider()]),
            directory=InMemoryBindingDirectory({}), policy=RolePolicy({"read": frozenset({"operator"})}),
            routes=[], now=lambda: NOW,
        )
        self.assertEqual(call(no_routes, request(issue()))[0], 404)
        with self.assertRaises(ValueError):
            Route("POST", "/v1/unknown/{path}", "read")

    def test_in_memory_principal_keys_cannot_collide_through_delimiters(self) -> None:
        directory = InMemoryBindingDirectory({
            (ISSUER, "user", "alice", "tenant-a"): binding(),
        })
        self.assertEqual(call(gateway(directory=directory), request(issue()))[0], 200)
        separated = InMemoryBindingDirectory({
            (ISSUER, "user", "alice|with-separator", "tenant.b"): binding(tenant_id="tenant.b"),
        })
        successful = request(issue(sub="alice|with-separator"), tenant="tenant.b")
        self.assertEqual(call(gateway(directory=separated), successful)[0], 200)
        self.assertEqual(call(gateway(directory=separated), request(
            issue(sub="alice|with-separator"), tenant="tenant.a"
        ))[0], 403)
        self.assertEqual(call(gateway(directory=directory), request(
            issue(sub="alice|tenant-a")))[0], 403)

    def test_durable_denials_do_not_reach_protected_application(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            path = str(Path(tmp) / "bindings.db")
            directory = SqliteBindingDirectory(path)
            directory.put("https://id.example.com", "user", "alice", binding())
            calls: list[str] = []

            def application(environ: dict[str, object], start_response: Any) -> list[bytes]:
                authority = cast(AuthorizedRequest, environ["dirgha.authority"])
                self.assertIsNone(environ.get("HTTP_AUTHORIZATION"))
                calls.append(authority.principal.canonical_id + "|" + authority.binding.root_dag_id)
                body = json.dumps({"identity": authority.principal.canonical_id}).encode()
                start_response("200 OK", [("Content-Type", "application/json")])
                return [body]

            g = IdentityGateway(
                profile="oidc", authenticator=OidcAuthenticator([provider()]),
                directory=directory, policy=RolePolicy({"read": frozenset({"operator"})}),
                routes=[Route("POST", "/v1/boards:query", "read")],
                now=lambda: NOW, application=application,
            )
            self.assertEqual(call(g, request(issue()))[0], 200)
            self.assertEqual(calls, ["user:https://id.example.com:alice|dag.root-001"])
            for bad in (request("invalid-token"), request(issue(), org="org.other")):
                self.assertIn(call(g, bad)[0], (401, 403))
            directory.revoke("https://id.example.com", "user", "alice", revoked_at=NOW)
            self.assertEqual(call(g, request(issue()))[0], 403)
            self.assertEqual(len(calls), 1, "Every rejection skipped the real protected WSGI callback")

    def test_authenticated_application_errors_propagate_to_the_wsgi_host(self) -> None:
        def broken_application(environ: dict[str, object], start_response: Any) -> list[bytes]:
            self.assertIn("dirgha.authority", environ)
            raise KeyError("deliberately failed host")

        authenticated_gateway = gateway()
        authenticated_gateway.application = broken_application
        with self.assertRaises(KeyError) as caught:
            call(authenticated_gateway, request(issue()))
        self.assertEqual(str(caught.exception.args[0]), "deliberately failed host")

    def test_application_iterables_remain_lazy_and_receive_wsgi_close(self) -> None:
        events: list[str] = []

        class Stream:
            def __iter__(self) -> Iterator[bytes]:
                events.append("iterate")
                yield b'{"streamed":'
                events.append("advance")
                yield b"true}"

            def close(self) -> None:
                events.append("close")

        stream = Stream()

        def application(environ: dict[str, object], start_response: Any) -> Iterable[bytes]:
            events.append("application")
            start_response("200 OK", [("Content-Type", "application/json")])
            return stream

        authenticated_gateway = gateway(application=application)
        values = request(issue())
        environ: dict[str, object] = {}
        setup_testing_defaults(environ)
        environ.update({
            "REQUEST_METHOD": "POST",
            "PATH_INFO": "/v1/boards:query",
            "HTTP_AUTHORIZATION": "Bearer " + values["credential"],
            **{"HTTP_DIRGHA_" + key.upper(): value for key, value in values.items() if key != "credential"},
        })
        captured: list[str] = []
        response = authenticated_gateway(environ, lambda status, headers: captured.append(status))
        self.assertEqual(events, ["application"])
        self.assertEqual(b"".join(response), b'{"streamed":true}')
        close = getattr(response, "close", None)
        self.assertIsNotNone(close)
        if close is None:
            self.fail("Gateway discarded the host iterable's close hook")
        close()
        self.assertEqual(events, ["application", "iterate", "advance", "close"])
        self.assertEqual(captured, ["200 OK"])

        events.clear()
        self.assertEqual(call(authenticated_gateway, values), (200, {"streamed": True}))
        self.assertEqual(events, ["application", "iterate", "advance", "close"])

    def test_loopback_bearer_is_opt_in_and_never_a_production_fallback(self) -> None:
        auth = LocalBearerAuthenticator("0123456789abcdef0123456789abcdef")
        subject = auth.authenticate("0123456789abcdef0123456789abcdef", NOW)
        self.assertEqual(subject.subject, "local:operator")
        local = IdentityGateway(
            profile="local",
            authenticator=auth,
            directory=InMemoryBindingDirectory({
                ("local-loopback", "user", "local:operator"): binding(role="admin"),
            }),
            policy=RolePolicy({"admin": frozenset({"admin"})}),
            routes=[Route("POST", "/v1/admin", "admin")],
            now=lambda: NOW,
        )
        headers = request("0123456789abcdef0123456789abcdef")
        self.assertEqual(call(local, headers, remote_addr="127.0.0.1", path="/v1/admin")[0], 200)
        for addr in ("192.0.2.1", "::ffff:127.0.0.1", "localhost", "", "127.0.0.1:8080"):
            with self.subTest(addr=addr):
                self.assertEqual(call(local, headers, remote_addr=addr, path="/v1/admin")[0], 401)
        self.assertEqual(call(local, headers, path="/v1/admin")[0], 401)
        for token in ("é" * 32, "\udcff" + "a" * 31):
            with self.subTest(non_ascii_token=repr(token)):
                self.assertEqual(call(local, request(token), remote_addr="127.0.0.1", path="/v1/admin")[0], 401)
        # Oidc gateway has no local-bearer path even if the guessed secret works.
        self.assertEqual(call(gateway(), headers)[0], 401)
        with self.assertRaises(ValueError):
            LocalBearerAuthenticator("short-secret")
        arguments = {
            "directory": InMemoryBindingDirectory({}),
            "policy": RolePolicy({"read": frozenset({"operator"})}),
            "routes": [Route("POST", "/v1/boards:query", "read")],
            "now": lambda: NOW,
        }
        with self.assertRaises(ValueError):
            IdentityGateway(profile="oidc", authenticator=auth, **cast(Any, arguments))
        with self.assertRaises(ValueError):
            IdentityGateway(profile="local", authenticator=OidcAuthenticator([provider()]), **cast(Any, arguments))

    def test_token_parsing_rejects_malformed_encodings_and_hostile_headers(self) -> None:
        bad = issue()
        header, payload, signature = bad.split(".")
        for token in (
            bad + ".extra", "not-a-token", header + "..", header + "." + payload + "!",
            base64.urlsafe_b64encode(b'{"alg":"none","kid":"current"}').decode().rstrip("=") + "." + payload + "." + signature,
            base64.urlsafe_b64encode(b'{"alg":"RS256","kid":"current","crit":["b64"]}').decode().rstrip("=") + "." + payload + "." + signature,
            base64.urlsafe_b64encode(b'{"alg":"RS256","jku":"https://evil","kid":"current"}').decode().rstrip("=") + "." + payload + "." + signature,
            '"' + header + '"' + "." + payload + "." + signature,
        ):
            with self.subTest(token=token[:35]):
                self.assertEqual(call(gateway(), request(token))[0], 401)
        oversized = header + "." + ("A" * 17_000) + "." + signature
        self.assertEqual(call(gateway(), request(oversized))[0], 401)

    def test_service_proofs_do_not_acquire_a_human_subject_binding(self) -> None:
        workload = issue(client_id="alice")
        calls: list[str] = []

        def application(environ: dict[str, object], start_response: object) -> list[bytes]:
            authority = cast(AuthorizedRequest, environ["dirgha.authority"])
            calls.append(authority.principal.canonical_id)
            return [b'{}']

        self.assertEqual(call(gateway(application=application), request(workload))[0], 401)
        self.assertEqual(calls, [])
        service = IdentityGateway(
            profile="oidc",
            authenticator=OidcAuthenticator([
                provider(principal_kind="service", required_scopes=frozenset({"dag.read"}))
            ]),
            directory=InMemoryBindingDirectory({(ISSUER, "service", "alice"): binding()}),
            policy=RolePolicy({"read": frozenset({"operator"})}),
            routes=[Route("POST", "/v1/boards:query", "read")],
            now=lambda: NOW,
        )
        self.assertEqual(call(service, request(workload))[0], 200)

    def test_expiry_boundaries_and_future_iat_nbf(self) -> None:
        for changes in (
            {"iat": NOW + 61}, {"nbf": NOW + 61}, {"exp": None}, {"sub": ""},
            {"aud": ["dirgha-control-plane", "other"], "azp": "wrong"},
        ):
            self.assertEqual(call(gateway(), request(issue(**changes)))[0], 401)
        self.assertEqual(call(gateway(), request(issue(iat=NOW - 301, exp=NOW - 59)))[0], 200)
        with self.assertRaises(ValueError):
            provider(clock_skew_seconds=301)


if __name__ == "__main__":
    unittest.main()
