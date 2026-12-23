"""Clean-room medical skill registry + routing (Apache-2.0).

Named medical skills with typed inputs/outputs, routed per task.
Handlers here are honest lite implementations over numpy/stdlib; heavy
backends (MONAI/PyRadiomics/lifelines) plug in behind the same SkillSpec
interface when installed by the user — see docs/ALTERNATIVES.md.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Callable


class SkillError(ValueError):
    pass


@dataclass(frozen=True)
class SkillSpec:
    name: str
    handler: Callable[..., Any]
    input_kind: str
    output_kind: str
    licence_note: str = "clean-room implementation in this repo (Apache-2.0)"
    requires: tuple[str, ...] = ()


class SkillRegistry:
    def __init__(self) -> None:
        self._skills: dict[str, SkillSpec] = {}

    def register(self, spec: SkillSpec) -> SkillSpec:
        if spec.name in self._skills:
            raise SkillError(f"skill already registered: {spec.name!r}")
        self._skills[spec.name] = spec
        return spec

    def get(self, name: str) -> SkillSpec:
        spec = self._skills.get(name)
        if spec is None:
            raise SkillError(f"unknown_skill:{name} (known: {sorted(self._skills)})")
        return spec

    def names(self) -> list[str]:
        return sorted(self._skills)

    def dispatch(self, name: str, payload: Any) -> Any:
        return self.get(name).handler(payload)


# Task-kind -> execution route. Placement policy still gates the provider;
# routing only picks *which* implementation class runs the work.
ROUTES: dict[str, str] = {
    "evidence": "opencode",          # whole-corpus Savant via OpenCode
    "radiomics": "skill:radiomics",  # clean-room lite / PyRadiomics backend
    "survival": "skill:survival",    # clean-room KM / lifelines backend
    "imaging": "external:pending",  # DL imaging backend pending (MONAI/nnU-Net adapter)
}


def route_task(kind: str) -> str:
    route = ROUTES.get(kind)
    if route is None:
        raise SkillError(f"unknown_task_kind:{kind} (known: {sorted(ROUTES)})")
    return route


def default_registry() -> SkillRegistry:
    from .radiomics_lite import extract_features
    from .survival import kaplan_meier

    registry = SkillRegistry()
    registry.register(
        SkillSpec(
            name="radiomics",
            handler=lambda payload: extract_features(payload["image"], payload.get("mask")),
            input_kind="image+optional-mask (nested lists or ndarray)",
            output_kind="feature dict (shape + first-order + texture-lite)",
            licence_note="clean-room numpy implementation; PyRadiomics (BSD-3) backend plug-compatible",
        )
    )
    registry.register(
        SkillSpec(
            name="survival",
            handler=lambda payload: kaplan_meier(payload["durations"], payload["events"]),
            input_kind="{durations, events} sequences",
            output_kind="{times, survival, standard_errors, median_survival}",
            licence_note="clean-room Kaplan-Meier; lifelines (MIT) backend plug-compatible",
        )
    )
    return registry
