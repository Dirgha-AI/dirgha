import hashlib
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science.toolregistry import ToolRegistry, ToolResult, ToolSpec


def canonical_hash(args) -> str:
    """Independent recomputation of the expected args hash."""
    dumped = json.dumps(args, sort_keys=True, separators=(",", ":"),
                          ensure_ascii=True).encode("utf-8")
    return hashlib.sha256(dumped).hexdigest()


def make_registry(handler=None, required=("x",)):
    registry = ToolRegistry()
    calls = []

    def default_handler(args):
        calls.append(args)
        return {"echo": args}

    spec = ToolSpec(name="echo", description="echo args back",
                    schema={"required": list(required)},
                    handler=handler or default_handler)
    registry.register(spec)
    return registry, spec, calls


class RegisterTests(unittest.TestCase):
    def test_register_returns_spec_and_is_listed(self):
        registry, spec, _ = make_registry()
        self.assertIs(registry.get("echo"), spec)
        self.assertIn("echo", registry)
        self.assertEqual(registry.names(), ["echo"])

    def test_duplicate_register_raises_value_error(self):
        registry, spec, _ = make_registry()
        dupe = ToolSpec(name="echo", description="again", schema={},
                        handler=lambda args: None)
        with self.assertRaises(ValueError):
            registry.register(dupe)
        # Original registration is untouched and still callable.
        self.assertIs(registry.get("echo"), spec)
        self.assertTrue(registry.call("echo", {"x": 1}).ok)

    def test_invalid_spec_rejected(self):
        with self.assertRaises(ValueError):
            ToolSpec(name="", description="d", schema={}, handler=lambda a: a)
        with self.assertRaises(TypeError):
            ToolSpec(name="t", description="d", schema={}, handler=None)
        with self.assertRaises(TypeError):
            ToolSpec(name="t", description="d", schema=["required"], handler=lambda a: a)
        with self.assertRaises(ValueError):
            ToolSpec(name="t", description="d", schema={"required": "x"},
                     handler=lambda a: a)

    def test_register_non_spec_raises_type_error(self):
        with self.assertRaises(TypeError):
            ToolRegistry().register("echo")


class CallSuccessTests(unittest.TestCase):
    def test_successful_call_returns_output(self):
        registry, _, calls = make_registry()
        result = registry.call("echo", {"x": 1, "y": 2})
        self.assertTrue(result.ok)
        self.assertIsNone(result.error)
        self.assertEqual(result.output, {"echo": {"x": 1, "y": 2}})
        self.assertEqual(calls, [{"x": 1, "y": 2}])

    def test_handler_returning_none_is_ok(self):
        registry = ToolRegistry()
        registry.register(ToolSpec("noop", "does nothing", {},
                                   handler=lambda args: None))
        result = registry.call("noop", {})
        self.assertTrue(result.ok)
        self.assertIsNone(result.output)
        self.assertIsNone(result.error)

    def test_no_required_fields_and_none_args(self):
        registry = ToolRegistry()
        registry.register(ToolSpec("ping", "pongs", {}, handler=lambda args: "pong"))
        self.assertEqual(registry.call("ping").output, "pong")
        self.assertEqual(registry.call("ping", None).output, "pong")

    def test_required_field_present_with_none_value_passes(self):
        registry, _, calls = make_registry()
        result = registry.call("echo", {"x": None})
        self.assertTrue(result.ok)
        self.assertEqual(calls, [{"x": None}])

    def test_result_to_dict(self):
        registry, _, _ = make_registry(required=())
        result = registry.call("echo", {"a": 1})
        self.assertEqual(result.to_dict(),
                         {"ok": True, "output": {"echo": {"a": 1}}, "error": None,
                          "recorded": result.recorded})


