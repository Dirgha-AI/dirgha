"""Sandboxed candidate generation scored by the sealed evaluator (guardrail demo).

Generate a candidate program from a source string, then score it with the
task's sealed evaluator. This module never runs generated code itself:
scoring is delegated to ``dirgha_science.task.run_evaluator`` (which routes
to ``dirgha_science.sandbox.run_evaluator_docker`` when
``SCIENCE_SANDBOX=docker``), so the score comes from the hash-pinned
evaluator, not from anything the candidate claims about itself.

This is a guardrail demo, NOT a sandbox claim. The source denylist below is
a deliberately simple substring check: it rejects sources containing
``import os`` / ``from os`` / ``subprocess`` / ``socket`` / ``open(``
anywhere (including comments and string literals), but it is trivially
bypassable (encoding, dynamic imports, ``getattr``, ``__import__``, ...).
Real isolation, when required, is the docker route in
``dirgha_science.task.run_evaluator`` / ``dirgha_science.sandbox``;
generation + local scoring of untrusted code must not be treated as safe
execution merely because this denylist passed.

Location caveat: some baseline programs resolve task files relative to
their own location (e.g. ``examples/medical-evidence/program_0/main.py``
reads ``Path(__file__).parent.parent / "corpus.jsonl"``). Such a program
only scores as it did in situ when the candidate program directory is a
direct child of the task root, exactly like ``program_0/``. Generation
writes ``main.py`` only and copies nothing else, so it deliberately does
not relocate task data next to a candidate placed elsewhere.
"""

from __future__ import annotations

from pathlib import Path

from ..task import load_task, run_evaluator

__all__ = [
    "DENYLIST",
    "CodegenRefused",
    "generate_candidate",
    "score_candidate",
    "run_generation",
]

# Substrings that make generation refuse a source before anything is
# written. Simple substring match on the raw source (see module docstring
# for why this is a demo guardrail, not a sandbox).
DENYLIST: tuple[str, ...] = (
    "import os",
    "from os",
    "subprocess",
    "socket",
    "open(",
)


class CodegenRefused(ValueError):
    """Generation was refused: denylisted/empty source or escaping dest."""


def _check_source(source_code: str) -> None:
    if not isinstance(source_code, str):
        raise CodegenRefused(f"source_code must be str, got {type(source_code).__name__}")
    if not source_code.strip():
        raise CodegenRefused("source_code is empty")
    for token in DENYLIST:
        if token in source_code:
            raise CodegenRefused(
                f"source contains denylisted substring {token!r} "
                "(guardrail demo denylist, not a sandbox)"
            )


def _is_within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
    except ValueError:
        return False
    return True


def _check_dest(task_root: Path, dest_dir: Path, work_dir: Path | None) -> None:
    """Refuse dests that escape work_dir or would clobber the sealed task."""
    if work_dir is not None and not _is_within(dest_dir, Path(work_dir)):
        raise CodegenRefused(
            f"dest_dir {dest_dir} is outside work_dir {work_dir}"
        )
    resolved = dest_dir.resolve()
    if resolved == task_root:
        raise CodegenRefused("dest_dir must not be the task root itself")
    for protected in ("program_0", "broken_program"):
        if resolved == (task_root / protected):
            raise CodegenRefused(
                f"dest_dir must not overwrite the {protected}/ control program"
            )


def generate_candidate(
    task_dir: str | Path,
    source_code: str,
    dest_dir: str | Path,
    *,
    work_dir: str | Path | None = None,
) -> Path:
    """Write ``<dest_dir>/main.py`` containing ``source_code``; copy nothing else.

    The task is loaded/validated first (``task.load_task``) and the source
    denylist is checked before any directory is created, so a refusal
    writes nothing. If ``work_dir`` is given, the resolved ``dest_dir``
    must lie within it (``run_generation`` always passes it); without a
    ``work_dir`` the caller owns dest placement. Dests equal to the task
    root or to its ``program_0/``/``broken_program/`` controls are refused
    so generation cannot overwrite the baseline or the sealed task layout.

    Returns the path of the written file, ``<dest_dir>/main.py``.
    """
    task = load_task(task_dir)
    _check_source(source_code)
    dest = Path(dest_dir)
    _check_dest(task.root, dest, Path(work_dir) if work_dir is not None else None)
    dest.mkdir(parents=True, exist_ok=True)
    written = dest / "main.py"
    written.write_text(source_code, encoding="utf-8")
    return written


def score_candidate(
    task_dir: str | Path,
    program_dir: str | Path,
) -> float:
    """Score a candidate program dir with the task's sealed evaluator.

    Uses ``task.load_task`` + ``task.run_evaluator(task, program_dir)``
    faithfully (default timeout). ``program_dir`` may be the candidate
    directory or the ``main.py`` file returned by :func:`generate_candidate`
    (its parent is then scored). A run whose evaluator reports no score
    (``EvalResult.score is None``) maps to ``0.0`` so the return type is
    always ``float``; a reported score is returned even on nonzero exit,
    matching the evaluator contract in ``task.py``.
    """
    task = load_task(task_dir)
    program = Path(program_dir)
    if program.is_file():
        program = program.parent
    result = run_evaluator(task, program)
    return float(result.score) if result.score is not None else 0.0


def _candidate_dest(work_root: Path, name: object) -> Path:
    if not isinstance(name, str) or not name.strip():
        raise CodegenRefused(f"candidate name must be a non-empty str, got {name!r}")
    dest = (work_root / name).resolve()
    if dest == work_root or not _is_within(dest, work_root):
        raise CodegenRefused(
            f"candidate name {name!r} escapes work_dir {work_root}"
        )
    return dest


def run_generation(
    task_dir: str | Path,
    sources: dict[str, str],
    work_dir: str | Path,
) -> list[dict]:
    """Generate + score every source under ``work_dir/<name>/main.py``.

    All names and sources are validated (containment + denylist) before
    anything is written, so a refused batch leaves no partial candidates.
    Returns ``[{"name": name, "score": score}, ...]`` sorted by score
    descending, ties broken by name ascending.
    """
    if not isinstance(sources, dict):
        raise CodegenRefused(f"sources must be a dict, got {type(sources).__name__}")
    task = load_task(task_dir)  # fail fast on a bad task, before any writes
    work_root = Path(work_dir).resolve()
    planned: list[tuple[str, str, Path]] = []
    for name, source in sources.items():
        dest = _candidate_dest(work_root, name)
        _check_source(source)
        _check_dest(task.root, Path(dest), work_root)
        planned.append((name, source, dest))
    work_root.mkdir(parents=True, exist_ok=True)
    results: list[dict] = []
    for name, source, dest in planned:
        generate_candidate(task_dir, source, dest, work_dir=work_root)
        results.append({"name": name, "score": score_candidate(task_dir, dest)})
    results.sort(key=lambda r: (-r["score"], r["name"]))
    return results
