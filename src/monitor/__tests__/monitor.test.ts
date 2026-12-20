import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  normalizeMessage,
  parseLogText,
  redactText,
  triageLogs,
} from "../index.js";

const FIXTURE_LOG = fileURLToPath(
  new URL("../../../fixtures/monitor/logs/production.log", import.meta.url),
);

const CANARIES = [
  "oncall.engineer@example.com",
  "leak@example.com",
  "10.42.7.19",
  "sk-live-canary-abcdef123456",
  "ghp_CanaryToken1234567890abcdef",
  "123e4567-e89b-12d3-a456-426614174000",
  "9876543210987",
  "customer-1234567890",
];

describe("monitor redaction", () => {
  it("redacts emails, auth headers, tokens, IPs, UUIDs, SSNs and long ids", () => {
    const input = [
      "Authorization: Bearer sk-live-abcdefgh12345678",
      "user alice@example.com from 10.0.0.12",
      "id 123e4567-e89b-12d3-a456-426614174000 ssn 123-45-6789 order 9876543210",
      "token=ghp_abcdefghijklmnopqrst jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.signature123",
      'password: "hunter2"',
    ].join("\n");
    const res = redactText(input);
    expect(res.text).not.toContain("alice@example.com");
    expect(res.text).not.toContain("sk-live-abcdefgh12345678");
    expect(res.text).not.toContain("10.0.0.12");
    expect(res.text).not.toContain("123e4567-e89b-12d3-a456-426614174000");
    expect(res.text).not.toContain("123-45-6789");
    expect(res.text).not.toContain("9876543210");
    expect(res.text).not.toContain("ghp_abcdefghijklmnopqrst");
    expect(res.text).not.toContain("hunter2");
    expect(res.text).toContain("[REDACTED_AUTHORIZATION]");
    expect(res.text).toContain("[REDACTED_EMAIL]");
    expect(res.text).toContain("[REDACTED_IP]");
    expect(res.text).toContain("[REDACTED_JWT]");
    expect(res.text).toContain("[REDACTED_SECRET]");
    expect(res.text).toContain("[REDACTED_ID]");
    expect(res.counts.email).toBeGreaterThanOrEqual(1);
    expect(res.counts.ip).toBeGreaterThanOrEqual(1);
    expect(res.counts.uuid).toBeGreaterThanOrEqual(1);
  });

  it("does not mistake HH:MM:SS timestamps for IPv6 addresses", () => {
    const res = redactText("2026-12-19T10:00:00Z worker heartbeat ok at 10:00:00");
    expect(res.text).toContain("10:00:00");
    expect(res.text).not.toContain("[REDACTED_IP]");
  });
});

describe("monitor ingestion", () => {
  it("parses JSON lines, plain lines, JS stacks and Python tracebacks", async () => {
    const text = await readFile(FIXTURE_LOG, "utf8");
    const parsed = parseLogText(text);
    expect(parsed.stats.unparseable).toBe(1);
    expect(parsed.unparseable[0].reason).toBe("invalid_json");
    expect(parsed.stats.jsonLines).toBe(9);
    expect(parsed.stats.plainLines).toBe(6);
    expect(parsed.stats.parsedEvents).toBe(15);
    expect(parsed.stats.stackEvents).toBe(11);

    const py = parsed.events.find((e) => e.message.startsWith("KeyError:"));
    expect(py).toBeDefined();
    expect(py?.errorType).toBe("KeyError");
    expect(py?.stack).toContain('File "/srv/app/app/settings.py"');
    expect(py?.severity).toBe("error");

    const heartbeat = parsed.events.find((e) => e.message.includes("heartbeat"));
    expect(heartbeat?.severity).toBe("info");
    expect(heartbeat?.timestamp).toBe("2026-12-19T10:04:00.000Z");

    const warning = parsed.events.find((e) => e.severity === "warning");
    expect(warning?.message).toContain("[REDACTED_EMAIL]");
    expect(warning?.message).toContain("[REDACTED_IP]");
  });

  it("parses a top-level JSON array and normalizes numeric/offset timestamps", () => {
    const parsed = parseLogText(
      JSON.stringify([
        {
          timestamp: "2026-12-19T10:00:00+05:30",
          level: "WARN",
          msg: "slow query took 42ms for alice@example.com",
        },
        { ts: 1700000000, severity: 3, message: "upstream failed" },
      ]),
    );
    expect(parsed.events).toHaveLength(2);
    expect(parsed.events[0].timestamp).toBe("2026-12-19T04:30:00.000Z");
    expect(parsed.events[0].severity).toBe("warning");
    expect(parsed.events[0].message).toContain("[REDACTED_EMAIL]");
    expect(parsed.events[1].severity).toBe("error");
    expect(parsed.events[1].timestamp).toBe("2023-11-14T22:13:20.000Z");
  });

  it("is honest about unparseable and empty input", () => {
    const garbage = parseLogText(
      '{broken json for leak@example.com\n\u0000\u0001binary junk\n',
    );
    expect(garbage.events).toHaveLength(0);
    expect(garbage.unparseable).toHaveLength(2);
    expect(garbage.unparseable.map((u) => u.reason)).toEqual([
      "invalid_json",
      "binary_or_control_chars",
    ]);
    expect(garbage.unparseable[0].sample).toContain("[REDACTED_EMAIL]");
    expect(garbage.unparseable[0].sample).not.toContain("leak@example.com");

    const report = triageLogs('{broken json for leak@example.com\n');
    expect(report.status).toBe("no_parseable_events");
    expect(report.groups).toEqual([]);
    expect(report.warnings.join(" ")).toContain("no parseable log events");
    expect(JSON.stringify(report)).not.toContain("leak@example.com");

    const empty = triageLogs("   \n\n");
    expect(empty.status).toBe("empty");
    expect(empty.summary.occurrences).toBe(0);
  });
});

