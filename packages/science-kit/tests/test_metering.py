import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from dirgha_science.metering import MeterReading, cross_check_budget, parse_provider_usage


class ParseProviderUsageTests(unittest.TestCase):
    def test_parse_valid_log_line(self):
        text = 'starting\n{"tokens": 1234, "usd": 0.56}\ndone\n'
        reading = parse_provider_usage(text)
        self.assertEqual(reading, MeterReading(tokens=1234, usd=0.56, source="provider-log"))

    def test_parse_takes_last_matching_line(self):
        text = '{"tokens": 1, "usd": 0.1}\n{"tokens": 2}\nnot json\n'
        reading = parse_provider_usage(text)
        self.assertEqual(reading.tokens, 2)
        self.assertEqual(reading.usd, 0.0)

    def test_parse_absent_or_garbage_returns_none(self):
        self.assertIsNone(parse_provider_usage(""))
        self.assertIsNone(parse_provider_usage("no json here\n{\"other\": 1}\n"))
        self.assertIsNone(parse_provider_usage('{"tokens": "lots", "usd": "free"}'))


class CrossCheckBudgetTests(unittest.TestCase):
    def test_match_is_verified(self):
        provider = MeterReading(tokens=1005, usd=0.50, source="provider-log")
        result = cross_check_budget(1000, 0.50, provider)
        self.assertEqual(result["tokens"], 1005)
        self.assertEqual(result["usd"], 0.50)
        self.assertEqual(result["token_source"], "provider-metered")
        self.assertTrue(result["meter_verified"])
        self.assertAlmostEqual(result["discrepancy_pct"], 0.5)

    def test_mismatch_provider_numbers_win_and_unverified(self):
        provider = MeterReading(tokens=1500, usd=0.75, source="provider-log")
        result = cross_check_budget(1000, 0.50, provider)
        self.assertEqual(result["tokens"], 1500)
        self.assertEqual(result["usd"], 0.75)
        self.assertEqual(result["token_source"], "provider-metered")
        self.assertFalse(result["meter_verified"])
        self.assertAlmostEqual(result["discrepancy_pct"], 50.0)

    def test_absent_provider_is_self_reported_unverified(self):
        result = cross_check_budget(1000, 0.50, None)
        self.assertEqual(result["tokens"], 1000)
        self.assertEqual(result["usd"], 0.50)
        self.assertEqual(result["token_source"], "worker-self-reported")
        self.assertFalse(result["meter_verified"])
        self.assertIsNone(result["discrepancy_pct"])


if __name__ == "__main__":
    unittest.main()
