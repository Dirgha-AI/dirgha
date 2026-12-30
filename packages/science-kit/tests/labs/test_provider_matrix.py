"""Provider x data-class matrix across every registered provider.

Policy grid: 7 registered providers x 4 registered data classes = 28 cells.
Each cell is asserted against the explicit expectation table below (not
against ``decide`` itself), so a silent policy flip fails here.

Dispatch coverage in this build (adapters that actually exist):
- local-process: real harmless ``echo`` run              4/4 data classes
- opencode:      OpenCode CLI subprocess faked           4/4 data classes
- runpod:        4 data classes x 2 credential states = 8 cases
- daytona:       4 data classes x 2 credential states = 8 cases
- fake:          deterministic test double               4/4 data classes
- local-container, self-hosted-k8s: registered in policy but no adapter
  class exists in this build, so those cells are policy-only.
  ``test_adapter_coverage_is_explicit`` fails if the registered set changes
  without this file learning about it.

Cloud adapters must deny with a named reason (policy, missing credentials, or
an honest ``transport_not_implemented``) and never return a JobResult.
Counts are always quoted with their denominator; no bare percentages.
"""

from __future__ import annotations

import hashlib
import shutil
from types import SimpleNamespace

import pytest

import dirgha_science.labs.providers_cloud as providers_cloud
from dirgha_science.labs.contracts import DataClass, JobSpec
from dirgha_science.labs.policy import (
    CLOUD_PROVIDERS,
    DATA_CLASSES,
    PROVIDERS,
    decide,
)
from dirgha_science.labs.providers import (
    FakeProvider,
    LocalProcessProvider,
    PlacementDenied,
)
from dirgha_science.labs.scheduler import BatchDenied, run_batch

DATA_CLASS_VALUES = [member.value for member in DataClass]

# Provider-side env var each cloud adapter checks before it will even consider
# transport. Written literally here so a rename in the adapter is caught.
CLOUD_ENV = {"runpod": "RUNPOD_API_KEY", "daytona": "DAYTONA_API_KEY"}

# Explicit expectation table: one row per registered provider, one reason code
# per registered data class. "allowed" is the only code that permits dispatch.
_ALLOWED_ROW = {
    "public": "allowed",
    "deidentified": "allowed",
    "personal": "allowed",
    "clinical": "allowed",
}
EXPECTED_REASON: dict[str, dict[str, str]] = {
    # local kind: every registered data class is allowed
    "local-process": dict(_ALLOWED_ROW),
    "local-container": dict(_ALLOWED_ROW),
    "opencode": dict(_ALLOWED_ROW),
    "fake": dict(_ALLOWED_ROW),
    # self-hosted kind: every registered data class is allowed
    "self-hosted-k8s": dict(_ALLOWED_ROW),
    # cloud kind: public only; deidentified needs a contract that does not
    # exist yet; personal/clinical are prohibited outright
    "runpod": {
        "public": "allowed",
        "deidentified": "contract_required",
        "personal": "placement_prohibited",
        "clinical": "placement_prohibited",
    },
    "daytona": {
        "public": "allowed",
        "deidentified": "contract_required",
        "personal": "placement_prohibited",
        "clinical": "placement_prohibited",
    },
}

POLICY_CELLS = [
    (provider, data_class, reason)
    for provider, row in EXPECTED_REASON.items()
    for data_class, reason in row.items()
]

# Providers that actually have an adapter class in this build, and those that
# are policy-registered only. Split is asserted, never assumed.
ADAPTER_PROVIDERS = ("local-process", "opencode", "runpod", "daytona", "fake")
POLICY_ONLY_PROVIDERS = ("local-container", "self-hosted-k8s")


def _spec(
    *,
    job_id: str = "job-matrix",
    data_class: DataClass = DataClass.PUBLIC,
    tool: str = "echo",
    inputs: list[str] | None = None,
) -> JobSpec:
    return JobSpec(
        job_id=job_id,
        tool=tool,
        image_digest="sha256:matrix",
        inputs=[] if inputs is None else inputs,
        data_class=data_class,
        timeout_seconds=10,
    )


# ---------------------------------------------------------------------------
# Policy grid: 28 cells
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("provider", "data_class", "reason_code"),
    POLICY_CELLS,
    ids=[f"{provider}-{data_class}" for provider, data_class, _ in POLICY_CELLS],
)
def test_policy_matrix_cell(provider: str, data_class: str, reason_code: str) -> None:
    decision = decide(provider=provider, data_class=data_class)
    assert decision.reason_code == reason_code, (provider, data_class)
    assert decision.allowed is (reason_code == "allowed")
    assert decision.provider == provider
    assert decision.data_class == data_class


