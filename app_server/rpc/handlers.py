"""Desktop RPC handlers owned by the Dirgha app-server.

These are the 70 methods that used to be delegated to the pinned upstream
app-server dispatcher. Each handler validates its parameters with the local
``Params`` helper, calls the vendored core service (``DeepCodeApplication``)
and renders the response with the shared view helpers. The request/response
contract, error codes and messages match the pinned upstream dispatcher
(MIT, ``app_server/_upstream/app_server/dispatcher.py``) so existing desktop
clients see no behaviour change.
"""

from __future__ import annotations

from typing import Any, Callable

from ..errors import RpcError
from .params import InvalidParams, Params
from .._upstream.core.agent_presets import METADATA_KEY as PRESET_METADATA_KEY
from .._upstream.core.agent_presets import list_agent_presets
from .._upstream.core.application.errors import (
    ApplicationError,
    NoActiveTurnError,
    ThreadNotFoundError,
    TurnNotSteerableError,
)
from .._upstream.core.application.views import (
    agent_preset_view,
    approval_view,
    artifact_view,
    automation_run_view,
    automation_view,
    directory_listing_view,
    event_view,
    file_content_view,
    file_diff_view,
    file_entry_view,
    git_status_view,
    hook_discovery_view,
    item_view,
    mcp_inventory_view,
    mcp_preset_inventory_view,
    mcp_probe_view,
    project_view,
    skill_detail_view,
    skill_info_view,
    terminal_info_view,
    test_command_view,
    thread_view,
    turn_view,
    workflow_view,
)
from .._upstream.core.config import ConfigError
from .._upstream.core.domain.approval import ApprovalStatus
from .._upstream.core.domain.automation import (
    AutomationActivationStatus,
    AutomationScheduleKind,
)
from .._upstream.core.domain.execution_profile import (
    MAX_CONTEXT_WINDOW_TOKENS,
    MIN_CONTEXT_WINDOW_TOKENS,
    ExecutionSelection,
)
from .._upstream.core.domain.message_provenance import ClientSurface
from .._upstream.core.domain.project import TrustState
from .._upstream.core.domain.thread import ThreadMode
from .._upstream.core.skills.models import MAX_SELECTED_SKILLS, SkillScope

#: The methods this package implements locally. They are the 70 methods the
#: desktop app calls that were previously delegated to the pinned upstream
#: app-server dispatcher.
RUNTIME_METHODS: frozenset[str] = frozenset(
    {
        "approval/respond",
        "automation/create",
        "automation/list",
        "automation/remove",
        "automation/run",
        "automation/runs",
        "automation/update",
        "diagnostics/read",
        "dictation/status",
        "dictation/transcribe",
        "directory/list",
        "event/replay",
        "file/list",
        "file/read",
        "file/write",
        "git/diff",
        "git/discard",
        "git/status",
        "hooks/list",
        "mcp/list",
        "mcp/presets",
        "mcp/probe",
        "mcp/remove",
        "mcp/set-enabled",
        "mcp/upsert",
        "model/list",
        "preset/current",
        "preset/list",
        "preset/select",
        "project/add",
        "project/list",
        "project/update",
        "provider/discover",
        "provider/list",
        "provider/logout",
        "provider/remove",
        "provider/test",
        "provider/upsert",
        "settings/read",
        "settings/update",
        "skill/read",
        "skills/delete",
        "skills/import",
        "skills/list",
        "skills/set-enabled",
        "terminal/close",
        "terminal/create",
        "terminal/list",
        "terminal/read",
        "terminal/resize",
        "terminal/write",
        "test/discover",
        "test/run",
        "thread/archive",
        "thread/delete",
        "thread/fork",
        "thread/list",
        "thread/model",
        "thread/rename",
        "thread/resume",
        "thread/start",
        "turn/enqueue",
        "turn/interrupt",
        "turn/read",
        "turn/retry",
        "turn/start",
        "turn/steer",
        "workflow/interrupt",
        "workflow/respond",
        "workflow/retry",
    }
)

Handler = Callable[[Params], Any]


