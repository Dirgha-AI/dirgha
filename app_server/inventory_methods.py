"""Executable inventory of the desktop app-server JSON-RPC contract.

Run from the repository root::

    python app_server/inventory_methods.py
    python app_server/inventory_methods.py --check

The default command writes deterministic JSON to stdout. ``--check`` also
writes counts and gap lists to stderr, and exits 1 when a called method is
neither implemented nor explicitly unsupported, when an implemented/unsupported
method is outside the declared inventory, or when a method is marked both
implemented and explicitly unsupported. The unquoted ``initialize`` and
``shutdown`` lifecycle keys remain visible in ``implemented_not_declared`` but
are not gate failures because both generated interfaces declare them.

The generated-type and desktop-call scans intentionally mirror
``desktop/src/rpc/contract-inventory.test.ts`` so both guards measure the same
contract surface.
"""

from __future__ import annotations

import argparse
import ast
import json
import os
import re
import sys
from collections.abc import Iterable, Sequence
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
LIFECYCLE_METHODS = frozenset({"initialize", "shutdown"})

# Same expression as contract-inventory.test.ts: quoted keys only, from the
# interface body up to the next top-level exported interface.
INTERFACE_KEY_RE = re.compile(r'^\s+"([^"]+)":', re.MULTILINE)
# Same expression as contract-inventory.test.ts: double-quoted ns/method
# literals only. Single quotes, template literals, and computed calls are not
# part of the existing guard's measured surface.
CALLED_METHOD_RE = re.compile(r'"([a-z][a-z0-9-]*/[a-z][a-z0-9-]*)"')


def parse_implemented_methods(source: str) -> list[str]:
    """Return methods directly compared with ``method == "..."`` in _dispatch."""
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        raise ValueError(f"cannot parse server source: {error}") from error

    dispatch = next(
        (
            node
            for node in ast.walk(tree)
            if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef))
            and node.name == "_dispatch"
        ),
        None,
    )
    if dispatch is None:
        raise ValueError("_dispatch not found in server source")

    methods: set[str] = set()
    for node in ast.walk(dispatch):
        if not isinstance(node, ast.Compare):
            continue
        if len(node.ops) != 1 or not isinstance(node.ops[0], ast.Eq):
            continue
        left, right = node.left, node.comparators[0]
        if (
            isinstance(left, ast.Name)
            and left.id == "method"
            and isinstance(right, ast.Constant)
            and isinstance(right.value, str)
        ):
            methods.add(right.value)
        elif (
            isinstance(right, ast.Name)
            and right.id == "method"
            and isinstance(left, ast.Constant)
            and isinstance(left.value, str)
        ):
            methods.add(left.value)

    if not methods:
        raise ValueError(
            "_dispatch has no direct method comparisons; update this parser "
            "for the actual dispatch mechanism"
        )
    return sorted(methods)


def parse_explicitly_unsupported_methods(source: str) -> list[str]:
    """Return the module-level ``UNSUPPORTED_METHODS`` frozen string set."""
    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        raise ValueError(f"cannot parse server source: {error}") from error

    assignments: list[ast.expr | None] = []
    for node in tree.body:
        if isinstance(node, ast.AnnAssign):
            target, value = node.target, node.value
        elif isinstance(node, ast.Assign) and len(node.targets) == 1:
            target, value = node.targets[0], node.value
        else:
            continue
        if isinstance(target, ast.Name) and target.id == "UNSUPPORTED_METHODS":
            assignments.append(value)

    if len(assignments) != 1:
        raise ValueError(
            "server source must contain exactly one module-level "
            "UNSUPPORTED_METHODS assignment"
        )

    value = assignments[0]
    if (
        not isinstance(value, ast.Call)
        or not isinstance(value.func, ast.Name)
        or value.func.id != "frozenset"
        or len(value.args) != 1
        or value.keywords
    ):
        raise ValueError("UNSUPPORTED_METHODS must be assigned with frozenset(...)")

    values = value.args[0]
    if not isinstance(values, (ast.Set, ast.List, ast.Tuple)):
        raise ValueError("UNSUPPORTED_METHODS must contain a string set literal")
    methods: set[str] = set()
    for item in values.elts:
        if not isinstance(item, ast.Constant) or not isinstance(item.value, str):
            raise ValueError("UNSUPPORTED_METHODS must contain only string literals")
        methods.add(item.value)
    return sorted(methods)


def _interface_body(source: str, interface: str) -> str:
    marker = f"export interface {interface}"
    start = source.find(marker)
    if start < 0:
        raise ValueError(f"{interface} not found in generated contract")
    body_start = source.find("{", start)
    if body_start < 0:
        raise ValueError(f"{interface} has no body in generated contract")
    rest = source[body_start:]
    end = rest.find("\nexport interface")
    return rest if end < 0 else rest[:end]


def parse_interface_methods(source: str, interface: str) -> list[str]:
    """Return sorted quoted keys using the inventory test's exact regex."""
    body = _interface_body(source, interface)
    return sorted({match.group(1) for match in INTERFACE_KEY_RE.finditer(body)})


