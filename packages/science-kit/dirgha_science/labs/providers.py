"""Sandbox providers behind the JobSpec/JobResult contract.

`local-process` is the default provider: it runs the job's tool directly (no
shell), in a fresh temp workdir, with a timeout, and hashes stdout. Cloud
providers land in T06 as fail-closed adapters; the contract does not change.
"""

from __future__ import annotations

import hashlib
import shutil
import subprocess
import tempfile
from collections.abc import Iterable
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol

from .contracts import JobResult, JobSpec
from .policy import decide


class Provider(Protocol):
    name: str

    def run(self, spec: JobSpec) -> JobResult: ...


def _now() -> datetime:
    return datetime.now(timezone.utc)


class PlacementDenied(RuntimeError):
    pass


def _sha256_path(path: Path) -> str:
    if path.is_dir():
        digest = hashlib.sha256()
        for child in sorted(p for p in path.rglob("*") if p.is_file()):
            digest.update(str(child.relative_to(path)).encode())
            digest.update(b"\0")
            digest.update(child.read_bytes())
            digest.update(b"\0")
        return digest.hexdigest()
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            digest.update(chunk)
    return digest.hexdigest()


class LocalProcessProvider:
    name = "local-process"

    def run(
        self, spec: JobSpec, readonly_paths: Iterable[str | Path] = ()
    ) -> JobResult:
        decision = decide(provider=self.name, data_class=spec.data_class.value)
        if not decision.allowed:
            raise PlacementDenied(f"{decision.reason_code}: {decision.message}")
        executable = shutil.which(spec.tool)
        if executable is None:
            raise PlacementDenied(f"tool_not_found: {spec.tool!r} is not on PATH")

        # Snapshot read-only inputs before dispatch. A missing input is a
        # placement failure, raised before the tool is ever spawned.
        readonly: list[tuple[str, Path]] = []
        seen: set[str] = set()
        for raw in readonly_paths:
            original = str(raw)
            if original in seen:
                continue
            seen.add(original)
            readonly.append((original, Path(raw)))
        before: dict[str, str] = {}
        for original, path in readonly:
            if not path.exists():
                raise PlacementDenied(f"readonly_input_missing:{original}")
            before[original] = _sha256_path(path)

        started = _now()
        with tempfile.TemporaryDirectory(prefix=f"spml-{spec.job_id}-") as tmp:
            try:
                proc = subprocess.run(
                    [executable, *spec.inputs],
                    cwd=tmp,
                    capture_output=True,
                    timeout=spec.timeout_seconds,
                    check=False,
                )
                exit_code = proc.returncode
                stdout = proc.stdout
            except subprocess.TimeoutExpired as exc:
                exit_code = 124
                stdout = exc.stdout or b""
            artifacts = sorted(p.name for p in Path(tmp).iterdir() if p.is_file())
        finished = _now()

        # Re-hash read-only inputs after the run. The recorded exit code is
        # left untouched; mutation is reported side-band via usage/artifacts.
        # JobResult.usage is dict[str, int] per the contract/schema, so the
        # flag value is the integer 1.
        usage: dict[str, int] = {}
        if readonly:
            mutated: list[str] = []
            for original, path in readonly:
                try:
                    changed = (
                        not path.exists() or _sha256_path(path) != before[original]
                    )
                except OSError:
                    changed = True
                if changed:
                    mutated.append(original)
            if mutated:
                usage["input_mutated"] = 1
                artifacts.extend(f"INPUT_MUTATED:{original}" for original in mutated)
            else:
                usage["inputs_intact"] = 1

        return JobResult(
            job_id=spec.job_id,
            exit_code=exit_code,
            provider=self.name,
            image_digest=spec.image_digest,
            stdout_sha256=hashlib.sha256(stdout).hexdigest(),
            artifacts=artifacts,
            usage=usage,
            started_at=started,
            finished_at=finished,
        )


class FakeProvider:
    """Deterministic provider for tests: no processes, canned result."""

    name = "fake"

    def __init__(self, exit_code: int = 0, stdout: bytes = b"ok\n") -> None:
        self._exit_code = exit_code
        self._stdout = stdout
        self.calls: list[JobSpec] = []

    def run(self, spec: JobSpec) -> JobResult:
        self.calls.append(spec)
        now = _now()
        return JobResult(
            job_id=spec.job_id,
            exit_code=self._exit_code,
            provider=self.name,
            image_digest=spec.image_digest,
            stdout_sha256=hashlib.sha256(self._stdout).hexdigest(),
            started_at=now,
            finished_at=now,
        )