class RpcHandlers:
    """One application's desktop RPC handlers."""

    def __init__(
        self,
        application: Any,
        *,
        client_surface: ClientSurface = ClientSurface.APP_SERVER,
    ) -> None:
        self.application = application
        self._client_surface = client_surface
        self._handlers: dict[str, Handler] = {
            "approval/respond": self._approval_respond,
            "automation/create": self._automation_create,
            "automation/list": self._automation_list,
            "automation/remove": self._automation_remove,
            "automation/run": self._automation_run,
            "automation/runs": self._automation_runs,
            "automation/update": self._automation_update,
            "diagnostics/read": self._diagnostics_read,
            "dictation/status": self._dictation_status,
            "dictation/transcribe": self._dictation_transcribe,
            "directory/list": self._directory_list,
            "event/replay": self._event_replay,
            "file/list": self._file_list,
            "file/read": self._file_read,
            "file/write": self._file_write,
            "git/diff": self._git_diff,
            "git/discard": self._git_discard,
            "git/status": self._git_status,
            "hooks/list": self._hooks_list,
            "mcp/list": self._mcp_list,
            "mcp/presets": self._mcp_presets,
            "mcp/probe": self._mcp_probe,
            "mcp/remove": self._mcp_remove,
            "mcp/set-enabled": self._mcp_set_enabled,
            "mcp/upsert": self._mcp_upsert,
            "model/list": self._model_list,
            "preset/current": self._preset_current,
            "preset/list": self._preset_list,
            "preset/select": self._preset_select,
            "project/add": self._project_add,
            "project/list": self._project_list,
            "project/update": self._project_update,
            "provider/discover": self._provider_discover,
            "provider/list": self._provider_list,
            "provider/logout": self._provider_logout,
            "provider/remove": self._provider_remove,
            "provider/test": self._provider_test,
            "provider/upsert": self._provider_upsert,
            "settings/read": self._settings_read,
            "settings/update": self._settings_update,
            "skill/read": self._skill_read,
            "skills/delete": self._skills_delete,
            "skills/import": self._skills_import,
            "skills/list": self._skills_list,
            "skills/set-enabled": self._skills_set_enabled,
            "terminal/close": self._terminal_close,
            "terminal/create": self._terminal_create,
            "terminal/list": self._terminal_list,
            "terminal/read": self._terminal_read,
            "terminal/resize": self._terminal_resize,
            "terminal/write": self._terminal_write,
            "test/discover": self._test_discover,
            "test/run": self._test_run,
            "thread/archive": self._thread_archive,
            "thread/delete": self._thread_delete,
            "thread/fork": self._thread_fork,
            "thread/list": self._thread_list,
            "thread/model": self._thread_model,
            "thread/rename": self._thread_rename,
            "thread/resume": self._thread_resume,
            "thread/start": self._thread_start,
            "turn/enqueue": self._turn_enqueue,
            "turn/interrupt": self._turn_interrupt,
            "turn/read": self._turn_read,
            "turn/retry": self._turn_retry,
            "turn/start": self._turn_start,
            "turn/steer": self._turn_steer,
            "workflow/interrupt": self._workflow_interrupt,
            "workflow/respond": self._workflow_respond,
            "workflow/retry": self._workflow_retry,
        }

    @property
    def methods(self) -> tuple[str, ...]:
        return tuple(sorted(self._handlers))

    @property
    def client_surface(self) -> ClientSurface:
        return self._client_surface

    def dispatch(self, method: str, params: dict[str, Any]) -> Any:
        handler = self._handlers.get(method)
        if handler is None:
            raise RpcError(-32601, f"method not found: {method}")
        try:
            return handler(Params(params))
        except ApplicationError as error:
            raise RpcError(
                -32000,
                error.user_message,
                {
                    "code": error.code,
                    "retryable": error.retryable,
                    "details": error.details,
                },
            ) from error
        except ConfigError as error:
            raise RpcError(
                -32000,
                str(error),
                {"code": "CONFIG_INVALID", "retryable": False},
            ) from error

    # -- projects, settings, providers, models, presets -------------------

    def _project_list(self, params: Params) -> dict[str, Any]:
        params.only("limit", "offset")
        self.application.threads.reconcile()
        projects = self.application.projects.list(
            limit=params.integer("limit", default=100, minimum=1, maximum=500),
            offset=params.integer("offset", default=0, maximum=1_000_000),
        )
        return {"projects": [project_view(project) for project in projects]}

    def _project_add(self, params: Params) -> dict[str, Any]:
        params.only("path", "displayName", "trustState")
        raw_trust = params.string("trustState", required=False) or TrustState.UNTRUSTED
        try:
            trust = TrustState(raw_trust)
        except ValueError as exc:
            raise InvalidParams("trustState must be untrusted or trusted") from exc
        project = self.application.projects.add(
            str(params.string("path")),
            display_name=params.string("displayName", required=False),
            trust_state=trust,
        )
        return {"project": project_view(project)}

    def _directory_list(self, params: Params) -> dict[str, Any]:
        params.only("path")
        listing = self.application.projects.list_directories(
            params.string("path", required=False, allow_empty=True)
        )
        return directory_listing_view(listing)

    def _project_update(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "displayName", "trustState", "settings")
        raw_trust = params.string("trustState", required=False)
        try:
            trust = TrustState(raw_trust) if raw_trust is not None else None
        except ValueError as exc:
            raise InvalidParams("trustState must be untrusted or trusted") from exc
        project = self.application.projects.update(
            str(params.string("projectId")),
            display_name=params.string("displayName", required=False),
            trust_state=trust,
            settings=params.object("settings", required=False),
        )
        return {"project": project_view(project)}

    def _settings_read(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        return {
            "settings": self.application.settings.read(
                params.string("projectId", required=False)
            )
        }

    def _settings_update(self, params: Params) -> dict[str, Any]:
        params.only(
            "patch", "scope", "projectId", "riskAcknowledged", "expectedRevision"
        )
        patch = dict(params.object("patch") or {})
        security = patch.get("security")
        if (
            isinstance(security, dict)
            and security.get("accessPreset") == "full_access"
            and not params.boolean("riskAcknowledged")
        ):
            raise InvalidParams(
                "riskAcknowledged must be true when selecting full_access"
            )
        settings = self.application.settings.update(
            patch,
            scope=params.string("scope", required=False) or "user",
            project_id=params.string("projectId", required=False),
            expected_revision=params.string("expectedRevision", required=False),
        )
        return {"settings": settings}

    def _provider_list(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        return self.application.llm.list_connections(
            params.string("projectId", required=False)
        )

    def _provider_upsert(self, params: Params) -> dict[str, Any]:
        params.only("connection", "expectedRevision")
        return self.application.llm.upsert(
            dict(params.object("connection") or {}),
            expected_revision=params.string("expectedRevision", required=False),
        )

    def _provider_remove(self, params: Params) -> dict[str, Any]:
        params.only("connectionId", "expectedRevision")
        return self.application.llm.remove(
            str(params.string("connectionId")),
            expected_revision=params.string("expectedRevision", required=False),
        )

    def _provider_logout(self, params: Params) -> dict:
        params.only("connectionId")
        return self.application.llm.logout(str(params.string("connectionId")))

    def _provider_test(self, params: Params) -> dict[str, Any]:
        params.only("connectionId", "projectId", "model", "connection", "mode")
        return self.application.llm.test(
            str(params.string("connectionId")),
            project_id=params.string("projectId", required=False),
            model_id=params.string("model", required=False),
            draft=params.object("connection", required=False),
            mode=params.string("mode", required=False) or "quick",
        )

    def _provider_discover(self, params: Params) -> dict[str, Any]:
        params.only(
            "connectionId", "template", "apiBase", "apiKey", "projectId", "connection"
        )
        return self.application.llm.discover_models(
            connection_id=params.string("connectionId", required=False),
            template=params.string("template", required=False),
            api_base=params.string("apiBase", required=False),
            api_key=params.string("apiKey", required=False),
            project_id=params.string("projectId", required=False),
            draft=params.object("connection", required=False),
        )

    def _model_list(self, params: Params) -> dict[str, Any]:
        params.only("connectionId", "projectId", "refresh")
        return self.application.llm.list_models(
            str(params.string("connectionId")),
            project_id=params.string("projectId", required=False),
            refresh=params.boolean("refresh"),
        )

    def _preset_list(self, params: Params) -> dict[str, Any]:
        """The trust-ranked agent-preset roster for one project's workspace.

        Broken entries ride along with their reason (the dsh roster rule) —
        a picker excludes them, a management surface shows why they failed.
        """
        params.only("projectId")
        project = self.application.projects.read(str(params.string("projectId")))
        return {
            "presets": [
                agent_preset_view(preset)
                for preset in list_agent_presets(project.canonical_path)
            ]
        }

    def _preset_current(self, params: Params) -> dict[str, Any]:
        params.only("threadId")
        thread_id = str(params.string("threadId"))
        session = self.application.session_store.get_session(thread_id)
        if session is None:
            raise ThreadNotFoundError(f"thread not found: {thread_id}")
        stored = session.metadata.get(PRESET_METADATA_KEY)
        return {"agentPreset": stored.get("id") if isinstance(stored, dict) else None}

    def _preset_select(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "agentPreset")
        thread = self.application.threads.set_agent_preset(
            str(params.string("threadId")),
            params.nullable_string("agentPreset"),
        )
        session = self.application.session_store.get_session(thread.id)
        stored = (
            session.metadata.get(PRESET_METADATA_KEY) if session is not None else None
        )
        return {"agentPreset": stored.get("id") if isinstance(stored, dict) else None}

    # -- skills, hooks, MCP ------------------------------------------------

    def _skills_list(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "refresh")
        discovery = self.application.skills.list(
            str(params.string("projectId")),
            force=params.boolean("refresh", default=False),
        )
        return {
            "skills": [skill_info_view(skill) for skill in discovery.skills],
            "warnings": list(discovery.warnings),
            "catalogRevision": discovery.catalog_revision,
            "authoringSkillId": discovery.authoring_skill_id,
        }

    def _skill_read(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "skillId", "name")
        identifier = params.string("skillId", required=False) or params.string(
            "name",
            required=False,
        )
        if identifier is None:
            raise InvalidParams("skillId is required")
        detail = self.application.skills.read(
            str(params.string("projectId")),
            identifier,
        )
        return {"skill": skill_detail_view(detail)}

    def _skills_import(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "path", "scope")
        detail = self.application.skills.import_directory(
            str(params.string("projectId")),
            str(params.string("path")),
            scope=self._skill_scope(params),
        )
        return {"skill": skill_detail_view(detail)}

    def _skills_set_enabled(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "skillId", "enabled", "scope")
        discovery = self.application.skills.set_enabled(
            str(params.string("projectId")),
            str(params.string("skillId")),
            enabled=params.required_boolean("enabled"),
            scope=self._skill_scope(params),
        )
        return {
            "skills": [skill_info_view(skill) for skill in discovery.skills],
            "warnings": list(discovery.warnings),
            "catalogRevision": discovery.catalog_revision,
            "authoringSkillId": discovery.authoring_skill_id,
        }

    def _skills_delete(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "skillId")
        return {
            "removed": self.application.skills.delete(
                str(params.string("projectId")),
                str(params.string("skillId")),
            )
        }

    @staticmethod
    def _skill_scope(params: Params) -> SkillScope:
        try:
            return SkillScope(str(params.string("scope")))
        except ValueError as exc:
            raise InvalidParams("scope must be user or project") from exc

    def _hooks_list(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        discovery = self.application.extensions.hooks(str(params.string("projectId")))
        return hook_discovery_view(discovery)

    def _mcp_list(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        project_id = params.string("projectId", required=False)
        return mcp_inventory_view(self.application.mcp.list(project_id))

    def _mcp_upsert(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "scope", "name", "server")
        inventory = self.application.mcp.upsert(
            project_id=params.string("projectId", required=False),
            scope=str(params.string("scope")),
            name=str(params.string("name")),
            patch=dict(params.object("server") or {}),
        )
        return mcp_inventory_view(inventory)

    def _mcp_remove(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "scope", "name")
        inventory = self.application.mcp.remove(
            project_id=params.string("projectId", required=False),
            scope=str(params.string("scope")),
            name=str(params.string("name")),
        )
        return mcp_inventory_view(inventory)

    def _mcp_presets(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        return mcp_preset_inventory_view(
            self.application.mcp.list_presets(
                params.string("projectId", required=False)
            )
        )

    def _mcp_set_enabled(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "name", "enabled")
        inventory = self.application.mcp.set_enabled(
            str(params.string("name")),
            project_id=params.string("projectId", required=False),
            enabled=params.required_boolean("enabled"),
        )
        return mcp_inventory_view(inventory)

    def _mcp_probe(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "name")
        return mcp_probe_view(
            self.application.mcp.probe(
                str(params.string("name")),
                project_id=params.string("projectId", required=False),
            )
        )

    def _diagnostics_read(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        return {
            "diagnostics": self.application.diagnostics.read(
                params.string("projectId", required=False)
            )
        }

    # -- automations -------------------------------------------------------

    def _automation_list(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "limit", "offset")
        inventory = self.application.automations.list(
            params.string("projectId", required=False),
            limit=params.integer("limit", default=100, minimum=1, maximum=500),
            offset=params.integer("offset", default=0, minimum=0, maximum=None),
        )
        return {
            "automations": [
                automation_view(automation) for automation in inventory.automations
            ],
            "latestRuns": [automation_run_view(run) for run in inventory.latest_runs],
            "schedulerActive": inventory.scheduler_active,
            "executionMode": "requires_live_runtime",
            "hasMore": inventory.has_more,
            "nextOffset": inventory.next_offset,
        }

    def _automation_create(self, params: Params) -> dict[str, Any]:
        params.only(
            "projectId",
            "name",
            "prompt",
            "scheduleKind",
            "intervalSeconds",
            "enabled",
        )
        try:
            schedule_kind = AutomationScheduleKind(str(params.string("scheduleKind")))
        except ValueError as exc:
            raise InvalidParams("scheduleKind must be manual or interval") from exc
        created = self.application.automations.create(
            project_id=str(params.string("projectId")),
            name=str(params.string("name")),
            prompt=str(params.string("prompt")),
            schedule_kind=schedule_kind,
            interval_seconds=params.optional_integer(
                "intervalSeconds",
                minimum=60,
                maximum=31_622_400,
            ),
            enabled=params.boolean("enabled", default=True),
        )
        return {
            "automation": automation_view(created.automation),
            "thread": thread_view(created.thread),
        }

    def _automation_update(self, params: Params) -> dict[str, Any]:
        params.only(
            "automationId",
            "name",
            "prompt",
            "status",
            "scheduleKind",
            "intervalSeconds",
        )
        if not any(
            params.values.get(field) is not None
            for field in (
                "name",
                "prompt",
                "status",
                "scheduleKind",
                "intervalSeconds",
            )
        ):
            raise InvalidParams("automation/update requires at least one changed field")
        raw_status = params.string("status", required=False)
        raw_schedule = params.string("scheduleKind", required=False)
        try:
            status = (
                AutomationActivationStatus(raw_status)
                if raw_status is not None
                else None
            )
        except ValueError as exc:
            raise InvalidParams("status must be enabled or paused") from exc
        try:
            schedule_kind = (
                AutomationScheduleKind(raw_schedule)
                if raw_schedule is not None
                else None
            )
        except ValueError as exc:
            raise InvalidParams("scheduleKind must be manual or interval") from exc
        automation = self.application.automations.update(
            str(params.string("automationId")),
            name=params.string("name", required=False),
            prompt=params.string("prompt", required=False),
            status=status,
            schedule_kind=schedule_kind,
            interval_seconds=params.optional_integer(
                "intervalSeconds",
                minimum=60,
                maximum=31_622_400,
            ),
        )
        return {"automation": automation_view(automation)}

    def _automation_remove(self, params: Params) -> dict[str, bool]:
        params.only("automationId")
        return {
            "removed": self.application.automations.remove(
                str(params.string("automationId"))
            )
        }

    def _automation_run(self, params: Params) -> dict[str, Any]:
        params.only("automationId", "requestId")
        request_id = params.string("requestId", required=False)
        if request_id is not None and len(request_id) > 255:
            raise InvalidParams("requestId must be at most 255 characters")
        execution = self.application.automations.run_now(
            str(params.string("automationId")),
            request_id=request_id,
        )
        return {
            "run": automation_run_view(execution.run),
            "turn": (turn_view(execution.turn) if execution.turn is not None else None),
        }

    def _automation_runs(self, params: Params) -> dict[str, Any]:
        params.only("automationId", "limit", "offset")
        page = self.application.automations.list_runs(
            str(params.string("automationId")),
            limit=params.integer("limit", default=100, minimum=1, maximum=500),
            offset=params.integer("offset", default=0, minimum=0, maximum=None),
        )
        return {
            "runs": [automation_run_view(run) for run in page.runs],
            "hasMore": page.has_more,
            "nextOffset": page.next_offset,
        }

    # -- threads -----------------------------------------------------------

    def _thread_start(self, params: Params) -> dict[str, Any]:
        params.only(
            "projectId",
            "title",
            "mode",
            "connectionId",
            "model",
            "reasoningEffort",
            "contextWindow",
            "workspacePath",
            "parentThreadId",
            "agentPreset",
        )
        raw_mode = params.string("mode", required=False) or ThreadMode.CODE
        try:
            mode = ThreadMode(raw_mode)
        except ValueError as exc:
            raise InvalidParams("unsupported thread mode") from exc
        project_id = str(params.string("projectId"))
        connection_id = params.string("connectionId", required=False)
        model = params.string("model", required=False)
        reasoning_effort = params.string("reasoningEffort", required=False)
        context_window = params.optional_integer(
            "contextWindow",
            minimum=MIN_CONTEXT_WINDOW_TOKENS,
            maximum=MAX_CONTEXT_WINDOW_TOKENS,
        )
        workspace_path = params.string("workspacePath", required=False)
        if context_window is not None:
            # Validate an explicit cap against the model's published window
            # before the thread is persisted, the same way
            # thread/execution/update does; otherwise the first Turn would be
            # the one to reject it.
            project = self.application.projects.read(project_id)
            self.application.llm.resolve(
                workspace_path or project.canonical_path,
                ExecutionSelection(
                    connection_id=connection_id,
                    model_id=model,
                    reasoning_effort=reasoning_effort,
                    context_window=context_window,
                ),
            )
        thread = self.application.threads.start(
            project_id,
            title=str(params.string("title")),
            mode=mode,
            session_kind="tui"
            if self.client_surface is ClientSurface.CLI
            else "headless"
            if self.client_surface is ClientSurface.HEADLESS
            else "desktop",
            inherit_default_preset=self.client_surface is not ClientSurface.HEADLESS,
            connection_id=connection_id,
            model=model,
            reasoning_effort=reasoning_effort,
            context_window=context_window,
            workspace_path=workspace_path,
            parent_thread_id=params.string("parentThreadId", required=False),
            agent_preset=params.string("agentPreset", required=False),
        )
        return {"thread": thread_view(thread)}

    def _thread_list(self, params: Params) -> dict[str, Any]:
        params.only("projectId", "cwd", "includeArchived", "limit", "offset")
        threads = self.application.threads.list(
            params.string("projectId", required=False),
            cwd=params.string("cwd", required=False),
            include_archived=params.boolean("includeArchived"),
            limit=params.integer("limit", default=100, minimum=1, maximum=500),
            offset=params.integer("offset", default=0, maximum=1_000_000),
        )
        return {"threads": [thread_view(thread) for thread in threads]}

    def _thread_resume(self, params: Params) -> dict[str, Any]:
        params.only("sessionId", "workspacePath")
        thread = self.application.threads.resume(
            str(params.string("sessionId")),
            workspace_path=params.string("workspacePath", required=False),
        )
        return {"thread": thread_view(thread)}

    def _thread_rename(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "title")
        thread = self.application.threads.rename(
            str(params.string("threadId")), str(params.string("title"))
        )
        return {"thread": thread_view(thread)}

    def _thread_model(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "connectionId", "model")
        thread_id = str(params.string("threadId"))
        current = self.application.threads.read(thread_id)
        if "connectionId" in params.values:
            connection_id = params.nullable_string("connectionId")
            model = params.nullable_string("model")
            self.application.llm.resolve(
                current.workspace_path,
                ExecutionSelection(
                    connection_id=connection_id,
                    model_id=model,
                    reasoning_effort=current.reasoning_effort,
                    context_window=current.context_window,
                ),
            )
            thread = self.application.threads.set_execution_selection(
                thread_id,
                connection_id=connection_id,
                model=model,
                reasoning_effort=current.reasoning_effort,
            )
        else:
            model = params.nullable_string("model")
            self.application.llm.resolve(
                current.workspace_path,
                ExecutionSelection(
                    connection_id=current.connection_id,
                    model_id=model,
                    reasoning_effort=current.reasoning_effort,
                    context_window=current.context_window,
                ),
            )
            thread = self.application.threads.set_model(
                thread_id,
                model,
            )
        return {"thread": thread_view(thread)}

    def _thread_archive(self, params: Params) -> dict[str, Any]:
        params.only("threadId")
        thread = self.application.threads.archive(str(params.string("threadId")))
        return {"thread": thread_view(thread)}

    def _thread_delete(self, params: Params) -> dict[str, Any]:
        params.only("threadId")
        result = self.application.deletions.delete(str(params.string("threadId")))
        return {
            "threadId": result.thread_id,
            "cleanupPending": result.cleanup_pending,
        }

    def _thread_fork(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "title", "fromMessageIndex")
        thread = self.application.threads.fork(
            str(params.string("threadId")),
            title=params.string("title", required=False),
            from_message_index=params.optional_integer(
                "fromMessageIndex", maximum=10_000_000
            ),
        )
        return {"thread": thread_view(thread)}

    # -- turns -------------------------------------------------------------

    def _turn_start(self, params: Params) -> dict[str, Any]:
        params.only(
            "threadId",
            "prompt",
            "skills",
            "connectionId",
            "model",
            "reasoningEffort",
            "messageId",
        )
        snapshot = self.application.turns.start(
            str(params.string("threadId")),
            prompt=str(params.string("prompt", allow_empty=True)),
            message_id=str(params.string("messageId", allow_empty=True)),
            skill_ids=params.string_array(
                "skills",
                maximum=MAX_SELECTED_SKILLS,
            ),
            connection_id=params.string("connectionId", required=False),
            model=params.string("model", required=False),
            reasoning_effort=params.string("reasoningEffort", required=False),
            client_surface=self.client_surface,
        )
        return self._turn_snapshot(snapshot)

    def _turn_enqueue(self, params: Params) -> dict[str, Any]:
        params.only(
            "threadId",
            "prompt",
            "skills",
            "connectionId",
            "model",
            "reasoningEffort",
            "messageId",
        )
        snapshot = self.application.turns.enqueue(
            str(params.string("threadId")),
            prompt=str(params.string("prompt", allow_empty=True)),
            message_id=str(params.string("messageId", allow_empty=True)),
            skill_ids=params.string_array(
                "skills",
                maximum=MAX_SELECTED_SKILLS,
            ),
            connection_id=params.string("connectionId", required=False),
            model=params.string("model", required=False),
            reasoning_effort=params.string("reasoningEffort", required=False),
            client_surface=self.client_surface,
        )
        return self._turn_snapshot(snapshot)

    def _turn_steer(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "expectedTurnId", "prompt", "messageId")
        thread_id = str(params.string("threadId"))
        expected_turn_id = str(params.string("expectedTurnId"))
        try:
            receipt = self.application.turns.steer(
                thread_id,
                expected_turn_id=expected_turn_id,
                prompt=str(params.string("prompt", allow_empty=True)),
                message_id=str(params.string("messageId", allow_empty=True)),
                client_surface=self.client_surface,
            )
        except TurnNotSteerableError as exc:
            if (
                not exc.crossed_final_input_boundary
                or self.application.turns.wait_until_terminal(expected_turn_id) is None
            ):
                raise
            raise NoActiveTurnError(
                f"thread has no active Turn: {thread_id}",
                details={"threadId": thread_id, "actualTurnId": None},
            ) from exc
        return {
            "messageId": receipt.message_id,
            "delivery": receipt.delivery,
            "deliveryState": "accepted",
            "duplicate": receipt.duplicate,
            "turn": turn_view(receipt.turn),
        }

    def _turn_read(self, params: Params) -> dict[str, Any]:
        params.only("turnId")
        return self._turn_snapshot(
            self.application.turns.read(str(params.string("turnId")))
        )

    def _turn_interrupt(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "turnId")
        accepted, turn = self.application.turns.interrupt(
            str(params.string("threadId")),
            str(params.string("turnId")),
        )
        return {"accepted": accepted, "turn": turn_view(turn)}

    def _turn_retry(self, params: Params) -> dict[str, Any]:
        params.only("turnId", "useCurrentSelection")
        return self._turn_snapshot(
            self.application.turns.retry(
                str(params.string("turnId")),
                use_current_selection=params.boolean("useCurrentSelection"),
            )
        )

    # -- workflows, approvals, events --------------------------------------

    def _workflow_interrupt(self, params: Params) -> dict[str, Any]:
        params.only("workflowRunId")
        accepted, run = self.application.workflows.interrupt(
            str(params.string("workflowRunId"))
        )
        return {"accepted": accepted, "workflow": workflow_view(run)}

    def _workflow_retry(self, params: Params) -> dict[str, Any]:
        params.only("workflowRunId")
        return self._workflow_snapshot(
            self.application.workflows.retry(str(params.string("workflowRunId")))
        )

    def _workflow_respond(self, params: Params) -> dict[str, Any]:
        params.only("workflowRunId", "interactionId", "response")
        run = self.application.workflows.respond(
            str(params.string("workflowRunId")),
            interaction_id=str(params.string("interactionId")),
            response=params.object("response") or {},
        )
        return {"workflow": workflow_view(run)}

    def _approval_respond(self, params: Params) -> dict[str, Any]:
        params.only("approvalId", "decision", "message")
        raw_decision = str(params.string("decision"))
        try:
            decision = ApprovalStatus(raw_decision)
        except ValueError as exc:
            raise InvalidParams(
                "decision must be approved_once, approved_session, or denied"
            ) from exc
        if decision not in {
            ApprovalStatus.APPROVED_ONCE,
            ApprovalStatus.APPROVED_SESSION,
            ApprovalStatus.DENIED,
        }:
            raise InvalidParams(
                "decision must be approved_once, approved_session, or denied"
            )
        approval = self.application.approvals.respond(
            str(params.string("approvalId")),
            decision=decision,
            message=params.string("message", required=False),
        )
        return {"approval": approval_view(approval)}

    def _event_replay(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "after", "limit", "through")
        thread_id = str(params.string("threadId"))
        self.application.threads.read(thread_id)
        page = self.application.events.replay_page(
            thread_id,
            after=params.integer("after", default=0, maximum=2**63 - 1),
            limit=params.integer("limit", default=500, minimum=1, maximum=1000),
            through=params.optional_integer("through", maximum=2**63 - 1),
        )
        return {
            "events": [event_view(event) for event in page.events],
            "nextAfter": page.next_after,
            "hasMore": page.has_more,
            "headSequence": page.head_sequence,
        }

    # -- files and git -----------------------------------------------------

    def _file_list(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "path", "depth", "limit")
        entries, truncated = self.application.files.list(
            str(params.string("threadId")),
            path=str(params.string("path", required=False, allow_empty=True) or ""),
            depth=params.integer("depth", default=2, minimum=1, maximum=8),
            limit=params.integer("limit", default=750, minimum=1, maximum=750),
        )
        return {
            "entries": [file_entry_view(entry) for entry in entries],
            "truncated": truncated,
        }

    def _file_read(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "path", "maxBytes")
        content = self.application.files.read(
            str(params.string("threadId")),
            str(params.string("path")),
            max_bytes=params.integer(
                "maxBytes", default=128 * 1024, minimum=1, maximum=128 * 1024
            ),
        )
        return {"file": file_content_view(content)}

    def _file_write(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "path", "content", "expectedSha256")
        content = self.application.files.write(
            str(params.string("threadId")),
            str(params.string("path")),
            str(params.string("content", allow_empty=True)),
            expected_sha256=params.string("expectedSha256", required=False),
        )
        return {"file": file_content_view(content)}

    def _git_status(self, params: Params) -> dict[str, Any]:
        params.only("threadId")
        return {
            "status": git_status_view(
                self.application.git.status(str(params.string("threadId")))
            )
        }

    def _git_diff(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "scope", "path")
        diffs = self.application.git.diff(
            str(params.string("threadId")),
            scope=params.string("scope", required=False) or "all",
            path=params.string("path", required=False),
        )
        return {"files": [file_diff_view(file_diff) for file_diff in diffs]}

    def _git_discard(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "path", "expectedRevision")
        path = self.application.git.discard(
            str(params.string("threadId")),
            str(params.string("path")),
            str(params.string("expectedRevision")),
        )
        return {"discarded": True, "path": path}

    # -- terminals, tests, dictation ---------------------------------------

    def _terminal_create(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "columns", "rows")
        info = self.application.terminals.create(
            str(params.string("threadId")),
            columns=params.integer("columns", default=100, minimum=20, maximum=500),
            rows=params.integer("rows", default=30, minimum=5, maximum=200),
        )
        return {"terminal": terminal_info_view(info)}

    def _terminal_list(self, params: Params) -> dict[str, Any]:
        params.only("threadId")
        return {
            "terminals": self.application.terminals.list(str(params.string("threadId")))
        }

    def _terminal_read(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "terminalId", "offset", "limit", "through")
        return self.application.terminals.read(
            str(params.string("threadId")),
            str(params.string("terminalId")),
            offset=params.integer("offset", default=0, maximum=2**53 - 1),
            limit=params.integer(
                "limit", default=16 * 1024, minimum=4, maximum=64 * 1024
            ),
            through=params.optional_integer("through", maximum=2**53 - 1),
        )

    def _terminal_write(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "terminalId", "data")
        written = self.application.terminals.write(
            str(params.string("threadId")),
            str(params.string("terminalId")),
            str(params.string("data", allow_empty=True)),
        )
        return {"written": written}

    def _terminal_resize(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "terminalId", "columns", "rows")
        info = self.application.terminals.resize(
            str(params.string("threadId")),
            str(params.string("terminalId")),
            columns=params.integer("columns", default=100, minimum=20, maximum=500),
            rows=params.integer("rows", default=30, minimum=5, maximum=200),
        )
        return {"terminal": terminal_info_view(info)}

    def _terminal_close(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "terminalId")
        return {
            "accepted": self.application.terminals.close(
                str(params.string("threadId")), str(params.string("terminalId"))
            )
        }

    def _test_discover(self, params: Params) -> dict[str, Any]:
        params.only("threadId")
        commands = self.application.tests.discover(str(params.string("threadId")))
        return {"commands": [test_command_view(command) for command in commands]}

    def _test_run(self, params: Params) -> dict[str, Any]:
        params.only("threadId", "turnId", "commandId", "timeoutSeconds")
        result = self.application.tests.run(
            str(params.string("threadId")),
            str(params.string("turnId")),
            str(params.string("commandId")),
            timeout_seconds=params.integer(
                "timeoutSeconds", default=300, minimum=1, maximum=1800
            ),
        )
        return {
            "item": item_view(result.item),
            "command": test_command_view(result.command),
            "exitCode": result.exit_code,
            "timedOut": result.timed_out,
            "durationMs": result.duration_ms,
            "stdout": result.stdout,
            "stderr": result.stderr,
            "outputTruncated": result.output_truncated,
        }

    def _dictation_status(self, params: Params) -> dict[str, Any]:
        params.only("projectId")
        return self.application.dictation.status(
            project_id=params.string("projectId", required=False)
        )

    def _dictation_transcribe(self, params: Params) -> dict[str, Any]:
        params.only("audio", "mimeType", "language", "projectId")
        language = (
            params.nullable_string("language") if "language" in params.values else None
        )
        return self.application.dictation.transcribe(
            audio=str(params.string("audio")),
            mime_type=str(params.string("mimeType")),
            language=language,
            project_id=params.string("projectId", required=False),
        )

    @staticmethod
    def _turn_snapshot(snapshot: Any) -> dict[str, Any]:
        return {
            "turn": turn_view(snapshot.turn),
            "items": [item_view(item) for item in snapshot.items],
            "approvals": [approval_view(approval) for approval in snapshot.approvals],
        }

    @staticmethod
    def _workflow_snapshot(snapshot: Any) -> dict[str, Any]:
        return {
            "workflow": workflow_view(snapshot.run),
            "turn": turn_view(snapshot.turn),
            "items": [item_view(item) for item in snapshot.items],
            "artifacts": [artifact_view(artifact) for artifact in snapshot.artifacts],
        }
