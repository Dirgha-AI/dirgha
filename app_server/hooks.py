"""Read-only lifecycle-hooks view for the desktop app server.

Mirrors the effective-config resolution of the CLI's `dirgha hooks list`
(`src/cli/subcommands/hooks.ts` on ux8/cli, over `src/cli/config.ts`):

* user config at ``~/.dirgha/config.json``;
* project config at ``<workspace>/.dirgha/config.json`` overlaid per
  event, but only when the workspace root is listed in the trust store
  ``~/.dirgha/trusted-projects.json`` (a JSON array of root strings);
* malformed JSON / non-object configs and malformed hook entries are
  dropped (the CLI warns and falls back to defaults; this read path
  simply treats them as empty, like ``memory.py``'s tolerance);
* a project config that declares ``hooks`` while untrusted reports
  ``projectHooksDisabledDueToTrust`` and contributes nothing.

Nothing here executes a hook or writes a file: test/manual execution
stays on the CLI (`dirgha hooks test`).

Workspace scoping (v1): the RPC takes no path parameters. The Python
app server has no thread/project registry to resolve a workspace from
(the DeepCode protocol's ``file/list`` resolves its workspace
server-side from the thread id; there is no equivalent record here),
and ``memory.py``'s rule is that no RPC parameter may name a path. So
the server constructed for RPC use resolves only the user config and
reports ``projectConfigPath=None`` /
``projectHooksDisabledDueToTrust=False`` honestly; a workspace can
still be injected at construction time by the embedding server (the
tests do this), and the trust gate above applies unchanged. When a
server-resolved workspace exists in future, no RPC change is needed.
"""

from __future__ import annotations

import json
import os
from pathlib import Path
from typing import Any

# Event catalogue, in catalogue order (hooks.ts HOOK_EVENTS).
HOOK_EVENTS = (
    "before_turn",
    "after_turn",
    "before_tool_call",
    "after_tool_call",
)


def _read_json_object(path: Path) -> dict[str, Any]:
    """Parse a JSON object file; missing/malformed/non-object -> {}."""
    try:
        text = path.read_text(encoding="utf-8")
    except OSError:
        return {}
    if not text:
        return {}
    try:
        parsed = json.loads(text)
    except ValueError:
        return {}
    return parsed if isinstance(parsed, dict) else {}


def _normalize_entries(raw: Any) -> list[dict[str, Any]]:
    """Keep dict entries with a string `command`; keep string `matcher`."""
    if not isinstance(raw, list):
        return []
    out: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        command = item.get("command")
        if not isinstance(command, str):
            continue
        entry: dict[str, Any] = {"command": command}
        matcher = item.get("matcher")
        if isinstance(matcher, str):
            entry["matcher"] = matcher
        out.append(entry)
    return out


def _normalize_hooks(raw: Any, origin: str) -> dict[str, list[dict[str, Any]]]:
    """Normalise a raw `hooks` value; array-valued events are kept even
    when empty (a trusted project's explicit empty array shadows the
    user's entries for that event, as in the CLI merge)."""
    if not isinstance(raw, dict):
        return {}
    out: dict[str, list[dict[str, Any]]] = {}
    for event, value in raw.items():
        if isinstance(value, list):
            out[event] = [
                {**entry, "origin": origin} for entry in _normalize_entries(value)
            ]
    return out


def _read_trust_store(home: Path) -> set[str]:
    """Trust store: JSON array of project-root strings; anything else
    (missing, malformed, non-array) trusts nobody — CLI semantics."""
    try:
        parsed = json.loads(
            (home / ".dirgha" / "trusted-projects.json").read_text(
                encoding="utf-8"
            )
        )
    except (OSError, ValueError):
        return set()
    if isinstance(parsed, list):
        return {str(item) for item in parsed}
    return set()


def _resolve_project_root(workspace: Path) -> str:
    """Mirror of config.ts resolveProjectRoot: a symlinked cwd resolves
    to its readlink target, anything else is itself."""
    try:
        return os.readlink(workspace)
    except OSError:
        return str(workspace)


class HooksStore:
    """Read-only effective-hooks view over user (+ trusted project) config.

    Both paths are server-resolved at construction: ``home_dir`` defaults
    to the real home directory and ``workspace_dir`` is whatever the
    embedding server resolved — never an RPC parameter.
    """

    def __init__(
        self,
        home_dir: Path | None = None,
        workspace_dir: Path | None = None,
    ) -> None:
        self.home = Path(home_dir) if home_dir is not None else Path.home()
        self.workspace = (
            Path(workspace_dir) if workspace_dir is not None else None
        )

    @property
    def user_config_path(self) -> Path:
        return self.home / ".dirgha" / "config.json"

    @property
    def project_config_path(self) -> Path | None:
        if self.workspace is None:
            return None
        return self.workspace / ".dirgha" / "config.json"

    def list(self) -> dict[str, Any]:
        user_partial = _read_json_object(self.user_config_path)
        merged = _normalize_hooks(user_partial.get("hooks"), "user")

        project_path = self.project_config_path
        disabled = False
        if project_path is not None:
            project_partial = _read_json_object(project_path)
            # Same gate as loadConfig: project `hooks` (any present
            # value) loads only for a trusted project root.
            if "hooks" in project_partial:
                root = _resolve_project_root(self.workspace)  # type: ignore[arg-type]
                if root in _read_trust_store(self.home):
                    merged.update(
                        _normalize_hooks(project_partial.get("hooks"), "project")
                    )
                else:
                    disabled = True

        hooks: dict[str, list[dict[str, Any]]] = {
            event: merged.get(event, []) for event in HOOK_EVENTS
        }
        for event in sorted(e for e in merged if e not in HOOK_EVENTS):
            hooks[event] = merged[event]

        return {
            "events": list(HOOK_EVENTS),
            "hooks": hooks,
            "projectHooksDisabledDueToTrust": disabled,
            "userConfigPath": str(self.user_config_path),
            "projectConfigPath": (
                str(project_path) if project_path is not None else None
            ),
        }
