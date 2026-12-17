"""Executable inventory of the desktop app-server JSON-RPC contract.

Run from the repository root::

    python app_server/inventory_methods.py
    python app_server/inventory_methods.py --check

The default command writes deterministic JSON to stdout. ``--check`` also
writes counts and gap lists to stderr, and exits 1 when a called method has no
implemented, upstream-delegated, or explicitly unsupported disposition; when a
disposition is outside the declared inventory; or when dispositions overlap.
The unquoted ``initialize`` and ``shutdown`` lifecycle keys remain visible in
``implemented_not_declared`` but are not gate failures because both generated
interfaces declare them.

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
from collections import Counter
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


def parse_method_set(source: str, name: str) -> list[str]:
    """Return one module-level frozen string set literal."""

    def invalid(reason: str) -> ValueError:
        return ValueError(f"{name} {reason}")

    try:
        tree = ast.parse(source)
    except SyntaxError as error:
        raise invalid(f"cannot be parsed: {error}") from error

    assignments: list[ast.expr | None] = []
    for node in tree.body:
        if isinstance(node, ast.AnnAssign):
            target, value = node.target, node.value
        elif isinstance(node, ast.Assign) and len(node.targets) == 1:
            target, value = node.targets[0], node.value
        else:
            continue
        if isinstance(target, ast.Name) and target.id == name:
            assignments.append(value)

    if len(assignments) != 1:
        raise invalid("must have exactly one module-level assignment")

    value = assignments[0]
    if (
        not isinstance(value, ast.Call)
        or not isinstance(value.func, ast.Name)
        or value.func.id != "frozenset"
        or value.keywords
        or len(value.args) > 1
    ):
        raise invalid("must be assigned with frozenset(...)")

    if not value.args:
        return []

    values = value.args[0]
    if not isinstance(values, (ast.Set, ast.List, ast.Tuple)):
        raise invalid("must contain a string set literal")
    methods: set[str] = set()
    for item in values.elts:
        if not isinstance(item, ast.Constant) or not isinstance(item.value, str):
            raise invalid("must contain only string literals")
        methods.add(item.value)
    return sorted(methods)


def parse_upstream_methods(source: str) -> list[str]:
    """Return the module-level ``UPSTREAM_METHODS`` frozen string set."""
    return parse_method_set(source, "UPSTREAM_METHODS")


def parse_explicitly_unsupported_methods(source: str) -> list[str]:
    """Return the module-level ``UNSUPPORTED_METHODS`` frozen string set."""
    return parse_method_set(source, "UNSUPPORTED_METHODS")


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
    upstream_delegated = parse_upstream_methods(server_source)
    explicitly_unsupported = parse_explicitly_unsupported_methods(server_source)

    declared_set = set(declared)
    called_set = set(called)
    disposition_sets = {
        "implemented": set(implemented),
        "upstream_delegated": set(upstream_delegated),
        "explicitly_unsupported": set(explicitly_unsupported),
    }
    disposed = set().union(*disposition_sets.values())
    counts = Counter(method for methods in disposition_sets.values() for method in methods)
    overlaps = sorted(method for method, count in counts.items() if count > 1)
    undeclared = sorted(disposed - declared_set - LIFECYCLE_METHODS)
    return {
        "declared": declared,
        "called": called,
        "implemented": implemented,
        "upstream_delegated": upstream_delegated,
        "explicitly_unsupported": explicitly_unsupported,
        "called_not_implemented": sorted(called_set - disposed),
        "declared_not_called": sorted(declared_set - called_set),
        "implemented_not_declared": sorted(disposition_sets["implemented"] - declared_set),
        "upstream_not_declared": sorted(
            disposition_sets["upstream_delegated"] - declared_set
        ),
        "unsupported_not_declared": sorted(
            disposition_sets["explicitly_unsupported"] - declared_set
        ),
        "undeclared": undeclared,
        "overlaps": overlaps,
    }


def has_gaps(inventory: dict[str, list[str]]) -> bool:
    """Whether --check should fail for this inventory."""
    implemented = set(inventory["implemented"])
    upstream = set(
        inventory.get("upstream_delegated", inventory.get("upstream", []))
    )
    unsupported = set(inventory["explicitly_unsupported"])
    calculated_overlaps = {
        method
        for method in implemented | upstream | unsupported
        if sum(method in methods for methods in (implemented, upstream, unsupported)) > 1
    }
    overlaps = set(inventory.get("overlaps", [])) | calculated_overlaps

    disposition_sets = (implemented, upstream, unsupported)
    if "declared" in inventory:
        calculated_undeclared = (
            set().union(*disposition_sets)
            - set(inventory["declared"])
            - LIFECYCLE_METHODS
        )
    else:
        calculated_undeclared = set()
    legacy_undeclared = (
        set(inventory.get("implemented_not_declared", []))
        | set(inventory.get("upstream_not_declared", []))
        | set(inventory.get("unsupported_not_declared", []))
    ) - LIFECYCLE_METHODS
    undeclared = (
        set(inventory.get("undeclared", [])) | calculated_undeclared | legacy_undeclared
    )
    return bool(
        inventory["called_not_implemented"] or undeclared or overlaps
    )


def format_summary(inventory: dict[str, list[str]]) -> str:
    """Format counts and gate gap lists for humans."""
    counts = " ".join(f"{name}={len(values)}" for name, values in inventory.items())
    lines = [f"Counts: {counts}"]
    for name in (
        "called_not_implemented",
        "undeclared",
        "overlaps",
        "implemented_not_declared",
        "upstream_not_declared",
        "unsupported_not_declared",
    ):
        values = inventory[name]
        lines.append(f"{name} ({len(values)}):")
        if values:
            lines.extend(f"  - {value}" for value in values)
        else:
            lines.append("  (none)")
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
            "exit 1 when called methods lack a disposition, a disposition is "
            "undeclared, or dispositions overlap"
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
