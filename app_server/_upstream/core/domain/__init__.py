"""UI- and transport-independent product domain."""

from app_server._upstream.core.domain.approval import (
    Approval,
    ApprovalCategory,
    ApprovalGrant,
    ApprovalStatus,
)
from app_server._upstream.core.domain.artifact import Artifact
from app_server._upstream.core.domain.automation import (
    Automation,
    AutomationActivationStatus,
    AutomationOccurrence,
    AutomationRevision,
    AutomationRun,
    AutomationRunStatus,
    AutomationScheduleKind,
    AutomationStatus,
    AutomationTrigger,
)
from app_server._upstream.core.domain.event import DomainEvent
from app_server._upstream.core.domain.execution_permission import ExecutionPermissionMode
from app_server._upstream.core.domain.execution_profile import ExecutionProfile, ExecutionSelection
from app_server._upstream.core.domain.execution_security import (
    ApprovalPolicy,
    ExecutionAccessPreset,
    ExecutionPermissionRuleAction,
    ExecutionPermissionRuleSnapshot,
    ExecutionPermissionRuleSource,
    ExecutionSecurityProfile,
    FilesystemScope,
    normalize_permission_rules,
    project_permission_rules,
    security_permission_rules,
)
from app_server._upstream.core.domain.item import Item, ItemKind, ItemStatus
from app_server._upstream.core.domain.message_provenance import (
    ClientSurface,
    TurnInputDelivery,
    TurnInputSource,
)
from app_server._upstream.core.domain.project import Project, TrustState
from app_server._upstream.core.domain.runtime_coordination import (
    ExecutionClass,
    ResourceClaim,
    ResourceLease,
    RuntimeWorker,
)
from app_server._upstream.core.domain.thread import Thread, ThreadMode, ThreadStatus
from app_server._upstream.core.domain.thread_goal import (
    GoalDecisionSource,
    GoalEvidenceRef,
    GoalOutcome,
    ThreadGoal,
    ThreadGoalStatus,
)
from app_server._upstream.core.domain.turn import Turn, TurnExecutor, TurnStatus
from app_server._upstream.core.domain.workflow import WorkflowRun, WorkflowStatus

__all__ = [
    "Approval",
    "ApprovalCategory",
    "ApprovalGrant",
    "ApprovalPolicy",
    "ApprovalStatus",
    "Artifact",
    "Automation",
    "AutomationActivationStatus",
    "AutomationOccurrence",
    "AutomationRevision",
    "AutomationRun",
    "AutomationRunStatus",
    "AutomationScheduleKind",
    "AutomationStatus",
    "AutomationTrigger",
    "ClientSurface",
    "DomainEvent",
    "ExecutionAccessPreset",
    "ExecutionClass",
    "ExecutionPermissionMode",
    "ExecutionPermissionRuleAction",
    "ExecutionPermissionRuleSnapshot",
    "ExecutionPermissionRuleSource",
    "ExecutionProfile",
    "ExecutionSecurityProfile",
    "ExecutionSelection",
    "FilesystemScope",
    "GoalDecisionSource",
    "GoalEvidenceRef",
    "GoalOutcome",
    "Item",
    "ItemKind",
    "ItemStatus",
    "Project",
    "ResourceClaim",
    "ResourceLease",
    "RuntimeWorker",
    "Thread",
    "ThreadGoal",
    "ThreadGoalStatus",
    "ThreadMode",
    "ThreadStatus",
    "TrustState",
    "Turn",
    "TurnExecutor",
    "TurnInputDelivery",
    "TurnInputSource",
    "TurnStatus",
    "WorkflowRun",
    "WorkflowStatus",
    "normalize_permission_rules",
    "project_permission_rules",
    "security_permission_rules",
]
