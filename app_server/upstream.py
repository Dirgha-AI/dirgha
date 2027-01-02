"""Bridge to the pinned upstream app-server implementation.

The upstream runtime is imported lazily so local app-server tests and tools do
not need the optional Python runtime dependencies. Production stdio serving
uses the upstream peer, preserving its notifications, retry policy, and error
model.

State lives in the resolved state directory (``app_server/state_dir.py``; for
example ``deepcode.sqlite3`` and ``deepcode-home`` under the per-user data
directory), and ``DEEPCODE_HOME`` is set before the upstream imports and restored on close.
The vendored terminal service includes a Windows ConPTY adapter; terminal
creation fails closed if that adapter or its dependency is unavailable.
"""

from __future__ import annotations

import os
from collections.abc import Callable
from pathlib import Path
from typing import Any

from .errors import RpcError

# Local Dirgha handlers that override or extend the upstream dispatcher.
# artifact/plugins/watchdog-style methods exist upstream too; the facade
# keeps the Dirgha store-backed implementation so existing desktop proofs,
# checkpoints, artifact versioning, and the local workflow runner keep
# working while every other declared method dispatches upstream.
LOCAL_METHODS: tuple[str, ...] = (
    "artifact/list",
    "artifact/read",
    "browser/proof/list",
    "browser/proof/read",
    "plugins/list",
    "plugins/add",
    "plugins/set-enabled",
    "plugins/remove",
    "checkpoint/list",
    "checkpoint/read",
    "checkpoint/restore",
    "checkpoint/delete",
    "editor/complete",
    "git/apply-hunk",
    "git/worktree/list",
    "git/branch/checkout",
    "git/branch/list",
    "git/pull-request/files",
    "git/pull-request/list",
    "savvy/status",
    "savvy/set-enabled",
    "savvy/setup",
    "telemetry/consent/get",
    "telemetry/consent/set",
    "workflow/start",
)


