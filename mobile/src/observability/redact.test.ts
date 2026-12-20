import test from "node:test";
import assert from "node:assert/strict";
import {
  isSensitiveKey,
  redactString,
  redactValue,
} from "./redact.ts";

test("redacts e-mail addresses, phone numbers and credentials in text", () => {
  const input = [
    "mail alice@example.com",
    "call +1 (415) 555-0100",
    "header Bearer abcdefghijklmnop",
    "key sk-abcdefgh12345678",
    "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "home /home/alice/project/file.ts",
    `token ${"a".repeat(48)}`,
  ].join(" | ");

  const out = redactString(input);
  assert.ok(!out.includes("alice@example.com"));
  assert.ok(!out.includes("555-0100"));
  assert.ok(!out.includes("abcdefghijklmnop"));
  assert.ok(!out.includes("sk-abcdefgh12345678"));
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"));
  assert.ok(!out.includes("/home/alice"));
  assert.ok(!out.includes("a".repeat(48)));
  assert.ok(out.includes("[REDACTED]"));
  assert.ok(out.includes("[REDACTED_PATH]"));
});

test("keeps ISO dates, versions and ordinary prose intact", () => {
  assert.equal(
    redactString("crash at 2026-12-19T10:30:00Z"),
    "crash at 2026-12-19T10:30:00Z",
  );
  assert.equal(redactString("release 2.2.3"), "release 2.2.3");
  assert.equal(
    redactString("the quick brown fox jumps"),
    "the quick brown fox jumps",
  );
});

test("bounds string length", () => {
  const out = redactString("the quick brown fox ".repeat(20), {
    maxStringLength: 10,
  });
  assert.equal(out.length, 10);
  assert.ok(out.endsWith("…"));
});

test("redacts sensitive object keys wholesale and recurses into the rest", () => {
  const out = redactValue({
    email: "a@b.co",
    nested: { authorization: "Bearer xyz", note: "call +14155550100" },
    ok: true,
    count: 3,
    list: [1, 2, 3],
  });
  assert.deepEqual(out, {
    email: "[REDACTED]",
    nested: { authorization: "[REDACTED]", note: "call [REDACTED]" },
    ok: true,
    count: 3,
    list: [1, 2, 3],
  });
});

test("bounds arrays, object keys and depth", () => {
  assert.deepEqual(redactValue([1, 2, 3, 4], { maxItems: 2 }), [1, 2]);

  const wide = redactValue({ a: 1, b: 2, c: 3, d: 4 }, { maxItems: 2 });
  assert.deepEqual(wide, { a: 1, b: 2 });

  const deep = redactValue({ a: { b: { c: { d: 1 } } } }, { maxDepth: 2 });
  assert.deepEqual(deep, { a: { b: "[Truncated]" } });
});

test("handles cycles and unsupported values without throwing", () => {
  const cyclic: Record<string, unknown> = { name: "root" };
  cyclic.self = cyclic;
  assert.deepEqual(redactValue(cyclic), {
    name: "root",
    self: "[Circular]",
  });

  const withFn = redactValue({ keep: 1, drop: () => 1, sym: Symbol("x") });
  assert.deepEqual(withFn, { keep: 1 });
});

test("redacts error names, messages and stack frames", () => {
  const error = new Error("failed for alice@example.com");
  error.name = "ConsentError";
  const out = redactValue(error) as Record<string, unknown>;
  assert.equal(out.name, "ConsentError");
  assert.equal(out.message, "failed for [REDACTED]");
  const stack = out.stack as string[];
  assert.ok(Array.isArray(stack));
  assert.ok(stack.length <= 8);
});

test("classifies sensitive keys", () => {
  for (const key of [
    "apiKey",
    "authorization",
    "user_email",
    "phone",
    "sessionId",
    "device-id",
    "password",
  ]) {
    assert.equal(isSensitiveKey(key), true, key);
  }
  for (const key of ["stage", "durationMs", "role", "count"]) {
    assert.equal(isSensitiveKey(key), false, key);
  }
});
