"""Local, inert Plugin discovery and Skill contribution."""

from app_server._upstream.core.plugins.domain import (
    PluginError,
    PluginLoadResult,
    PluginPackage,
    PluginRegistration,
    PluginRegistryError,
    PluginSnapshot,
    PluginStatus,
    PluginValidationError,
    ResolvedPlugin,
)
from app_server._upstream.core.plugins.host import LocalPluginHost
from app_server._upstream.core.plugins.registry import LocalPluginRegistry
from app_server._upstream.core.plugins.resolver import resolve_plugin

__all__ = [
    "LocalPluginHost",
    "LocalPluginRegistry",
    "PluginError",
    "PluginLoadResult",
    "PluginPackage",
    "PluginRegistration",
    "PluginRegistryError",
    "PluginSnapshot",
    "PluginStatus",
    "PluginValidationError",
    "ResolvedPlugin",
    "resolve_plugin",
]
