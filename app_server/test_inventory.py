"""Tests for the executable desktop app-server method inventory."""

from __future__ import annotations

import re
import unittest
from pathlib import Path

from app_server.inventory_methods import (
    _interface_body,
    build_inventory,
    called_methods_from_sources,
    has_gaps,
    parse_declared_methods,
    parse_explicitly_unsupported_methods,
    parse_implemented_methods,
    parse_interface_methods,
    scan_called_methods,
)

REPO_ROOT = Path(__file__).resolve().parents[1]
EXPECTED_IMPLEMENTED = [
    "artifact/list",
    "artifact/read",
    "initialize",
    "plugins/add",
    "plugins/list",
    "plugins/remove",
    "plugins/set-enabled",
    "shutdown",
    "workflow/start",
]


class ParserFixtureTests(unittest.TestCase):
    def test_implemented_methods_are_scoped_to_dispatch_and_deduplicated(self):
        source = '''
def _dispatch(self, method, params):
    if method == "plugins/list":
        return None
    if method == "workflow/start":
        return None
    if method == "plugins/list":
        return None
    if method != "ignored/not-equal":
        return None
    if isinstance(method, str) and method in UNSUPPORTED_METHODS:
        return None
    return None


def other(method):
    return method == "outside/not-implemented"
'''
        self.assertEqual(
            parse_implemented_methods(source),
            ["plugins/list", "workflow/start"],
        )

    def test_explicitly_unsupported_methods_are_a_module_level_frozen_set(self):
        source = '''
UNSUPPORTED_METHODS: frozenset[str] = frozenset({
    "thread/start",
    "terminal/create",
    "thread/start",
})


def other():
    UNSUPPORTED_METHODS = frozenset({"ignored/method"})
'''
        self.assertEqual(
            parse_explicitly_unsupported_methods(source),
            ["terminal/create", "thread/start"],
        )

    def test_explicitly_unsupported_methods_reject_ambiguous_or_mutable_sets(self):
        for source in (
            "",
            "UNSUPPORTED_METHODS = {'thread/start'}",
            "UNSUPPORTED_METHODS = frozenset({1})",
            "UNSUPPORTED_METHODS = frozenset({'thread/start'})\n"
            "UNSUPPORTED_METHODS = frozenset({'terminal/create'})",
        ):
            with self.subTest(source=source), self.assertRaises(ValueError):
                parse_explicitly_unsupported_methods(source)

    def test_generated_keys_use_the_inventory_tests_quoted_key_regex(self):
        source = '''
export interface MethodParams {
  initialize: InitializeParams;
  "workflow/start": WorkflowStartParams;
  'single/quote': Ignored;
}
export interface InBetween {
  "ignored/method": Ignored;
}
export interface MethodResults {
  shutdown: {};
  "artifact/read": {};
  "workflow/start": {};
}
'''
        self.assertEqual(
            parse_interface_methods(source, "MethodParams"), ["workflow/start"]
        )
        self.assertEqual(
            parse_interface_methods(source, "MethodResults"),
            ["artifact/read", "workflow/start"],
        )
        self.assertEqual(
            parse_declared_methods(source),
            ["artifact/read", "workflow/start"],
        )

    def test_called_methods_match_the_guards_file_and_literal_rules(self):
        sources = [
            (
                "rpc/client.ts",
                'request("thread/start"); request("artifact/read"); '
                'request("unknown/method"); request(\'plugins/list\');',
            ),
            ("rpc/client.test.ts", 'request("workflow/start");'),
            ("generated/app-server.ts", '"shutdown"; "thread/start";'),
            ("rpc/readme.md", '"terminal/create";'),
            ("rpc/client.tsx", 'request("thread/start");'),
        ]
        declared = [
            "artifact/read",
            "plugins/list",
            "shutdown",
            "terminal/create",
            "thread/start",
            "workflow/start",
        ]
        self.assertEqual(
            called_methods_from_sources(sources, declared),
            ["artifact/read", "thread/start"],
        )