def test_grid_covers_every_registered_provider_and_data_class() -> None:
    cells = {(provider, data_class) for provider, data_class, _ in POLICY_CELLS}
    expected = {(provider, data_class) for provider in PROVIDERS for data_class in DATA_CLASSES}
    assert cells == expected
    assert len(POLICY_CELLS) == len(PROVIDERS) * len(DATA_CLASSES) == 7 * 4 == 28
    assert len(cells) == len(POLICY_CELLS)  # no duplicated cell


def test_policy_data_classes_match_contract_enum() -> None:
    assert DATA_CLASSES == {member.value for member in DataClass}


@pytest.mark.parametrize("provider", sorted(PROVIDERS))
def test_public_is_allowed_on_every_registered_provider(provider: str) -> None:
    assert decide(provider=provider, data_class="public").allowed


@pytest.mark.parametrize("provider", sorted(CLOUD_PROVIDERS))
@pytest.mark.parametrize("data_class", ["personal", "clinical"])
def test_personal_and_clinical_never_placed_on_cloud(provider: str, data_class: str) -> None:
    decision = decide(provider=provider, data_class=data_class)
    assert decision.allowed is False
    assert decision.reason_code == "placement_prohibited"


# ---------------------------------------------------------------------------
# Unknown provider / unknown data class deny closed
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("provider", ["mystery-cloud", "", "RUNPOD", "local_process"])
def test_unknown_provider_denies(provider: str) -> None:
    decision = decide(provider=provider, data_class="public")
    assert decision.allowed is False
    assert decision.reason_code == "unknown_provider"


@pytest.mark.parametrize("data_class", ["secret", "", "PUBLIC", "phi"])
def test_unknown_data_class_denies(data_class: str) -> None:
    decision = decide(provider="local-process", data_class=data_class)
    assert decision.allowed is False
    assert decision.reason_code == "unknown_data_class"


# ---------------------------------------------------------------------------
# Coverage bookkeeping: the grid above spans policy; adapters span 5 of 7
# ---------------------------------------------------------------------------


def test_adapter_coverage_is_explicit() -> None:
    assert set(ADAPTER_PROVIDERS).isdisjoint(POLICY_ONLY_PROVIDERS)
    assert set(ADAPTER_PROVIDERS) | set(POLICY_ONLY_PROVIDERS) == set(PROVIDERS)
    assert len(ADAPTER_PROVIDERS) + len(POLICY_ONLY_PROVIDERS) == len(PROVIDERS) == 7
    assert CLOUD_PROVIDERS == {"runpod", "daytona"}
    assert CLOUD_PROVIDERS <= set(ADAPTER_PROVIDERS)
    assert set(CLOUD_ENV) == set(CLOUD_PROVIDERS)


# ---------------------------------------------------------------------------
# local-process: harmless real subprocess
# ---------------------------------------------------------------------------


@pytest.mark.skipif(shutil.which("echo") is None, reason="echo not on PATH")
@pytest.mark.parametrize("data_class", DATA_CLASS_VALUES)
def test_local_process_dispatches_harmless_tool(data_class: str) -> None:
    spec = _spec(data_class=DataClass(data_class), tool="echo", inputs=["matrix-ok"])
    result = LocalProcessProvider().run(spec)
    assert result.provider == "local-process"
    assert result.job_id == spec.job_id
    assert result.image_digest == spec.image_digest
    assert result.exit_code == 0
    assert result.stdout_sha256 == hashlib.sha256(b"matrix-ok\n").hexdigest()


# ---------------------------------------------------------------------------
# opencode: execution faked at the subprocess boundary
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("data_class", DATA_CLASS_VALUES)
def test_opencode_dispatches_through_cli(monkeypatch, data_class: str) -> None:
    spawned: list[tuple[list[str], dict]] = []

    def fake_run(command, **kwargs):
        spawned.append((list(command), dict(kwargs)))
        return SimpleNamespace(returncode=0, stdout=b"opencode-done\n")

    monkeypatch.setattr(providers_cloud.shutil, "which", lambda _: "/usr/bin/opencode")
    monkeypatch.setattr(providers_cloud.subprocess, "run", fake_run)

    provider = providers_cloud.OpencodeProvider()
    spec = _spec(data_class=DataClass(data_class))
    result = provider.run(spec, prompt="matrix prompt")

    assert result.provider == "opencode"
    assert result.job_id == spec.job_id
    assert result.image_digest == spec.image_digest
    assert result.exit_code == 0
    assert result.stdout_sha256 == hashlib.sha256(b"opencode-done\n").hexdigest()
    assert len(spawned) == 1
    command, kwargs = spawned[0]
    assert command == provider.build_command(spec, "matrix prompt")
    assert kwargs["timeout"] == spec.timeout_seconds
    assert kwargs["check"] is False
    assert "shell" not in kwargs