class CallFailureTests(unittest.TestCase):
    def test_unknown_tool_never_raises(self):
        registry, _, _ = make_registry()
        result = registry.call("missing", {"x": 1})
        self.assertFalse(result.ok)
        self.assertEqual(result.error, "unknown_tool")
        self.assertIsNone(result.output)

    def test_unknown_tool_with_unhashable_name(self):
        registry, _, _ = make_registry()
        result = registry.call(["not", "a", "name"], {})
        self.assertFalse(result.ok)
        self.assertEqual(result.error, "unknown_tool")

    def test_schema_violation_missing_field_handler_not_called(self):
        registry, _, calls = make_registry(required=("x", "y"))
        result = registry.call("echo", {"x": 1})
        self.assertFalse(result.ok)
        self.assertTrue(result.error.startswith("schema_violation:"))
        self.assertIn("y", result.error)
        self.assertEqual(calls, [])

    def test_schema_violation_lists_all_missing_sorted(self):
        registry, _, _ = make_registry(required=("zebra", "apple", "mango"))
        result = registry.call("echo", {})
        self.assertFalse(result.ok)
        self.assertEqual(
            result.error,
            "schema_violation:missing required field(s): apple, mango, zebra")

    def test_schema_violation_for_non_dict_args(self):
        registry, _, calls = make_registry(required=("x",))
        result = registry.call("echo", [1, 2, 3])
        self.assertFalse(result.ok)
        self.assertTrue(result.error.startswith("schema_violation:"))
        self.assertEqual(calls, [])

    def test_handler_exception_becomes_handler_error(self):
        def boom(args):
            raise RuntimeError("kaboom")

        registry, _, _ = make_registry(handler=boom)
        result = registry.call("echo", {"x": 1})
        self.assertFalse(result.ok)
        self.assertIsNone(result.output)
        self.assertTrue(result.error.startswith("handler_error:"))
        self.assertIn("RuntimeError", result.error)
        self.assertIn("kaboom", result.error)

    def test_handler_type_error_becomes_handler_error(self):
        registry, _, _ = make_registry(handler=lambda args: args["x"] + "s")
        result = registry.call("echo", {"x": 1})
        self.assertFalse(result.ok)
        self.assertTrue(result.error.startswith("handler_error:TypeError:"))


class BudgetTests(unittest.TestCase):
    def test_budget_false_blocks_before_handler(self):
        registry, _, calls = make_registry()
        result = registry.call("echo", {"x": 1}, budget=lambda: False)
        self.assertFalse(result.ok)
        self.assertEqual(result.error, "budget_exceeded")
        self.assertIsNone(result.output)
        self.assertEqual(calls, [])

    def test_budget_true_allows_call(self):
        registry, _, calls = make_registry()
        result = registry.call("echo", {"x": 1}, budget=lambda: True)
        self.assertTrue(result.ok)
        self.assertEqual(calls, [{"x": 1}])

    def test_no_budget_allows_call(self):
        registry, _, _ = make_registry()
        self.assertTrue(registry.call("echo", {"x": 1}).ok)
        self.assertTrue(registry.call("echo", {"x": 1}, budget=None).ok)

    def test_budget_receiving_name_and_args(self):
        seen = []

        def budget(name, args):
            seen.append((name, args))
            return args.get("x", 0) > 0

        registry, _, calls = make_registry()
        denied = registry.call("echo", {"x": 0}, budget=budget)
        self.assertEqual(denied.error, "budget_exceeded")
        allowed = registry.call("echo", {"x": 5}, budget=budget)
        self.assertTrue(allowed.ok)
        self.assertEqual(seen, [("echo", {"x": 0}), ("echo", {"x": 5})])
        self.assertEqual(calls, [{"x": 5}])

    def test_budget_receiving_name_only(self):
        registry, _, calls = make_registry()
        result = registry.call("echo", {"x": 1},
                               budget=lambda name: name != "echo")
        self.assertEqual(result.error, "budget_exceeded")
        self.assertEqual(calls, [])

    def test_budget_raising_fails_closed(self):
        def broken_budget():
            raise RuntimeError("meter offline")

        registry, _, calls = make_registry()
        result = registry.call("echo", {"x": 1}, budget=broken_budget)
        self.assertFalse(result.ok)
        self.assertTrue(result.error.startswith("budget_exceeded"))
        self.assertEqual(calls, [])