class RealRepositoryInventoryTests(unittest.TestCase):
    def test_real_repo_inventory_matches_live_sources(self):
        inventory = build_inventory(REPO_ROOT)
        generated = (REPO_ROOT / "desktop/src/generated/app-server.ts").read_text(
            encoding="utf-8"
        )
        server_source = (REPO_ROOT / "app_server/server.py").read_text(encoding="utf-8")
        declared = parse_declared_methods(generated)
        called = scan_called_methods(REPO_ROOT / "desktop/src", declared)
        implemented = parse_implemented_methods(server_source)
        explicitly_unsupported = parse_explicitly_unsupported_methods(server_source)

        self.assertEqual(inventory["declared"], declared)
        self.assertEqual(inventory["called"], called)
        self.assertEqual(inventory["implemented"], implemented)
        self.assertEqual(
            inventory["explicitly_unsupported"], explicitly_unsupported
        )
        self.assertEqual(
            inventory["declared_not_called"], sorted(set(declared) - set(called))
        )
        self.assertEqual(
            inventory["called_not_implemented"],
            sorted(set(called) - set(implemented) - set(explicitly_unsupported)),
        )
        self.assertEqual(
            inventory["unsupported_not_declared"],
            sorted(set(explicitly_unsupported) - set(declared)),
        )
        self.assertTrue(
            {
                "initialize",
                "shutdown",
                "workflow/start",
                "artifact/list",
                "artifact/read",
                "checkpoint/list",
                "checkpoint/restore",
                "browser/proof/list",
                "browser/proof/read",
            }.issubset(set(implemented))
        )

        # The existing guard's declared set contains quoted keys only.
        # initialize/shutdown are unquoted lifecycle keys in both generated
        # interfaces, so they are outside that guard's scope.
        self.assertEqual(
            inventory["implemented_not_declared"], ["initialize", "shutdown"]
        )
        self.assertEqual(
            set(explicitly_unsupported), set(called) - set(implemented)
        )
        self.assertFalse(set(implemented) & set(explicitly_unsupported))
        self.assertFalse(has_gaps(inventory))

    def test_every_implemented_method_exists_in_both_generated_interfaces(self):
        source = (REPO_ROOT / "desktop/src/generated/app-server.ts").read_text(
            encoding="utf-8"
        )
        implemented = parse_implemented_methods(
            (REPO_ROOT / "app_server/server.py").read_text(encoding="utf-8")
        )
        for interface in ("MethodParams", "MethodResults"):
            body = _interface_body(source, interface)
            for method in implemented:
                key = rf'(?:{re.escape(method)}|"{re.escape(method)}")'
                self.assertRegex(body, rf"(?m)^\s+{key}:")

    def test_every_explicitly_unsupported_method_exists_in_both_interfaces(self):
        source = (REPO_ROOT / "desktop/src/generated/app-server.ts").read_text(
            encoding="utf-8"
        )
        explicitly_unsupported = parse_explicitly_unsupported_methods(
            (REPO_ROOT / "app_server/server.py").read_text(encoding="utf-8")
        )
        for interface in ("MethodParams", "MethodResults"):
            body = _interface_body(source, interface)
            for method in explicitly_unsupported:
                key = rf'(?:{re.escape(method)}|"{re.escape(method)}")'
                self.assertRegex(body, rf"(?m)^\s+{key}:")

    def test_reported_gap_lists_match_a_fresh_parse(self):
        inventory = build_inventory(REPO_ROOT)
        generated = (REPO_ROOT / "desktop/src/generated/app-server.ts").read_text(
            encoding="utf-8"
        )
        server_source = (REPO_ROOT / "app_server/server.py").read_text(encoding="utf-8")
        declared = parse_declared_methods(generated)
        called = scan_called_methods(REPO_ROOT / "desktop/src", declared)
        implemented = parse_implemented_methods(server_source)
        explicitly_unsupported = parse_explicitly_unsupported_methods(server_source)

        self.assertEqual(
            inventory["called_not_implemented"],
            sorted(set(called) - set(implemented) - set(explicitly_unsupported)),
        )
        self.assertEqual(
            inventory["implemented_not_declared"],
            sorted(set(implemented) - set(declared)),
        )
        self.assertEqual(
            inventory["unsupported_not_declared"],
            sorted(set(explicitly_unsupported) - set(declared)),
        )
        self.assertEqual(
            inventory["declared_not_called"], sorted(set(declared) - set(called))
        )
        self.assertEqual(build_inventory(REPO_ROOT), inventory)

    def test_every_inventory_list_is_sorted_and_unique(self):
        for name, values in build_inventory(REPO_ROOT).items():
            with self.subTest(name=name):
                self.assertEqual(values, sorted(set(values)))

    def test_check_fails_for_coverage_and_declaration_gaps(self):
        clean = {
            "declared": ["artifact/read"],
            "called": ["artifact/read"],
            "implemented": ["artifact/read"],
            "explicitly_unsupported": [],
            "declared_not_called": [],
            "called_not_implemented": [],
            "implemented_not_declared": [],
            "unsupported_not_declared": [],
        }
        self.assertFalse(has_gaps(clean))

        called_gap = dict(clean, called_not_implemented=["thread/start"])
        self.assertTrue(has_gaps(called_gap))

        undeclared_implemented_gap = dict(
            clean, implemented_not_declared=["thread/start"]
        )
        self.assertTrue(has_gaps(undeclared_implemented_gap))

        undeclared_unsupported_gap = dict(
            clean,
            explicitly_unsupported=["thread/start"],
            unsupported_not_declared=["thread/start"],
        )
        self.assertTrue(has_gaps(undeclared_unsupported_gap))

        lifecycle_scope = dict(
            clean, implemented_not_declared=["initialize", "shutdown"]
        )
        self.assertFalse(has_gaps(lifecycle_scope))

        contradictory_state = dict(
            clean, explicitly_unsupported=["artifact/read"]
        )
        self.assertTrue(has_gaps(contradictory_state))


if __name__ == "__main__":
    unittest.main()
