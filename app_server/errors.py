"""Shared RPC errors for the app server."""

from __future__ import annotations

from typing import Any


UNSUPPORTED_METHOD_CODE = -32004


class RpcError(Exception):
    def __init__(
        self, code: int, message: str, data: dict[str, Any] | None = None
    ) -> None:
        super().__init__(message)
        self.code = code
        self.data = data
