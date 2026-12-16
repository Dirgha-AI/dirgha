"""SQLite persistence for the product domain."""

from app_server._upstream.core.persistence.database import Database, default_database_path
from app_server._upstream.core.persistence.automation_repository import (
    AutomationOccurrenceRepository,
    AutomationRepository,
    AutomationRevisionRepository,
    AutomationRunRepository,
)
from app_server._upstream.core.persistence.coordination_repository import RuntimeCoordinationRepository
from app_server._upstream.core.persistence.event_repository import EventRepository
from app_server._upstream.core.persistence.errors import PersistenceConflictError
from app_server._upstream.core.persistence.execution_repository import (
    ApprovalGrantRepository,
    ApprovalRepository,
    ItemRepository,
    TurnRepository,
)
from app_server._upstream.core.persistence.legacy_import_repository import LegacyImportRepository
from app_server._upstream.core.persistence.project_repository import ProjectRepository
from app_server._upstream.core.persistence.thread_repository import ThreadRepository
from app_server._upstream.core.persistence.workflow_repository import ArtifactRepository, WorkflowRepository

__all__ = [
    "ApprovalRepository",
    "ApprovalGrantRepository",
    "ArtifactRepository",
    "AutomationRepository",
    "AutomationOccurrenceRepository",
    "AutomationRevisionRepository",
    "AutomationRunRepository",
    "Database",
    "EventRepository",
    "ItemRepository",
    "LegacyImportRepository",
    "PersistenceConflictError",
    "ProjectRepository",
    "RuntimeCoordinationRepository",
    "ThreadRepository",
    "TurnRepository",
    "WorkflowRepository",
    "default_database_path",
]
