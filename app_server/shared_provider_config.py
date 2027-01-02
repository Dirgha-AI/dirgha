"""One provider configuration shared by the Desktop and the CLI.
Both read and write ~/.dirgha/providers.json (override DIRGHA_PROVIDER_CONFIG)
as a JSON array of connections. Legacy Desktop stores are migrated once; the
old files stay untouched. Stdlib-only; the file may hold API keys (never log it).
"""
from __future__ import annotations
import json, os, re, tempfile
from pathlib import Path
from typing import Any, Mapping
from urllib.parse import urlparse

PROVIDER_CONFIG_ENV = "DIRGHA_PROVIDER_CONFIG"
_TEMPLATES = {
    "custom", "openrouter", "requesty", "opper", "forge", "bedrock", "anthropic",
    "openai", "deepseek", "gemini", "zhipu", "dashscope", "minimax", "vllm", "ollama",
}
# Conventional environment variable and default host of each Desktop provider
# template. The variable is only consulted when the entry talks to that host:
# an OPENAI_API_KEY must never be sent to a third-party proxy, and the proxy's
# key must never be sent to OpenAI.
_BUILTIN_ENV: dict[str, tuple[str, str]] = {
    "openrouter": ("OPENROUTER_API_KEY", "openrouter.ai"),
    "requesty": ("REQUESTY_API_KEY", "router.requesty.ai"),
    "opper": ("OPPER_API_KEY", "api.opper.ai"),
    "forge": ("FORGE_API_KEY", "api.forge.tensorblock.co"),
    "bedrock": ("AWS_BEARER_TOKEN_BEDROCK", "bedrock-runtime"),
    "anthropic": ("ANTHROPIC_API_KEY", "api.anthropic.com"),
    "openai": ("OPENAI_API_KEY", "api.openai.com"),
    "deepseek": ("DEEPSEEK_API_KEY", "api.deepseek.com"),
    "gemini": ("GEMINI_API_KEY", "generativelanguage.googleapis.com"),
    "zhipu": ("ZAI_API_KEY", "open.bigmodel.cn"),
    "dashscope": ("DASHSCOPE_API_KEY", "dashscope.aliyuncs.com"),
    "minimax": ("MINIMAX_API_KEY", "api.minimax.io"),
    "vllm": ("HOSTED_VLLM_API_KEY", ""),
    "ollama": ("OLLAMA_API_KEY", "localhost"),
    "nvidia": ("NVIDIA_API_KEY", "integrate.api.nvidia.com"),
}
_TIMEOUT_KEYS = ("timeoutMs", "stallTimeoutMs")
# ConnectionResolver credential sources that came from a local store (safe to
# write down). Keys resolved from "environment" or "request" stay in memory.
_STORED_SOURCES = {"credential_store", "legacy_config"}


class SharedProviderConfigError(ValueError):
    """The shared file exists but cannot be parsed; writers refuse to replace it."""


def shared_provider_config_path(env: Mapping[str, str] | None = None,
                                home: Path | str | None = None) -> Path:
    env = os.environ if env is None else env
    override = (env.get(PROVIDER_CONFIG_ENV) or "").strip()
    if override:
        return Path(override).expanduser()
    return (Path.home() if home is None else Path(home)) / ".dirgha" / "providers.json"


def _clean(value: Any) -> str | None:
    return value.strip() if isinstance(value, str) and value.strip() else None


def _ids(value: Any) -> list[str]:
    if not isinstance(value, list):
        return []
    found = [i if isinstance(i, str) else (i.get("id") if isinstance(i, dict) else None) for i in value]
    return [i.strip() for i in found if isinstance(i, str) and i.strip()]


def _timeout(value: Any) -> int | float | None:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value <= 0:
        return None
    return value


def _normalize(raw: Any) -> dict[str, Any] | None:
    if not isinstance(raw, dict) or not _clean(raw.get("id")):
        return None
    entry: dict[str, Any] = {"id": _clean(raw.get("id"))}
    for key in ("label", "template", "adapter", "protocol", "auth",
                "apiKeyEnv", "modelCatalog", "defaultModel", "apiKey"):
        value = _clean(raw.get(key))
        if value:
            entry[key] = value
    entry.setdefault("label", entry["id"])
    template = raw.get("template")
    entry.setdefault("template", template if isinstance(template, str) and template in _TEMPLATES else "custom")
    base_url = _clean(raw.get("baseUrl")) or _clean(raw.get("apiBase"))
    if base_url:
        entry["baseUrl"] = base_url
    manual = raw.get("manualModels")
    if isinstance(manual, list) and manual:
        entry["manualModels"] = manual
    models = _ids(raw.get("models")) or _ids(manual)
    if models:
        entry["models"] = models
        entry.setdefault("defaultModel", models[0])
    for key in ("supportsTools", "supportsThinking", "enabled"):
        if isinstance(raw.get(key), bool):
            entry[key] = raw[key]
    for key in ("compat", "extraHeaders"):
        if isinstance(raw.get(key), dict) and raw[key]:
            entry[key] = raw[key]
    # The CLI stores request timeouts on the same entry; keep them on round-trip.
    for key in _TIMEOUT_KEYS:
        value = _timeout(raw.get(key))
        if value is not None:
            entry[key] = value
    return entry


