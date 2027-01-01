"""Synchronous Python host adapter; authentication is a precondition to dispatch."""
from __future__ import annotations

import ipaddress
import json
import re
from collections.abc import Callable, Iterable, Mapping
from dataclasses import dataclass
from typing import TypeAlias
from wsgiref.util import setup_testing_defaults

from .errors import GatewayError, identity_unavailable, invalid_token
from .identity import Authenticator, LocalBearerAuthenticator
from .model import Principal, Profile
from .role_policy import RolePolicy
from .tenant import BindingDirectory, RequestContext, RoleBinding


StartResponse: TypeAlias = Callable[..., object]
WsgiApplication: TypeAlias = Callable[[dict[str, object], StartResponse], Iterable[bytes]]


@dataclass(frozen=True)
class AuthorizedRequest:
    """A host-forwardable value. It contains no raw token or untrusted headers."""

    action: str
    principal: Principal
    binding: RoleBinding


@dataclass(frozen=True)
class Route:
    method: str
    path: str
    action: str

    def __post_init__(self) -> None:
        if self.method not in ("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"):
            raise ValueError("Unknown or unsafe implicit method dispatch")
        if not self.path.startswith("/") or len(self.path) > 1024:
            raise ValueError("Route path must be absolute and bounded")
        names = re.findall(r"\{([^{}]*)\}", self.path)
        if re.sub(r"\{[^{}]*\}", "", self.path).count("{") + re.sub(r"\{[^{}]*\}", "", self.path).count("}") != 0:
            raise ValueError("Malformed route selector")
        if len(names) != len(set(names)) or any(name not in (
            "organization_id", "tenant_id", "root_dag_id", "repository_id"
        ) for name in names):
            raise ValueError("Only canonical organization/tenant/root/repository path selectors are accepted")

    def match(self, method: str, path: str) -> dict[str, str] | None:
        if self.method != method or self.path == path:
            return {} if self.method == method and self.path == path else None
        pattern_parts: list[str] = []
        cursor, names = 0, re.findall(r"\{([^{}]*)\}", self.path)
        for name in names:
            index = self.path.index("{" + name + "}", cursor)
            pattern_parts.append(re.escape(self.path[cursor:index]))
            pattern_parts.append(r"([^/]+/[^/]+)" if name == "repository_id" else r"([^/]+)")
            cursor = index + len(name) + 2
        pattern_parts.append(re.escape(self.path[cursor:]))
        matched = re.fullmatch("".join(pattern_parts), path)
        if matched is None:
            return None
        # No duplicate selectors, so each untrusted parameter has one meaning.
        return dict(zip(names, matched.groups(), strict=True))


def _headers(environ: Mapping[str, object]) -> tuple[str, dict[str, str]]:
    raw = environ.get("HTTP_AUTHORIZATION")
    if not isinstance(raw, str) or not raw.startswith("Bearer ") or raw.count(" ") != 1:
        raise invalid_token()
    token = raw[7:]
    if not token:
        raise invalid_token()
    mapping = {
        "HTTP_DIRGHA_ORGANIZATION_ID": "organization_id",
        "HTTP_DIRGHA_TENANT_ID": "tenant_id",
        "HTTP_DIRGHA_ROOT_DAG_ID": "root_dag_id",
        "HTTP_DIRGHA_REPOSITORY_ID": "repository_id",
    }
    selectors: dict[str, str] = {}
    for header, key in mapping.items():
        value = environ.get(header)
        if not isinstance(value, str) or not value or value != value.strip() or len(value) > 256:
            raise GatewayError(400, "invalid_context", "Tenant selectors use the required bounded X-Dirgha headers")
        selectors[key] = value
    return token, selectors


