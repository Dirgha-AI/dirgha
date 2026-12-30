"""Authentication and authorization boundary for the Dirgha control-plane gateway.

The package does not implement DAG storage.  It authenticates callers and resolves
an authoritative binding before handing a request to the host control-plane.
Local bearer authentication is a separate, explicitly loopback-only profile.
"""

from .errors import GatewayError
from .identity import LocalBearerAuthenticator, OidcAuthenticator
from .model import Principal, Profile
from .oidc import OidcProvider, StaticTransport
from .role_policy import RolePolicy
from .tenant import (
    BindingDirectory,
    InMemoryBindingDirectory,
    RequestContext,
    RoleBinding,
    SqliteBindingDirectory,
)
from .wsgi import IdentityGateway, Route

__all__ = [
    "BindingDirectory",
    "GatewayError",
    "IdentityGateway",
    "InMemoryBindingDirectory",
    "LocalBearerAuthenticator",
    "OidcAuthenticator",
    "OidcProvider",
    "Principal",
    "Profile",
    "RequestContext",
    "RoleBinding",
    "RolePolicy",
    "Route",
    "SqliteBindingDirectory",
    "StaticTransport",
]