class UpstreamRuntime:
    """Own one pinned upstream application + host for a state directory.

    ``dispatch`` serves ``AppServer.handle_request`` on its own connection;
    ``connect`` serves stdio on a peer connection so upstream notifications,
    the request retry policy, timeouts, and stable error data are preserved.
    """

    def __init__(
        self,
        state_dir: Path,
        *,
        max_message_bytes: int | None = None,
        gate_checker: Any | None = None,
    ) -> None:
        self.state_dir = Path(state_dir).resolve()
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / "deepcode-home").mkdir(parents=True, exist_ok=True)
        try:
            from . import shared_provider_config

            shared_provider_config.migrate_legacy_provider_config(desktop_home=self.state_dir / "deepcode-home")
        except Exception:  # pragma: no cover - migration never blocks startup
            pass
        self.max_message_bytes = max_message_bytes
        self.gate_checker = gate_checker
        # Set before any upstream import: the pinned runtime reads
        # DEEPCODE_HOME when it resolves its home directory.
        self._previous_home = os.environ.get("DEEPCODE_HOME")
        os.environ["DEEPCODE_HOME"] = str(self.state_dir / "deepcode-home")
        self._application: Any = None
        self._session_store: Any = None
        self._host: Any = None
        self._connection: Any = None
        self._dispatcher: Any = None
        self._peer: Any = None
        self._closed = False

    def _load(self) -> None:
        if self._application is not None:
            return
        from app_server._upstream.app_server.connection import ConnectionState
        from app_server._upstream.app_server.dispatcher import Dispatcher
        from app_server._upstream.app_server.host import ServiceHost
        from app_server._upstream.core.application.application import DeepCodeApplication
        from app_server._upstream.core.sessions import SessionStore

        # get_default_store() is process-global and keyed to the first
        # DEEPCODE_HOME it sees. Always construct an explicit store so two
        # AppServer instances in one process cannot share sessions or indexes.
        session_store = SessionStore(self.state_dir / "deepcode-home" / "sessions")
        self._session_store = session_store
        try:
            self._application = DeepCodeApplication.open(
                self.state_dir / "deepcode.sqlite3",
                host_surface="dirgha-desktop",
                session_store=session_store,
                gate_checker=self.gate_checker,
            )
        except BaseException:
            self.close()
            raise
        host_kwargs = (
            {"max_message_bytes": self.max_message_bytes}
            if self.max_message_bytes is not None
            else {}
        )
        self._host = ServiceHost(self._application, **host_kwargs)
        self._connection = ConnectionState(self._application.broker)
        dispatcher_kwargs = (
            {"max_message_bytes": self.max_message_bytes}
            if self.max_message_bytes is not None
            else {}
        )
        self._dispatcher = Dispatcher(
            self._application,
            self._connection,
            service_info={"instanceId": "dirgha-desktop", "transport": "stdio"},
            **dispatcher_kwargs,
        )

    def dispatch(self, method: str, params: dict[str, Any]) -> Any:
        self._load()
        from app_server._upstream.app_server.protocol.models import Request

        try:
            return self._dispatcher.dispatch(
                Request(method=method, params=params, id=method, has_id=True)
            )
        except Exception as exc:  # mirror RpcPeer._failure for stable data
            from app_server._upstream.app_server.peer import RpcPeer

            upstream_error = RpcPeer._failure(exc)
            error_data = upstream_error.payload().get("data")
            raise RpcError(
                upstream_error.numeric_code, str(upstream_error), error_data
            ) from exc

    def connect(
        self,
        send: Callable[[bytes], None],
        local_dispatch: Callable[[str, dict[str, Any]], Any],
    ) -> Any:
        self._load()
        from app_server._upstream.app_server.dispatcher import Params

        def _handler(method_name: str):
            def handle(params: Any) -> Any:
                from app_server._upstream.app_server.errors import (
                    RpcError as UpstreamRpcError,
                )

                values = getattr(params, "values", params)
                try:
                    return local_dispatch(method_name, values)
                except RpcError as error:
                    # Local handlers raise the Dirgha RpcError; the peer only
                    # understands the upstream error type, so translate while
                    # preserving the numeric code, message, and error data.
                    raise UpstreamRpcError(
                        error.code,
                        str(error),
                        stable_code="LOCAL_ERROR",
                        data=dict(error.data) if error.data is not None else {},
                    ) from error

            return handle

        peer = self._host.connect(
            send,
            service_info={"instanceId": "dirgha-desktop", "transport": "stdio"},
        )
        # The 70 methods implemented in app_server/rpc/ are routed to the local
        # dispatcher too, so the pinned upstream app-server dispatcher no longer
        # serves any called desktop method (only the initialize/shutdown
        # lifecycle stays on it).
        from .rpc import RUNTIME_METHODS

        local_methods = tuple(LOCAL_METHODS) + tuple(sorted(RUNTIME_METHODS))
        for method in local_methods:
            peer.dispatcher._handlers[method] = _handler(method)
        self._peer = peer

        # Dirgha's local methods were available before the upstream handshake
        # existed. Keep that compatibility for local callers only; the
        # runtime-backed methods (app_server/rpc/) and every lifecycle method
        # still go through Dispatcher's initialized gate.
        upstream_dispatch = peer.dispatcher.dispatch
        pre_handshake_methods = frozenset(LOCAL_METHODS)

        def dispatch(request):
            if (
                request.method in pre_handshake_methods
                and not peer.connection.initialized
            ):
                return peer.dispatcher._handlers[request.method](Params(request.params))
            return upstream_dispatch(request)

        peer.dispatcher.dispatch = dispatch
        return peer

    def client_surface(self) -> Any:
        """The client surface of the active connection (peer or direct)."""
        connection = self._peer.connection if self._peer is not None else self._connection
        if connection is None:
            from app_server._upstream.core.domain.message_provenance import ClientSurface

            return ClientSurface.APP_SERVER
        return connection.client_surface

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        try:
            self._peer = None
            if self._connection is not None:
                self._connection.close()
            if self._host is not None:
                self._host.close()
            if self._session_store is not None:
                # ServiceHost owns application.close(); the session store owns
                # a separate SQLite index connection.
                close_store = getattr(self._session_store, "close", None)
                if close_store is not None:
                    close_store()
        finally:
            if self._previous_home is None:
                os.environ.pop("DEEPCODE_HOME", None)
            else:
                os.environ["DEEPCODE_HOME"] = self._previous_home
