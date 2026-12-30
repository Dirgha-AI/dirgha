class GatewayError(Exception):
    """Public, non-secret error. A transport error never turns into anonymous access."""

    def __init__(self, status: int, code: str, message: str) -> None:
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def invalid_token(message: str = "The credential is not valid for this gateway") -> GatewayError:
    return GatewayError(401, "invalid_token", message)


def identity_unavailable(message: str = "The identity provider is unavailable") -> GatewayError:
    return GatewayError(503, "identity_unavailable", message)


def forbidden(code: str, message: str) -> GatewayError:
    return GatewayError(403, code, message)


