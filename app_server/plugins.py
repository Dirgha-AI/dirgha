"""Plugin catalog and host-owned permission gateway.

The desktop asks the app server for `plugins/list`, `plugins/add`,
`plugins/set-enabled` and `plugins/remove`. The host owns all plugin
state: manifests are validated here, the enabled/disabled decision lives
in a state file the plugin itself cannot write, and tool invocations are
gated through `PluginCatalog.authorize` against the permissions the
manifest declares (`triggers` plus the `safety_mapping` tiers).
"""

from __future__ import annotations

import hashlib
import json
import os
import tomllib
from pathlib import Path
from typing import Any

from .errors import RpcError

COMPONENT_TABLES = ("skills", "mcp")


def _revision(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


class PluginCatalog:
    def __init__(self, root: Path, state_path: Path | None = None) -> None:
        self.root = Path(root)
        self.state_path = Path(
            state_path
            or Path(os.environ.get("DIRGHA_PLUGIN_STATE", ".dirgha/plugins-state.json"))
        )
        self._linked: dict[str, str] = {}
        self._disabled: set[str] = set()
        self._load_state()

    # -- state ------------------------------------------------------------

    def _load_state(self) -> None:
        try:
            state = json.loads(self.state_path.read_text("utf-8"))
        except (FileNotFoundError, json.JSONDecodeError):
            return
        linked = state.get("linked")
        if isinstance(linked, dict):
            self._linked = {
                str(k): str(v) for k, v in linked.items() if isinstance(v, str)
            }
        disabled = state.get("disabled")
        if isinstance(disabled, list):
            self._disabled = {str(item) for item in disabled}

    def _save_state(self) -> None:
        self.state_path.parent.mkdir(parents=True, exist_ok=True)
        self.state_path.write_text(
            json.dumps(
                {"linked": self._linked, "disabled": sorted(self._disabled)}, indent=2
            )
            + "\n",
            "utf-8",
        )

    # -- scanning ---------------------------------------------------------

    def _manifest_dirs(self) -> list[Path]:
        dirs = []
        if self.root.is_dir():
            dirs.extend(
                child
                for child in sorted(self.root.iterdir())
                if (child / "plugin.toml").is_file()
            )
        for plugin_id, path in sorted(self._linked.items()):
            candidate = Path(path)
            if (candidate / "plugin.toml").is_file():
                dirs.append(candidate)
        return dirs

    def _read_manifest(self, directory: Path) -> tuple[dict[str, Any], str]:
        manifest_path = directory / "plugin.toml"
        text = manifest_path.read_text("utf-8")
        return tomllib.loads(text), _revision(text)

    def _component(self, kind: str, table: dict[str, Any]) -> dict[str, Any]:
        count = sum(len(v) for v in table.values() if isinstance(v, list))
        return {
            "kind": kind,
            "status": "ready",
            "resource": None,
            "itemCount": count or None,
            "diagnostics": [],
        }

    def describe(self, directory: Path) -> dict[str, Any]:
        """Build the PluginInfo record for one plugin directory."""
        try:
            manifest, revision = self._read_manifest(directory)
        except (OSError, tomllib.TOMLDecodeError) as error:
            return {
                "id": directory.name,
                "name": directory.name,
                "version": None,
                "description": "",
                "status": "invalid",
                "enabled": False,
                "source": "linked-directory",
                "path": str(directory),
                "schema": None,
                "manifestPath": str(directory / "plugin.toml"),
                "manifestRevision": None,
                "components": [],
                "diagnostics": [
                    {
                        "code": "manifest.unreadable",
                        "severity": "error",
                        "message": f"cannot read plugin.toml: {error}",
                        "component": None,
                        "resource": None,
                    }
                ],
                "error": f"cannot read plugin.toml: {error}",
                "displayName": None,
                "shortDescription": None,
                "iconSmall": None,
                "iconLarge": None,
                "brandColor": None,
                "defaultPrompt": None,
                "allowImplicitInvocation": False,
                "configurableScopes": [],
                "deletable": False,
                "instructions": "",
                "truncated": False,
            }
        plugin = manifest.get("plugin")
        if not isinstance(plugin, dict) or not plugin.get("name"):
            raise RpcError(-32602, f"{directory}: manifest has no [plugin] name")
        plugin_id = str(plugin["name"])
        components = [
            self._component(kind, manifest[kind])
            for kind in COMPONENT_TABLES
            if isinstance(manifest.get(kind), dict)
        ]
        linked = plugin_id in self._linked
        enabled = plugin_id not in self._disabled
        return {
            "id": plugin_id,
            "name": plugin_id,
            "version": plugin.get("version"),
            "description": str(plugin.get("description", "")),
            "status": "active" if enabled else "disabled",
            "enabled": enabled,
            "source": "linked-directory",
            "path": str(directory),
            "schema": None,
            "manifestPath": str(directory / "plugin.toml"),
            "manifestRevision": revision,
            "components": components,
            "diagnostics": [],
            "error": None,
            "displayName": None,
            "shortDescription": None,
            "iconSmall": None,
            "iconLarge": None,
            "brandColor": None,
            "defaultPrompt": None,
            "allowImplicitInvocation": False,
            "configurableScopes": [],
            "deletable": linked,
            "instructions": "",
            "truncated": False,
        }

    def list(self) -> dict[str, Any]:
        plugins = [self.describe(directory) for directory in self._manifest_dirs()]
        revision = _revision(json.dumps(plugins, sort_keys=True))
        return {"plugins": plugins, "diagnostics": [], "revision": revision}

    # -- catalog mutations ------------------------------------------------

    def add(self, path: str) -> dict[str, Any]:
        directory = Path(path).expanduser().resolve()
        if not (directory / "plugin.toml").is_file():
            raise RpcError(-32602, f"no plugin.toml in {directory}")
        info = self.describe(directory)
        self._linked[info["id"]] = str(directory)
        self._save_state()
        return self.list()

    def set_enabled(self, plugin_id: str, enabled: bool) -> dict[str, Any]:
        self._require(plugin_id)
        if enabled:
            self._disabled.discard(plugin_id)
        else:
            self._disabled.add(plugin_id)
        self._save_state()
        return self.list()

    def remove(self, plugin_id: str) -> dict[str, Any]:
        self._require(plugin_id)
        directory = self._linked.pop(plugin_id, None)
        if directory is None:
            raise RpcError(
                -32602, f"{plugin_id} is part of the repository and cannot be removed"
            )
        self._disabled.discard(plugin_id)
        self._save_state()
        return self.list()

    def _require(self, plugin_id: str) -> None:
        for directory in self._manifest_dirs():
            try:
                manifest, _ = self._read_manifest(directory)
            except (OSError, tomllib.TOMLDecodeError):
                continue
            plugin = manifest.get("plugin")
            if isinstance(plugin, dict) and plugin.get("name") == plugin_id:
                return
        raise RpcError(-32602, f"unknown plugin: {plugin_id}")

    # -- permission gateway ------------------------------------------------

    def permissions(self, plugin_id: str) -> set[str]:
        """The actions a manifest declares: triggers plus safety tiers."""
        for directory in self._manifest_dirs():
            try:
                manifest, _ = self._read_manifest(directory)
            except (OSError, tomllib.TOMLDecodeError):
                continue
            plugin = manifest.get("plugin")
            if not isinstance(plugin, dict) or plugin.get("name") != plugin_id:
                continue
            actions = {str(item) for item in plugin.get("triggers", [])}
            mapping = manifest.get("safety_mapping")
            if isinstance(mapping, dict):
                for tier in mapping.values():
                    if isinstance(tier, list):
                        actions.update(str(item) for item in tier)
            return actions
        raise RpcError(-32602, f"unknown plugin: {plugin_id}")

    def authorize(self, plugin_id: str, action: str) -> None:
        """Gateway: raise unless the plugin is enabled and declares `action`."""
        self._require(plugin_id)
        if plugin_id in self._disabled:
            raise RpcError(-32002, f"plugin disabled: {plugin_id}")
        if action not in self.permissions(plugin_id):
            raise RpcError(
                -32002,
                f"permission denied: {plugin_id} does not declare {action}",
            )
