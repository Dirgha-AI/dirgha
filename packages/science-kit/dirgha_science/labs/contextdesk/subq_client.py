"""SubQ Savant client: OpenAI-compatible Chat Completions plus the Files API.

The corpus JSONL is uploaded once and reused by `file_id`; the dossier stays
inline. `httpx.MockTransport` can replace the transport, so the whole client is
testable offline with no API key.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

import httpx

from .config import DEFAULT_MODEL

USER_AGENT = "sancho-context-desk/0.1"


class SubQError(RuntimeError):
    """A SubQ API call failed. Never includes the API key."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        request_id: str | None = None,
        body: Any | None = None,
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.request_id = request_id
        self.body = body

    def __str__(self) -> str:
        message = super().__str__()
        if self.request_id:
            return f"{message} (request id {self.request_id})"
        return message


def _as_int(value: Any) -> int:
    try:
        return int(value)
    except (TypeError, ValueError):
        return 0


@dataclass(frozen=True)
class Usage:
    """Token accounting from one response. Missing detail fields become zero."""

    prompt_tokens: int = 0
    cached_tokens: int = 0
    completion_tokens: int = 0
    reasoning_tokens: int = 0
    total_tokens: int = 0

    @classmethod
    def from_api(cls, usage: Mapping[str, Any] | None) -> "Usage":
        usage = usage or {}
        prompt_details = usage.get("prompt_tokens_details") or {}
        completion_details = usage.get("completion_tokens_details") or {}
        prompt = _as_int(usage.get("prompt_tokens"))
        completion = _as_int(usage.get("completion_tokens"))
        total = _as_int(usage.get("total_tokens")) or prompt + completion
        return cls(
            prompt_tokens=prompt,
            cached_tokens=_as_int(
                prompt_details.get("cached_tokens", usage.get("cached_tokens"))
            ),
            completion_tokens=completion,
            reasoning_tokens=_as_int(
                completion_details.get("reasoning_tokens", usage.get("reasoning_tokens"))
            ),
            total_tokens=total,
        )

    def to_dict(self) -> dict[str, int]:
        return {
            "prompt_tokens": self.prompt_tokens,
            "cached_tokens": self.cached_tokens,
            "completion_tokens": self.completion_tokens,
            "reasoning_tokens": self.reasoning_tokens,
            "total_tokens": self.total_tokens,
        }


@dataclass(frozen=True)
class ChatResult:
    request_id: str | None
    model: str
    content: str
    finish_reason: str | None
    usage: Usage
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)

    @property
    def truncated(self) -> bool:
        return self.finish_reason == "length"


@dataclass(frozen=True)
class UploadedFile:
    file_id: str
    filename: str
    bytes: int
    sha256: str
    purpose: str
    cached: bool = False

    def to_dict(self) -> dict[str, Any]:
        return {
            "file_id": self.file_id,
            "filename": self.filename,
            "bytes": self.bytes,
            "sha256": self.sha256,
            "purpose": self.purpose,
        }


def _content_text(content: Any) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts: list[str] = []
        for item in content:
            if isinstance(item, str):
                parts.append(item)
            elif isinstance(item, Mapping) and isinstance(item.get("text"), str):
                parts.append(item["text"])
        return "".join(parts)
    return ""


def _response_payload(response: httpx.Response) -> Any:
    try:
        return response.json()
    except ValueError:
        return {"raw": response.text[:500]}


