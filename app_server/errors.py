"""Shared RPC error for the app server."""

from __future__ import annotations


class RpcError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