describe("monitor triage grouping and dedupe", () => {
  it("groups fixture logs by root cause, dedupes bursts, and redacts all output", async () => {
    const text = await readFile(FIXTURE_LOG, "utf8");
    const report = triageLogs(text, { source: FIXTURE_LOG });
    expect(report.status).toBe("ok");
    expect(report.summary.groups).toBe(7);
    expect(report.summary.occurrences).toBe(15);
    expect(report.summary.bursts).toBe(9);
    expect(report.summary.suppressedDuplicates).toBe(6);
    expect(report.summary.bySeverity.error).toBe(12);
    expect(report.summary.bySeverity.warning).toBe(2);
    expect(report.summary.bySeverity.info).toBe(1);

    const retry = report.groups[0];
    expect(retry.rootCause).toBe(
      "TypeError: Cannot read properties of undefined (reading 'delayMs')",
    );
    expect(retry.errorType).toBe("TypeError");
    expect(retry.severity).toBe("error");
    expect(retry.occurrenceCount).toBe(7);
    expect(retry.burstCount).toBe(2);
    expect(retry.suppressedDuplicates).toBe(5);
    expect(retry.bursts.map((b) => b.count)).toEqual([5, 2]);
    expect(retry.firstSeen).toBe("2026-12-19T10:00:00.000Z");
    expect(retry.lastSeen).toBe("2026-12-19T10:05:10.000Z");
    expect(retry.sources).toEqual(["checkout-api"]);

    const client = report.groups.find((g) =>
      g.rootCause.includes("reading 'trim'"),
    );
    expect(client?.occurrenceCount).toBe(2);
    expect(client?.burstCount).toBe(2);
    expect(client?.suppressedDuplicates).toBe(0);

    const warning = report.groups.find((g) => g.severity === "warning");
    expect(warning?.occurrenceCount).toBe(2);
    expect(warning?.burstCount).toBe(1);
    expect(warning?.suppressedDuplicates).toBe(1);

    const serialized = JSON.stringify(report);
    for (const canary of CANARIES) {
      expect(serialized).not.toContain(canary);
    }
    expect(serialized).toContain("[REDACTED_EMAIL]");
    expect(serialized).toContain("[REDACTED_IP]");
    expect(serialized).toContain("[REDACTED_AUTHORIZATION]");
    expect(serialized).toContain("[REDACTED_SECRET]");
  });

  it("is deterministic across repeated runs", async () => {
    const text = await readFile(FIXTURE_LOG, "utf8");
    const a = JSON.stringify(triageLogs(text, { source: "prod.log" }));
    const b = JSON.stringify(triageLogs(text, { source: "prod.log" }));
    expect(a).toBe(b);
  });

  it("normalizes variable values without collapsing distinct root causes", () => {
    expect(normalizeMessage("Request 42 failed after 1.5s at 2026-12-19T10:00:00Z")).toBe(
      "Request <n> failed after <n>s at <ts>",
    );
    expect(normalizeMessage("TypeError: Cannot read properties of undefined (reading 'delayMs')")).toBe(
      "TypeError: Cannot read properties of undefined (reading 'delayMs')",
    );
  });

  it("respects a custom burst window", () => {
    const text = [
      "2026-12-19T10:00:00Z ERROR upstream timeout",
      "2026-12-19T10:00:10Z ERROR upstream timeout",
    ].join("\n");
    expect(triageLogs(text, { burstWindowMs: 5_000 }).groups[0].burstCount).toBe(2);
    expect(triageLogs(text, { burstWindowMs: 10_000 }).groups[0].burstCount).toBe(1);
  });
});
