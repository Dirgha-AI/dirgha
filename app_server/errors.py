"""Shared RPC errors for the app server."""

from __future__ import annotations


UNSUPPORTED_METHOD_CODE = -32004


class RpcError(Exception):
    def __init__(self, code: int, message: str) -> None:
        super().__init__(message)
        self.code = code