# ---------------------------------------------------------------------------
# fake: deterministic test double
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("data_class", DATA_CLASS_VALUES)
def test_fake_provider_records_every_allowed_class(data_class: str) -> None:
    provider = FakeProvider()
    spec = _spec(data_class=DataClass(data_class))
    first = provider.run(spec)
    second = provider.run(spec)

    assert provider.calls == [spec, spec]
    assert first.provider == second.provider == "fake"
    assert first.exit_code == second.exit_code == 0
    assert first.stdout_sha256 == second.stdout_sha256 == hashlib.sha256(b"ok\n").hexdigest()


# ---------------------------------------------------------------------------
# runpod / daytona: with and without credentials, never a fake success
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "with_credentials", [False, True], ids=["no-credentials", "with-credentials"]
)
@pytest.mark.parametrize("provider_name", sorted(CLOUD_PROVIDERS))
@pytest.mark.parametrize("data_class", DATA_CLASS_VALUES)
def test_cloud_adapter_never_fakes_dispatch(
    monkeypatch, provider_name: str, data_class: str, with_credentials: bool
) -> None:
    for env_key in CLOUD_ENV.values():
        monkeypatch.delenv(env_key, raising=False)
    if with_credentials:
        monkeypatch.setenv(CLOUD_ENV[provider_name], "matrix-test-key-not-used")

    spawned: list[tuple] = []

    def fake_run(*args, **kwargs):
        spawned.append((args, kwargs))
        return SimpleNamespace(returncode=0, stdout=b"")

    monkeypatch.setattr(providers_cloud.subprocess, "run", fake_run)

    provider = providers_cloud.CloudProvider(provider_name)
    spec = _spec(data_class=DataClass(data_class))
    decision = decide(provider=provider_name, data_class=data_class)

    with pytest.raises(PlacementDenied) as excinfo:
        provider.run(spec)

    message = str(excinfo.value)
    assert spawned == []  # no process was ever spawned
    if not decision.allowed:
        # Policy denies before credentials are even consulted.
        assert message.startswith(decision.reason_code)
    elif with_credentials:
        # Honest refusal: a key alone must not become a fake cloud success.
        assert message.startswith("transport_not_implemented")
    else:
        assert message.startswith("missing_credentials")
        assert CLOUD_ENV[provider_name] in message


def test_cloud_provider_rejects_unregistered_name() -> None:
    with pytest.raises(ValueError):
        providers_cloud.CloudProvider("mystery-cloud")


# ---------------------------------------------------------------------------
# Scheduler: a denied batch dispatches nothing
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    ("provider_name", "data_class", "reason_code"),
    [
        ("runpod", "deidentified", "contract_required"),
        ("runpod", "personal", "placement_prohibited"),
        ("runpod", "clinical", "placement_prohibited"),
        ("daytona", "deidentified", "contract_required"),
        ("daytona", "personal", "placement_prohibited"),
        ("daytona", "clinical", "placement_prohibited"),
        ("mystery-cloud", "public", "unknown_provider"),
    ],
)
def test_denied_batch_dispatches_nothing(
    provider_name: str, data_class: str, reason_code: str
) -> None:
    provider = FakeProvider()
    provider.name = provider_name  # scheduler prechecks the provider's name
    specs = [
        _spec(job_id="job-public", data_class=DataClass.PUBLIC),
        _spec(job_id="job-target", data_class=DataClass(data_class)),
    ]

    with pytest.raises(BatchDenied) as excinfo:
        run_batch(specs, provider, max_parallel=2)

    assert provider.calls == []
    assert any(reason_code in entry for entry in excinfo.value.denied)


def test_allowed_public_batch_on_cloud_does_dispatch() -> None:
    # Control for the denied-batch test: the precheck does not block allowed
    # work, so an empty provider.calls above means denial, not a dead path.
    provider = FakeProvider()
    provider.name = "runpod"
    specs = [_spec(job_id="job-b"), _spec(job_id="job-a")]
    results = run_batch(specs, provider, max_parallel=2)
    assert [result.job_id for result in results] == ["job-a", "job-b"]
    assert len(provider.calls) == 2