class SubQClient:
    """OpenAI-compatible client for SubQ Savant."""

    def __init__(
        self,
        *,
        api_key: str,
        base_url: str,
        model: str = DEFAULT_MODEL,
        transport: httpx.BaseTransport | None = None,
        client: httpx.Client | None = None,
        timeout: float = 600.0,
    ) -> None:
        if not api_key:
            raise ValueError("api_key is required")
        if not base_url:
            raise ValueError("base_url is required")
        if transport is not None and client is not None:
            raise ValueError("pass either transport or client, not both")
        base = base_url.rstrip("/")
        if not base.endswith("/v1"):
            base = f"{base}/v1"
        self.base_url = base
        self.model = model
        self._api_key = api_key
        self._owns_client = client is None
        self._client = client or httpx.Client(transport=transport, timeout=timeout)

    def close(self) -> None:
        if self._owns_client:
            self._client.close()

    def __enter__(self) -> "SubQClient":
        return self

    def __exit__(self, *exc_info: object) -> None:
        self.close()

    def _headers(self) -> dict[str, str]:
        return {
            "Authorization": f"Bearer {self._api_key}",
            "User-Agent": USER_AGENT,
        }

    def _check(self, response: httpx.Response, context: str) -> None:
        if response.status_code < 400:
            return
        body = _response_payload(response)
        request_id = response.headers.get("x-request-id")
        if isinstance(body, Mapping):
            error = body.get("error")
            if isinstance(error, Mapping):
                message = str(error.get("message") or error)
            else:
                message = str(error or body)
        else:
            message = str(body)
        raise SubQError(
            f"{context} failed with HTTP {response.status_code}: {message[:500]}",
            status_code=response.status_code,
            request_id=request_id,
            body=body,
        )

    def chat_completion(
        self,
        messages: Sequence[Mapping[str, Any]],
        *,
        response_format: Mapping[str, Any] | None = None,
        max_tokens: int | None = None,
        reasoning_effort: str | None = "high",
        extra_body: Mapping[str, Any] | None = None,
    ) -> ChatResult:
        """POST /v1/chat/completions. Temperature is never sent."""

        payload: dict[str, Any] = {
            "model": self.model,
            "messages": list(messages),
        }
        if response_format is not None:
            payload["response_format"] = dict(response_format)
        if max_tokens is not None:
            payload["max_tokens"] = int(max_tokens)
        if reasoning_effort is not None:
            payload["reasoning_effort"] = reasoning_effort
        if extra_body:
            payload.update(extra_body)

        response = self._client.post(
            f"{self.base_url}/chat/completions",
            json=payload,
            headers=self._headers(),
        )
        self._check(response, "chat completion")
        body = _response_payload(response)
        if not isinstance(body, Mapping):
            raise SubQError("chat completion returned a non-object body", body=body)
        choices = body.get("choices") or []
        if not choices:
            raise SubQError(
                "chat completion returned no choices",
                request_id=response.headers.get("x-request-id") or body.get("id"),
                body=body,
            )
        choice = choices[0] if isinstance(choices[0], Mapping) else {}
        message = choice.get("message") or {}
        content = _content_text(message.get("content") if isinstance(message, Mapping) else None)
        request_id = response.headers.get("x-request-id") or body.get("id")
        if not content:
            raise SubQError(
                "chat completion returned an empty message",
                request_id=request_id,
                body=body,
            )
        return ChatResult(
            request_id=str(request_id) if request_id else None,
            model=str(body.get("model") or self.model),
            content=content,
            finish_reason=choice.get("finish_reason"),
            usage=Usage.from_api(body.get("usage")),
            raw=body,
        )

    def upload_file(self, path: str | Path, *, purpose: str = "assistants") -> UploadedFile:
        """POST /v1/files as multipart form data."""

        source = Path(path)
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        response = self._client.post(
            f"{self.base_url}/files",
            files={"file": (source.name, data, "application/jsonl")},
            data={"purpose": purpose},
            headers=self._headers(),
        )
        self._check(response, "file upload")
        body = _response_payload(response)
        file_id = body.get("id") if isinstance(body, Mapping) else None
        if not file_id:
            raise SubQError("file upload returned no file id", body=body)
        return UploadedFile(
            file_id=str(file_id),
            filename=source.name,
            bytes=len(data),
            sha256=digest,
            purpose=purpose,
        )

    def get_or_upload_file(
        self,
        path: str | Path,
        *,
        cache_path: str | Path,
        purpose: str = "assistants",
    ) -> UploadedFile:
        """Upload once per content hash; reuse the cached `file_id` afterwards."""

        source = Path(path)
        data = source.read_bytes()
        digest = hashlib.sha256(data).hexdigest()
        cache_file = Path(cache_path)
        cache: dict[str, Any] = {}
        if cache_file.exists():
            try:
                loaded = json.loads(cache_file.read_text(encoding="utf-8"))
                if isinstance(loaded, Mapping) and isinstance(loaded.get("files"), Mapping):
                    cache = dict(loaded["files"])
            except (OSError, json.JSONDecodeError):
                cache = {}
        entry = cache.get(digest)
        if isinstance(entry, Mapping) and entry.get("file_id"):
            return UploadedFile(
                file_id=str(entry["file_id"]),
                filename=str(entry.get("filename") or source.name),
                bytes=int(entry.get("bytes") or len(data)),
                sha256=digest,
                purpose=str(entry.get("purpose") or purpose),
                cached=True,
            )

        uploaded = self.upload_file(source, purpose=purpose)
        cache[digest] = uploaded.to_dict()
        cache_file.parent.mkdir(parents=True, exist_ok=True)
        temporary = cache_file.with_suffix(cache_file.suffix + ".tmp")
        temporary.write_text(
            json.dumps({"version": 1, "files": cache}, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        temporary.replace(cache_file)
        return uploaded


def json_schema_response_format(
    schema: Mapping[str, Any], *, name: str = "evidence_map"
) -> dict[str, Any]:
    """The structured-output envelope used for the evidence map."""

    return {
        "type": "json_schema",
        "json_schema": {"name": name, "strict": True, "schema": dict(schema)},
    }
