"""Remote providers: fail closed without credentials, contract unchanged.

`runpod` / `daytona` adapters never touch the network in this build: without
their API key in the environment they deny with a named reason. With a key
they still refuse to dispatch until the transport is implemented and tested
- an honest `transport_not_implemented` beats a fake success.

`opencode` provider builds the exact OpenCode CLI invocation used by the
Sancho whole-corpus runner; command construction is unit-tested, execution
is opt-in (it spends model quota).
"""

from __future__ import annotations

import os
import shutil
import subprocess
from datetime import datetime, timezone
from hashlib import sha256

from .contracts import JobResult, JobSpec
from .policy import decide
from .providers import PlacementDenied

_ENV_KEYS = {"runpod": "RUNPOD_API_KEY", "daytona": "DAYTONA_API_KEY"}


class CloudProvider:
    """Fail-closed cloud adapter. No network in this build, by design."""

    def __init__(self, name: str) -> None:
        if name not in _ENV_KEYS:
            raise ValueError(f"unknown cloud provider {name!r}")
        self.name = name

    def run(self, spec: JobSpec) -> JobResult:
        decision = decide(provider=self.name, data_class=spec.data_class.value)
        if not decision.allowed:
            raise PlacementDenied(f"{decision.reason_code}: {decision.message}")
        env_key = _ENV_KEYS[self.name]
        if not os.environ.get(env_key):
            raise PlacementDenied(f"missing_credentials: {env_key} is not set for provider {self.name}")
        raise PlacementDenied(
            f"transport_not_implemented: {self.name} dispatch lands with the T06 transport spike; refusing to fake it"
        )


class OpencodeProvider:
    """Runs a job prompt through the OpenCode CLI (free-tier models only)."""

    name = "opencode"

    def __init__(self, model: str = "opencode/subq-savant-1.4-free") -> None:
        self.model = model

    def build_command(self, spec: JobSpec, prompt: str) -> list[str]:
        return [
            "opencode",
            "run",
            "--archived",
            "--format",
            "json",
            "-m",
            self.model,
            "--session",
            f"spml-{spec.job_id}",
            prompt,
        ]

    def run(self, spec: JobSpec, prompt: str = "") -> JobResult:
        decision = decide(provider=self.name, data_class=spec.data_class.value)
        if not decision.allowed:
            raise PlacementDenied(f"{decision.reason_code}: {decision.message}")
        binary = shutil.which("opencode")
        if binary is None:
            raise PlacementDenied("tool_not_found: 'opencode' is not on PATH")
        started = datetime.now(timezone.utc)
        proc = subprocess.run(
            self.build_command(spec, prompt or f"job {spec.job_id}"),
            capture_output=True,
            timeout=spec.timeout_seconds,
            check=False,
        )
        finished = datetime.now(timezone.utc)
        return JobResult(
            job_id=spec.job_id,
            exit_code=proc.returncode,
            provider=self.name,
            image_digest=spec.image_digest,
            stdout_sha256=sha256(proc.stdout).hexdigest(),
            started_at=started,
            finished_at=finished,
        )