def _enabled(entry: Mapping[str, Any]) -> bool:
    return entry.get("enabled", True) is not False


def _parse(path: Path) -> list[dict[str, Any]]:
    """Strictly read the file; raises SharedProviderConfigError on bad content."""
    try:
        text = path.read_text(encoding="utf-8")
    except FileNotFoundError:
        return []
    except OSError as exc:
        raise SharedProviderConfigError(f"cannot read {path}: {exc}") from exc
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError as exc:
        raise SharedProviderConfigError(
            f"{path} is not valid JSON ({exc}); refusing to replace it"
        ) from exc
    if isinstance(parsed, dict):
        parsed = parsed.get("connections")
    if not isinstance(parsed, list):
        raise SharedProviderConfigError(
            f"{path} is not a list of connections; refusing to replace it"
        )
    entries: dict[str, dict[str, Any]] = {}
    for item in parsed:
        entry = _normalize(item)
        if entry is not None:
            entries[entry["id"]] = entry
    return list(entries.values())


def _load(path: Path) -> list[dict[str, Any]]:
    """Tolerant read used by readers: bad content behaves like an empty list."""
    try:
        return _parse(path)
    except SharedProviderConfigError:
        return []


def _host_matches(base_url: str | None, host: str) -> bool:
    if not base_url or not host:
        return True
    try:
        hostname = (urlparse(base_url).hostname or "").lower()
    except ValueError:
        return False
    return hostname == host or hostname.endswith("." + host)


def _builtin_env_name(entry: Mapping[str, Any]) -> str | None:
    entry_id = entry.get("id")
    builtin = _BUILTIN_ENV.get(entry_id) if isinstance(entry_id, str) else None
    if builtin and _host_matches(_clean(entry.get("baseUrl")), builtin[1]):
        return builtin[0]
    return None


def _credential_env_names(entry: Mapping[str, Any]) -> list[str]:
    names: list[str] = []
    explicit = _clean(entry.get("apiKeyEnv"))
    if explicit:
        names.append(explicit)
    entry_id = entry.get("id")
    if isinstance(entry_id, str) and entry_id:
        names.append("CUSTOM_" + re.sub(r"[^A-Z0-9]", "_", entry_id.upper()) + "_API_KEY")
    builtin = _builtin_env_name(entry)
    if builtin:
        names.append(builtin)
    return list(dict.fromkeys(names))


def _environment_credential(entry: Mapping[str, Any],
                            env: Mapping[str, str] | None = None) -> str | None:
    env = os.environ if env is None else env
    for name in _credential_env_names(entry):
        value = env.get(name)
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


def read_shared_provider_config(path: Path | str | None = None,
                                env: Mapping[str, str] | None = None,
                                home: Path | str | None = None) -> dict[str, Any]:
    selected = Path(path) if path is not None else shared_provider_config_path(env=env, home=home)
    return {"connections": _load(selected)}


def _write(entries: list[dict[str, Any]], path: Path) -> None:
    # Refuse to replace a file that does not parse: one trailing comma must not
    # delete every saved connection and its key.
    if path.exists():
        _parse(path)
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=str(path.parent))
    try:
        # os.fchmod only exists on Windows from Python 3.13; release builds use
        # 3.12, where the descriptor is created in a private directory instead.
        if hasattr(os, "fchmod"):
            try:
                os.fchmod(descriptor, 0o600)
            except OSError:
                pass
        with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
            handle.write(json.dumps(entries, indent=2) + "\n")
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise
    try:
        os.chmod(path, 0o600)
    except OSError:
        pass


def upsert_shared_connection(connection: Mapping[str, Any], *,
                             path: Path | str | None = None,
                             api_key: str | None = None,
                             clear_api_key: bool = False,
                             env: Mapping[str, str] | None = None) -> dict[str, Any]:
    normalized = _normalize(dict(connection))
    if normalized is None:
        raise ValueError("a shared provider connection needs a non-empty id")
    selected = Path(path) if path is not None else shared_provider_config_path()
    entries = {entry["id"]: entry for entry in _parse(selected)}
    merged = {**entries.get(normalized["id"], {}), **normalized}
    if api_key is not None:
        merged["apiKey"] = api_key.strip()
    elif clear_api_key:
        merged.pop("apiKey", None)
    # Never persist a key that the environment already supplies: it would
    # freeze the old value and put an environment secret in plain text.
    live = _environment_credential(merged, env)
    if merged.get("apiKey") and live and merged["apiKey"] == live:
        merged.pop("apiKey", None)
    entries[normalized["id"]] = merged
    _write(list(entries.values()), selected)
    return {"connections": list(entries.values())}