def parse_declared_methods(source: str) -> list[str]:
    """Return the union of MethodParams and MethodResults quoted keys."""
    return sorted(
        set(parse_interface_methods(source, "MethodParams"))
        | set(parse_interface_methods(source, "MethodResults"))
    )


def called_methods_from_sources(
    sources: Iterable[tuple[str, str]], declared: Iterable[str]
) -> list[str]:
    """Scan ``(relative path, text)`` pairs with the inventory test's rules."""
    declared_set = set(declared)
    called: set[str] = set()
    for relative_path, text in sources:
        path = Path(relative_path)
        if "generated" in path.parts or ".test." in path.name:
            continue
        if path.suffix not in {".ts", ".tsx"}:
            continue
        for match in CALLED_METHOD_RE.finditer(text):
            method = match.group(1)
            if method in declared_set:
                called.add(method)
    return sorted(called)


def scan_called_methods(src_root: Path, declared: Iterable[str]) -> list[str]:
    """Scan non-test desktop TypeScript sources, excluding generated/."""
    src_root = Path(src_root)

    def sources() -> Iterable[tuple[str, str]]:
        for directory, dirnames, filenames in os.walk(src_root):
            dirnames[:] = sorted(name for name in dirnames if name != "generated")
            for filename in sorted(filenames):
                if not filename.endswith((".ts", ".tsx")):
                    continue
                path = Path(directory) / filename
                yield str(path.relative_to(src_root)), path.read_text(
                    encoding="utf-8", errors="replace"
                )

    return called_methods_from_sources(sources(), declared)


def build_inventory(repo_root: Path) -> dict[str, list[str]]:
    """Parse the repository and return every sorted inventory set."""
    repo_root = Path(repo_root)
    generated = (
        repo_root / "desktop" / "src" / "generated" / "app-server.ts"
    ).read_text(encoding="utf-8")
    server_source = (repo_root / "app_server" / "server.py").read_text(encoding="utf-8")
    declared = parse_declared_methods(generated)
    called = scan_called_methods(repo_root / "desktop" / "src", declared)
    implemented = parse_implemented_methods(server_source)
    explicitly_unsupported = parse_explicitly_unsupported_methods(server_source)

    declared_set = set(declared)
    called_set = set(called)
    implemented_set = set(implemented)
    unsupported_set = set(explicitly_unsupported)
    return {
        "declared": declared,
        "called": called,
        "implemented": implemented,
        "explicitly_unsupported": explicitly_unsupported,
        "called_not_implemented": sorted(
            called_set - implemented_set - unsupported_set
        ),
        "declared_not_called": sorted(declared_set - called_set),
        "implemented_not_declared": sorted(implemented_set - declared_set),
        "unsupported_not_declared": sorted(unsupported_set - declared_set),
    }


def has_gaps(inventory: dict[str, list[str]]) -> bool:
    """Whether --check should fail for this inventory."""
    undeclared_implemented = set(inventory["implemented_not_declared"]) - LIFECYCLE_METHODS
    implemented_and_unsupported = set(inventory["implemented"]) & set(
        inventory["explicitly_unsupported"]
    )
    return bool(
        inventory["called_not_implemented"]
        or inventory["unsupported_not_declared"]
        or undeclared_implemented
        or implemented_and_unsupported
    )


def format_summary(inventory: dict[str, list[str]]) -> str:
    """Format counts and gate gap lists for humans."""
    counts = " ".join(f"{name}={len(values)}" for name, values in inventory.items())
    lines = [f"Counts: {counts}"]
    for name in (
        "called_not_implemented",
        "unsupported_not_declared",
        "implemented_not_declared",
    ):
        values = inventory[name]
        lines.append(f"{name} ({len(values)}):")
        if values:
            lines.extend(f"  - {value}" for value in values)
        else:
            lines.append("  (none)")

    overlap = sorted(
        set(inventory["implemented"]) & set(inventory["explicitly_unsupported"])
    )
    if overlap:
        lines.append(f"implemented_and_explicitly_unsupported ({len(overlap)}):")
        lines.extend(f"  - {value}" for value in overlap)
    lines.append(
        "Lifecycle scope: initialize/shutdown are unquoted keys in the generated "
        "interfaces; they remain in implemented_not_declared and are not gate failures."
    )
    return "\n".join(lines)


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--repo-root",
        type=Path,
        default=REPO_ROOT,
        help="repository root (default: the root containing this script)",
    )
    parser.add_argument(
        "--check",
        action="store_true",
        help=(
            "exit 1 when called methods lack an implementation or explicit "
            "unsupported response, or implemented/unsupported methods are undeclared"
        ),
    )
    args = parser.parse_args(argv)

    inventory = build_inventory(args.repo_root)
    print(json.dumps(inventory, indent=2))
    if args.check:
        print(format_summary(inventory), file=sys.stderr)
        return 1 if has_gaps(inventory) else 0
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