class IdentityGateway:
    """The application boundary consumed by the Python control-plane host.

    ``__call__`` is WSGI. ``authorize`` is the typed equivalent for hosts that
    already decoded an HTTP request. Neither API performs database commands:
    the host supplies its selective request policy and protected application.
    """

    def __init__(
        self,
        *,
        profile: Profile,
        authenticator: Authenticator,
        directory: BindingDirectory,
        policy: RolePolicy | None,
        routes: Iterable[Route],
        now: Callable[[], int],
        application: WsgiApplication | None = None,
    ) -> None:
        if profile not in ("local", "oidc"):
            raise ValueError("Gateway profile must be local or oidc")
        if (profile == "local") != isinstance(authenticator, LocalBearerAuthenticator):
            raise ValueError("Local bearer and remote OIDC profiles cannot be mixed")
        if policy is None:
            raise ValueError("A RolePolicy is mandatory; no implicit accept-all policy exists")
        self.profile = profile
        self.authenticator = authenticator
        self.directory = directory
        self.policy = policy
        self.routes = tuple(routes)
        if any(not isinstance(route, Route) for route in self.routes):
            raise TypeError("Every route must explicitly declare its method, path and action")
        self.now = now
        self.application = application

    def _context(
        self,
        values: Mapping[str, str],
        parameters: Mapping[str, str] | None = None,
    ) -> RequestContext:
        selectors = dict(values)
        selectors.pop("credential", None)
        if parameters is not None:
            for key, value in parameters.items():
                if key in selectors and selectors[key] != value:
                    raise GatewayError(400, "context_mismatch", "The path and header select different resources")
                selectors[key] = value
        try:
            return RequestContext(**selectors)
        except ValueError as exc:
            raise GatewayError(400, "invalid_context", "The requested tenant/root/repository identifier is invalid") from exc
        except TypeError as exc:
            raise GatewayError(400, "invalid_context", "All four tenant selectors are required") from exc

    def _resolve(self, action: str, principal: Principal, context: RequestContext) -> AuthorizedRequest:
        binding = self.directory.resolve(principal, context, self.now())
        self.policy.require(action, binding)
        return AuthorizedRequest(action, principal, binding)

    def authorize(
        self,
        action: str,
        values: Mapping[str, str],
        *,
        parameters: Mapping[str, str] | None = None,
        remote_addr: str | None = None,
    ) -> AuthorizedRequest:
        """Verify and bind one typed call. ``credential`` is used only here."""
        if self.profile == "local":
            try:
                peer = ipaddress.ip_address(remote_addr or "")
                is_loopback = (
                    isinstance(peer, ipaddress.IPv4Address) and peer in ipaddress.ip_network("127.0.0.0/8")
                ) or (isinstance(peer, ipaddress.IPv6Address) and peer == ipaddress.ip_address("::1"))
            except ValueError:
                is_loopback = False
            if not is_loopback:
                raise invalid_token("Local bearer authentication is restricted to literal loopback peers")
        elif remote_addr is not None:
            # Do not accidentally use REMOTE_ADDR as identity in OIDC profile:
            # loopback only affects the separate LocalBearerAuthenticator.
            pass
        credential = values.get("credential")
        if not isinstance(credential, str):
            raise invalid_token()
        principal = self.authenticator.authenticate(credential, self.now())
        return self._resolve(action, principal, self._context(values, parameters))

    def role_schema_for_request(self, values: Mapping[str, str]) -> list[str]:
        """Read-only helper for route chooser UIs, not an authorization decision."""
        try:
            credential = values.get("credential")
            if not isinstance(credential, str):
                return []
            principal = self.authenticator.authenticate(credential, self.now())
            route = next((r for r in self.routes if r.path.endswith(":query")), None)
            if route is None:
                return []
            authorized = self._resolve(route.action, principal, self._context(values))
            return list(self.policy.role_schema(authorized.action))
        except GatewayError:
            return []

    def __call__(self, environ: dict[str, object], start_response: Callable[..., object]) -> Iterable[bytes]:
        status = "500 Internal Server Error"
        body = {"error": "gateway_internal_error"}
        host_dispatch = False
        try:
            path = environ.get("PATH_INFO")
            method = environ.get("REQUEST_METHOD")
            if not isinstance(path, str) or not isinstance(method, str):
                raise GatewayError(400, "bad_request", "A method and path are required")
            matched = [(route, route.match(method, path)) for route in self.routes]
            matched = [(route, params) for route, params in matched if params is not None]
            if not matched:
                raise GatewayError(404, "not_found", "No explicitly authorized route matches")
            if len(matched) != 1:
                raise GatewayError(500, "ambiguous_route", "Routes may not overlap")
            route, params = matched[0]
            token, selectors = _headers(environ)
            remote_addr = environ.get("REMOTE_ADDR")
            authorized = self.authorize(route.action, {"credential": token, **selectors}, parameters=params,
                                         remote_addr=remote_addr if isinstance(remote_addr, str) else None)
            if self.application is not None:
                # Remove all inbound identity-bearing headers. The host must
                # use this typed, verified context, never a spoofable header.
                for key in tuple(environ):
                    if key == "HTTP_AUTHORIZATION" or key.startswith("HTTP_DIRGHA_"):
                        del environ[key]
                environ["dirgha.authority"] = authorized
                host_dispatch = True
            # An application-less adapter exposes what its authorization would
            # return, for deterministic deployments' readiness inspection only.
            # Real DAG commands must supply an application above.
            result = {
                "identity": authorized.principal.canonical_id,
                "organization_id": authorized.binding.organization_id,
                "tenant_id": authorized.binding.tenant_id,
                "root_dag_id": authorized.binding.root_dag_id,
                "repository_id": authorized.binding.repository_id,
                "role": authorized.binding.role,
                "action": authorized.action,
                "identity_kind": authorized.principal.kind,
            }
            status, body = "200 OK", result
        except GatewayError as exc:
            status = f"{exc.status} " + {400: "Bad Request", 401: "Unauthorized", 403: "Forbidden", 404: "Not Found", 503: "Service Unavailable"}.get(exc.status, "Error")
            body = {"error": exc.code}
        except Exception:
            # Unexpected identity-directory or authentication-plugin errors do
            # not let the call fall through to an anonymous/default profile.
            status, body = "503 Service Unavailable", {"error": "identity_unavailable"}
        if host_dispatch and self.application is not None:
            # Called only after authorization succeeded. Host errors propagate
            # to the WSGI server, never into the authentication error handler.
            # Preserve the host iterable: streaming and its close() hook belong
            # to the WSGI server, not to an eager authentication middleware.
            return self.application(environ, start_response)
        response = json.dumps(body, sort_keys=True, separators=(",", ":")).encode()
        headers = [("Content-Type", "application/json"), ("Content-Length", str(len(response))), ("Cache-Control", "no-store")]
        if status.startswith("401"):
            headers.append(("WWW-Authenticate", 'Bearer realm="dirgha"'))
        start_response(status, headers)
        return [response]


def call(gateway: IdentityGateway, values: Mapping[str, str], *, remote_addr: str | None = None,
         path: str = "/v1/boards:query", method: str = "POST") -> tuple[int, dict[str, object]]:
    """Use the documented WSGI API in-process, producing a reproducible response."""
    environ: dict[str, object] = {}
    setup_testing_defaults(environ)
    environ["REQUEST_METHOD"] = method
    environ["PATH_INFO"] = path
    environ["HTTP_AUTHORIZATION"] = "Bearer " + str(values.get("credential", ""))
    for key in ("organization_id", "tenant_id", "root_dag_id", "repository_id"):
        value = values.get(key, "")
        environ["HTTP_DIRGHA_" + key.upper()] = value
    if remote_addr is not None:
        environ["REMOTE_ADDR"] = remote_addr
    else:
        environ.pop("REMOTE_ADDR", None)
    captured: list[tuple[str, object]] = []

    def start(status: str, headers: object) -> None:
        captured.append((status, headers))

    response = gateway(environ, start)
    try:
        raw = b"".join(response)
    finally:
        close = getattr(response, "close", None)
        if callable(close):
            close()
    return int(captured[0][0].split()[0]), json.loads(raw)