class HistoryTests(unittest.TestCase):
    def test_every_call_recorded_including_failures(self):
        registry, _, _ = make_registry(handler=lambda args: 1 / 0)
        registry.call("echo", {"x": 1})                    # handler error
        registry.call("ghost", {"x": 1})                   # unknown tool
        registry.call("echo", {})                          # schema violation
        registry.call("echo", {"x": 1}, budget=lambda: False)  # budget

        self.assertEqual(len(registry.history), 4)
        self.assertEqual([h["name"] for h in registry.history],
                         ["echo", "ghost", "echo", "echo"])
        self.assertEqual([h["ok"] for h in registry.history],
                         [False, False, False, False])
        for entry in registry.history:
            self.assertEqual(set(entry), {"name", "args_hash", "ok"})

    def test_success_recorded_ok_true(self):
        registry, _, _ = make_registry()
        registry.call("echo", {"x": 1})
        self.assertEqual(registry.history,
                         [{"name": "echo", "args_hash": canonical_hash({"x": 1}),
                           "ok": True}])

    def test_recorded_on_result_mirrors_history_entry(self):
        registry, _, _ = make_registry()
        result = registry.call("echo", {"x": 1})
        self.assertEqual(result.recorded, registry.history[-1])
        self.assertEqual(result.recorded,
                         {"name": "echo",
                          "args_hash": canonical_hash({"x": 1}), "ok": True})
        # Mutating the result's copy must not rewrite history.
        result.recorded["ok"] = False
        self.assertTrue(registry.history[-1]["ok"])

    def test_args_hash_matches_canonical_json_sha256(self):
        registry, _, _ = make_registry(required=())
        args = {"b": [1, 2], "a": {"nested": True}}
        result = registry.call("echo", args)
        self.assertEqual(result.recorded["args_hash"], canonical_hash(args))

    def test_args_hash_deterministic_under_key_reordering(self):
        registry, _, _ = make_registry(required=())
        first = registry.call("echo", {"a": 1, "b": 2, "c": {"d": 3, "e": 4}})
        second = registry.call("echo", {"c": {"e": 4, "d": 3}, "b": 2, "a": 1})
        self.assertEqual(first.recorded["args_hash"],
                         second.recorded["args_hash"])
        self.assertEqual(registry.history[0]["args_hash"],
                         registry.history[1]["args_hash"])

    def test_args_hash_deterministic_across_registries(self):
        registry_a, _, _ = make_registry(required=())
        registry_b, _, _ = make_registry(required=())
        hash_a = registry_a.call("echo", {"x": "same"}).recorded["args_hash"]
        hash_b = registry_b.call("echo", {"x": "same"}).recorded["args_hash"]
        self.assertEqual(hash_a, hash_b)

    def test_different_args_produce_different_hashes(self):
        registry, _, _ = make_registry(required=())
        hash_a = registry.call("echo", {"x": 1}).recorded["args_hash"]
        hash_b = registry.call("echo", {"x": 2}).recorded["args_hash"]
        self.assertNotEqual(hash_a, hash_b)
        self.assertEqual(len(hash_a), 64)

    def test_non_serializable_args_still_recorded(self):
        registry, _, _ = make_registry(required=())
        result = registry.call("echo", {"x": {1, 2}})
        self.assertTrue(result.ok)
        self.assertEqual(len(result.recorded["args_hash"]), 64)
        self.assertEqual(len(registry.history), 1)

    def test_unknown_tool_call_is_recorded_with_hash(self):
        registry = ToolRegistry()
        result = registry.call("ghost", {"x": 1})
        self.assertEqual(result.recorded,
                         {"name": "ghost",
                          "args_hash": canonical_hash({"x": 1}), "ok": False})
        self.assertEqual(registry.history[-1], result.recorded)
        self.assertEqual(len(registry.history), 1)


if __name__ == "__main__":
    unittest.main()
