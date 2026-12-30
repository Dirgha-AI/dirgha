"""Dirgha-owned desktop RPC handlers.

Every method the desktop app-server serves is dispatched here: parameter
validation, error mapping and view rendering live in this package, and the
vendored core services (``app_server._upstream.core``) are called as the
state/execution engine. The pinned upstream app-server dispatcher is no
longer on the method path.
"""

from .handlers import RUNTIME_METHODS, RpcHandlers
from .params import InvalidParams, Params

__all__ = ["InvalidParams", "Params", "RUNTIME_METHODS", "RpcHandlers"]