def remove_shared_connection(connection_id: str, *,
                             path: Path | str | None = None) -> dict[str, Any]:
    selected = Path(path) if path is not None else shared_provider_config_path()
    entries = [e for e in _parse(selected) if e["id"] != connection_id]
    _write(entries, selected)
    return {"connections": entries}


def shared_credential(connection_id: str, *, path: Path | str | None = None,
                      env: Mapping[str, str] | None = None) -> str | None:
    """Resolve one shared connection's credential. A live environment variable
    beats the saved key, and a disabled entry never supplies a credential."""
    selected = Path(path) if path is not None else shared_provider_config_path()
    for entry in _load(selected):
        if entry["id"] != connection_id or not _enabled(entry):
            continue
        live = _environment_credential(entry, env)
        if live:
            return live
        return _clean(entry.get("apiKey"))
    return None


def desktop_profiles_from_shared(path: Path | str | None = None,
                                 env: Mapping[str, str] | None = None,
                                 home: Path | str | None = None) -> dict[str, dict[str, Any]]:
    profiles: dict[str, dict[str, Any]] = {}
    for entry in read_shared_provider_config(path, env=env, home=home)["connections"]:
        template = entry.get("template") if entry.get("template") in _TEMPLATES else "custom"
        adapter = "anthropic" if (
            entry.get("adapter") == "anthropic"
            or (not entry.get("adapter") and entry.get("template") == "anthropic")
        ) else "openai_compat"
        profile: dict[str, Any] = {
            "label": entry.get("label") or entry["id"],
            "template": template,
            "adapter": adapter,
            "protocol": entry.get("protocol") or "auto",
            "auth": entry.get("auth") or "api_key",
            "enabled": _enabled(entry),
        }
        if entry.get("baseUrl"):
            profile["apiBase"] = entry["baseUrl"]
        api_key_env = entry.get("apiKeyEnv") or _builtin_env_name(entry)
        if api_key_env:
            profile["apiKeyEnv"] = api_key_env
        for key in ("compat", "extraHeaders", "modelCatalog"):
            if entry.get(key):
                profile[key] = entry[key]
        manual = entry.get("manualModels") or entry.get("models")
        if manual:
            profile["manualModels"] = manual
            profile.setdefault("modelCatalog", "manual")
        profiles[entry["id"]] = profile
    return profiles


def migrate_legacy_provider_config(path: Path | str | None = None, *,
                                   desktop_home: Path | str | None = None) -> dict[str, Any]:
    """Fold legacy Desktop connections into the shared file, idempotently."""
    from app_server._upstream.core.config import load_config
    from app_server._upstream.core.providers.credentials import CredentialStore
    from app_server._upstream.core.providers.profiles import ConnectionResolver

    selected = Path(path) if path is not None else shared_provider_config_path()
    entries = {entry["id"]: entry for entry in _parse(selected)}
    changed = False
    if desktop_home is not None:
        home = Path(desktop_home).expanduser()
        resolver = ConnectionResolver(load_config(config_path=home / "deepcode_config.json"),
                                      CredentialStore(path=home / "credentials.json"))
    else:
        resolver = ConnectionResolver(load_config(), CredentialStore())
    for connection in resolver.list_connections(include_unconfigured=False):
        if connection.id in entries:
            continue
        # A credential resolved from the environment stays in the environment:
        # writing it into the shared file would leak it and freeze the value.
        stored_key = (
            connection.api_key
            if connection.credential_source in _STORED_SOURCES
            else None
        )
        spec = getattr(connection, "spec", None)
        env_name = (spec.env_key or "") if spec is not None and spec.name == connection.id else ""
        env_name = env_name or (_builtin_env_name({"id": connection.id, "baseUrl": connection.api_base}) or "")
        entries[connection.id] = _normalize({
            "id": connection.id, "label": connection.label,
            "template": connection.spec.name, "adapter": connection.adapter,
            "protocol": connection.protocol, "auth": connection.auth,
            "baseUrl": connection.api_base, "apiKey": stored_key,
            "apiKeyEnv": env_name or None,
            "manualModels": list(connection.manual_models), "enabled": connection.enabled,
        }) or {"id": connection.id}
        changed = True
    if changed:
        _write(list(entries.values()), selected)
    return {"connections": list(entries.values())}
