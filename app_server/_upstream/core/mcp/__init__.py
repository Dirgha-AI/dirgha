"""Frontend-neutral Model Context Protocol client runtime.

The package deliberately owns no CLI, Desktop, Plugin, or paper workflow
policy.  Those surfaces contribute validated server definitions; this package
resolves them into one session-scoped runtime and exposes ordinary DeepCode
tools.
"""

from app_server._upstream.core.mcp.models import (
    McpApprovalMode,
    McpConfigurationError,
    McpCredentialRef,
    McpRuntimePlan,
    McpServerDefinition,
    McpServerPolicyOverlay,
    McpServerSource,
    McpStartupError,
    McpToolIdentity,
    McpToolPolicy,
    ResolvedMcpServer,
    validate_no_literal_secrets,
)
from app_server._upstream.core.mcp.oauth import (
    McpAuthorizationRequiredError,
    McpOAuthCredentialStore,
    McpOAuthManager,
    create_mcp_oauth_provider,
)
from app_server._upstream.core.mcp.presets import McpPresetCatalog
from app_server._upstream.core.mcp.probe import McpProbeResult, probe_mcp_server
from app_server._upstream.core.mcp.resolver import McpConfigResolver, resolve_plugin_servers
from app_server._upstream.core.mcp.runtime import McpSessionRuntime

__all__ = [
    "McpApprovalMode",
    "McpAuthorizationRequiredError",
    "McpConfigResolver",
    "McpConfigurationError",
    "McpCredentialRef",
    "McpOAuthCredentialStore",
    "McpOAuthManager",
    "McpPresetCatalog",
    "McpProbeResult",
    "McpRuntimePlan",
    "McpServerDefinition",
    "McpServerPolicyOverlay",
    "McpServerSource",
    "McpSessionRuntime",
    "McpStartupError",
    "McpToolIdentity",
    "McpToolPolicy",
    "ResolvedMcpServer",
    "create_mcp_oauth_provider",
    "probe_mcp_server",
    "resolve_plugin_servers",
    "validate_no_literal_secrets",
]
