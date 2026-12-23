"""JobSpec / JobResult contracts.

Mirror of `packages/contracts/schema/*.schema.json` - the schema files are the
source of truth; these pydantic models validate against the same field sets.
Never copy a schema into a second place: extend the JSON Schema first, then
update the model and its roundtrip test in the same commit.
"""

from __future__ import annotations

from datetime import datetime
from enum import Enum

from pydantic import BaseModel, ConfigDict, Field


class DataClass(str, Enum):
    PUBLIC = "public"
    DEIDENTIFIED = "deidentified"
    PERSONAL = "personal"
    CLINICAL = "clinical"


class ReplayLevel(str, Enum):
    OFFLINE = "offline"
    RECORDED_RESPONSE = "recorded_response"
    RECORDED_CORPUS = "recorded_corpus"


class JobSpec(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: str = Field(min_length=1)
    tool: str = Field(min_length=1)
    image_digest: str = Field(min_length=1)
    inputs: list[str] = Field(default_factory=list)
    data_class: DataClass
    provider_hint: str | None = None
    timeout_seconds: int = Field(default=600, ge=1)
    max_parallel: int = Field(default=1, ge=1, le=256)
    replay_level: ReplayLevel = ReplayLevel.OFFLINE
    budget_tokens: int | None = Field(default=None, ge=0)
    seed: int | None = None


class JobResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    job_id: str = Field(min_length=1)
    exit_code: int
    provider: str = Field(min_length=1)
    image_digest: str = Field(min_length=1)
    stdout_sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    artifacts: list[str] = Field(default_factory=list)
    usage: dict[str, int] = Field(default_factory=dict)
    attestation: str | None = None
    started_at: datetime
    finished_at: datetime
