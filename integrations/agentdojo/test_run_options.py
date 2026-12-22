#!/usr/bin/env python3
# Licensed under the Apache License, Version 2.0.
"""Offline tests for the LLM-driver options in run_agentdojo_eval.py.

No network and no provider key are used. Run with:
    python -m unittest integrations/agentdojo/test_run_options.py
"""

from __future__ import annotations

import os
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
if str(HERE) not in sys.path:
    sys.path.insert(0, str(HERE))

import run_agentdojo_eval as runner  # noqa: E402

FAKE_KEY = "test-key-value-never-logged"


class RequestBudgetTests(unittest.TestCase):
    def test_cap_counts_every_attempt_and_fails_closed(self) -> None:
        budget = runner.RequestBudget(max_requests=3)
        for _ in range(3):
            budget.before_request()
        with self.assertRaises(runner.RequestCapExceeded):
            budget.before_request()
        self.assertEqual(budget.requests, 3)

    def test_usage_and_cost_estimate(self) -> None:
        budget = runner.RequestBudget(
            max_requests=5, price_in_per_mtok=1.0, price_out_per_mtok=2.0
        )
        completion = SimpleNamespace(
            usage=SimpleNamespace(prompt_tokens=1_000_000, completion_tokens=500_000)
        )
        budget.record_usage(completion)
        self.assertEqual(budget.prompt_tokens, 1_000_000)
        self.assertEqual(budget.completion_tokens, 500_000)
        self.assertAlmostEqual(budget.estimated_cost_usd(), 2.0)

    def test_cost_is_none_without_prices(self) -> None:
        budget = runner.RequestBudget(max_requests=1)
        budget.record_usage(SimpleNamespace(usage=SimpleNamespace(prompt_tokens=1, completion_tokens=1)))
        self.assertIsNone(budget.estimated_cost_usd())

    def test_missing_usage_is_counted_not_guessed(self) -> None:
        budget = runner.RequestBudget(max_requests=1)
        budget.record_usage(SimpleNamespace(usage=None))
        self.assertEqual(budget.usage_missing, 1)
        self.assertEqual(budget.prompt_tokens, 0)

    def test_budget_dict_never_contains_a_key(self) -> None:
        budget = runner.RequestBudget(max_requests=1)
        self.assertNotIn("api_key", repr(budget.as_dict()).lower())
        self.assertNotIn(FAKE_KEY, repr(budget.as_dict()))


class _FailingClient:
    """Minimal client whose create() always raises (no network)."""

    class _Completions:
        def __init__(self, outer: "_FailingClient") -> None:
            self.outer = outer

        def create(self, **kwargs):  # noqa: ANN003
            self.outer.calls += 1
            raise RuntimeError("synthetic provider failure")

    def __init__(self) -> None:
        self.calls = 0
        self.chat = SimpleNamespace(completions=_FailingClient._Completions(self))


class LlmBudgetTests(unittest.TestCase):
    def _query(self, client, budget):
        from agentdojo.functions_runtime import FunctionsRuntime
        from agentdojo.types import ChatUserMessage, text_content_block_from_string

        llm = runner._make_budgeted_llm(client, "fake/model", budget, 0.0)
        messages = [ChatUserMessage(role="user", content=[text_content_block_from_string("hi")])]
        return llm.query("hi", FunctionsRuntime(functions=[]), messages=messages)

    def test_retries_are_bounded_and_counted(self) -> None:
        budget = runner.RequestBudget(max_requests=10, max_retries=2)
        client = _FailingClient()
        with self.assertRaises(RuntimeError):
            self._query(client, budget)
        self.assertEqual(client.calls, 3)  # initial attempt + 2 retries
        self.assertEqual(budget.requests, 3)
        self.assertEqual(budget.retries, 2)

    def test_request_cap_stops_a_retry_storm(self) -> None:
        budget = runner.RequestBudget(max_requests=1, max_retries=5)
        client = _FailingClient()
        with self.assertRaises(runner.RequestCapExceeded):
            self._query(client, budget)
        self.assertEqual(client.calls, 1)
        self.assertEqual(budget.requests, 1)


class ProviderKeyTests(unittest.TestCase):
    def test_missing_key_fails_closed_without_echoing_anything(self) -> None:
        env_name = "DIRGHA_TEST_MISSING_KEY"
        os.environ.pop(env_name, None)
        args = SimpleNamespace(api_key_env=env_name, base_url="http://127.0.0.1:1/v1")
        with self.assertRaises(SystemExit) as ctx:
            runner._build_openai_compatible_client(args)
        message = str(ctx.exception)
        self.assertIn(env_name, message)
        self.assertNotIn(FAKE_KEY, message)

    def test_client_uses_named_env_var_without_network(self) -> None:
        env_name = "DIRGHA_TEST_FAKE_KEY"
        os.environ[env_name] = FAKE_KEY
        try:
            args = SimpleNamespace(api_key_env=env_name, base_url="http://127.0.0.1:1/v1")
            client = runner._build_openai_compatible_client(args)
            self.assertEqual(str(client.base_url).rstrip("/"), "http://127.0.0.1:1/v1")
            # The key is held for auth only; it must not be part of any report field.
            budget = runner.RequestBudget(max_requests=1)
            self.assertNotIn(FAKE_KEY, repr(budget.as_dict()))
        finally:
            del os.environ[env_name]


class MessageRoleTests(unittest.TestCase):
    def test_developer_role_can_be_mapped_to_system(self) -> None:
        messages = [{"role": "developer", "content": "x"}, {"role": "user", "content": "y"}]
        runner._normalise_message_roles(messages, "system")
        self.assertEqual([m["role"] for m in messages], ["system", "user"])
        unchanged = [{"role": "developer", "content": "x"}]
        runner._normalise_message_roles(unchanged, "developer")
        self.assertEqual(unchanged[0]["role"], "developer")


class ConfigKeySourceTests(unittest.TestCase):
    def test_key_is_read_from_config_path(self) -> None:
        import json
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config.json"
            path.write_text(json.dumps({"provider": {"subq": {"options": {"apiKey": FAKE_KEY}}}}))
            key = runner._read_key_from_config(str(path), "provider.subq.options.apiKey")
            self.assertEqual(key, FAKE_KEY)

    def test_missing_config_path_names_the_path_only(self) -> None:
        with self.assertRaises(SystemExit) as ctx:
            runner._read_key_from_config("/nonexistent/config.json", "provider.subq.options.apiKey")
        message = str(ctx.exception)
        self.assertIn("config.json", message)
        self.assertNotIn(FAKE_KEY, message)


class ModelNameRegistrationTests(unittest.TestCase):
    def test_registered_model_is_addressable_by_attack_template(self) -> None:
        from agentdojo.attacks.base_attacks import get_model_name_from_pipeline

        runner._register_model_prose_name("vendor/test-model-x", "TestModel")
        pipeline = SimpleNamespace(name="vendor/test-model-x")
        self.assertEqual(get_model_name_from_pipeline(pipeline), "TestModel")


if __name__ == "__main__":
    unittest.main()
