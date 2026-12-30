import { describe, expect, it } from "vitest";
import {
  isSensitiveKey,
  maskGuardRecord,
  maskGuardString,
  maskGuardValue,
} from "../masking.js";

describe("maskGuardString", () => {
  it("masks bearer tokens, inline secret assignments and env-style secrets", () => {
    expect(maskGuardString("Authorization: Bearer abc123.def-456").value).toBe(
      "Authorization: Bearer [MASKED]",
    );
    expect(maskGuardString("api_key=sk_live_value123").value).toContain("[MASKED]");
    expect(maskGuardString("password: hunter2").value).toContain("[MASKED]");
    expect(maskGuardString("MY_SECRET_TOKEN=abc123xyz").value).toBe(
      "MY_SECRET_TOKEN=[MASKED]",
    );
  });

  it("masks credential token shapes", () => {
    const openaiLike = `sk-${"A".repeat(24)}`;
    const githubLike = `ghp_${"b".repeat(24)}`;
    const masked = maskGuardString(`key ${openaiLike} and ${githubLike}`);
    expect(masked.value).not.toContain(openaiLike);
    expect(masked.value).not.toContain(githubLike);
    expect(masked.value.match(/\[SECRET\]/g)?.length).toBe(2);
  });

  it("masks emails, PANs, Aadhaar numbers, phones and payment cards", () => {
    expect(maskGuardString("contact ops@example.test").value).toBe("contact [EMAIL]");
    expect(maskGuardString("PAN ABCDE1234F").value).toContain("[PAN]");
    expect(maskGuardString("id 1234 5678 9012").value).toBe("id [AADHAAR]");
    expect(maskGuardString("call +1 415 555 0132").value).toBe("call [PHONE]");
    expect(maskGuardString("card 4111 1111 1111 1111").value).toBe("card [CARD]");
  });

  it("does not mask a non-Luhn 16-digit string as a card", () => {
    const { value } = maskGuardString("order 1234567890123456");
    expect(value).toBe("order 1234567890123456");
    expect(value).not.toContain("[CARD]");
  });

  it("masks OTP assignments and url userinfo", () => {
    expect(maskGuardString("otp=123456").value).toBe("otp=[OTP]");
    expect(maskGuardString("https://user:secret@example.test/path").value).toContain(
      "://user:[MASKED]@",
    );
  });

  it("truncates strings past maxStringLength", () => {
    const long = "x".repeat(600);
    const { value } = maskGuardString(long);
    expect(value.length).toBe(512);
    expect(value.endsWith("…")).toBe(true);

    const custom = maskGuardString(long, { maxStringLength: 20 });
    expect(custom.value.length).toBe(20);
  });

  it("is idempotent and reports no redactions on already-masked text", () => {
    const once = maskGuardString("Bearer abcdefgh ijklmnop ops@example.test");
    const twice = maskGuardString(once.value);
    expect(twice.value).toBe(once.value);
    expect(twice.redactions).toBe(0);
    expect(once.redactions).toBeGreaterThan(0);
  });
});

describe("isSensitiveKey", () => {
  it("matches credential-shaped key names case-insensitively", () => {
    for (const key of ["apiKey", "API_KEY", "access-token", "passWord", "private_key", "cookie"]) {
      expect(isSensitiveKey(key), key).toBe(true);
    }
    for (const key of ["model", "path", "user_name", "count"]) {
      expect(isSensitiveKey(key), key).toBe(false);
    }
  });

  it("accepts extra string and RegExp key patterns", () => {
    expect(isSensitiveKey("model", ["custom"])).toBe(false);
    expect(isSensitiveKey("customField", ["custom"])).toBe(true);
    expect(isSensitiveKey("ssn_value", [/^ssn_/])).toBe(true);
    expect(isSensitiveKey("model", [/^ssn_/])).toBe(false);
  });
});

describe("maskGuardValue", () => {
  it("masks sensitive keys and secret values recursively without mutating the input", () => {
    const input = {
      apiKey: "plain-value",
      nested: { email: "ops@example.test", note: "Bearer abcdef" },
      list: [`sk-${"C".repeat(24)}`],
    };
    const snapshot = structuredClone(input);
    const result = maskGuardValue(input);
    expect(input).toEqual(snapshot);
    expect(result.applied).toBe(true);
    expect(result.redactions).toBeGreaterThan(0);
    const value = result.value as {
      apiKey: string;
      nested: { email: string; note: string };
      list: string[];
    };
    expect(value.apiKey).toBe("[MASKED]");
    expect(value.nested.email).toBe("[EMAIL]");
    expect(value.nested.note).toBe("Bearer [MASKED]");
    expect(value.list[0]).toBe("[SECRET]");
  });

  it("handles cycles, depth limits and item caps", () => {
    const circular: Record<string, unknown> = { name: "root" };
    circular.self = circular;
    const masked = maskGuardValue(circular).value as Record<string, unknown>;
    expect(masked.self).toBe("[CIRCULAR]");

    const deep = { a: { b: { c: { d: { e: 1 } } } } };
    const shallow = maskGuardValue(deep, { maxDepth: 2 }).value as {
      a: { b: string };
    };
    expect(shallow.a.b).toBe("[MAX_DEPTH]");

    const many = Array.from({ length: 10 }, (_v, i) => i);
    const capped = maskGuardValue(many, { maxItems: 3 }).value as unknown[];
    expect(capped).toEqual([0, 1, 2, "[TRUNCATED]"]);
  });

  it("masks OTP-shaped values under OTP-like keys", () => {
    const result = maskGuardValue({ otp: "123456", code: 654321 });
    expect((result.value as { otp: string }).otp).toBe("[OTP]");
    expect(result.redactions).toBeGreaterThanOrEqual(1);
  });

  it("leaves an already-masked value with zero redactions", () => {
    const result = maskGuardValue({ token: "[MASKED]" });
    expect(result.redactions).toBe(0);
    expect(result.applied).toBe(false);
  });

  it("returns a plain record from maskGuardRecord", () => {
    const result = maskGuardRecord({ apiKey: "plain-value", ok: true });
    expect(result.value).toEqual({ apiKey: "[MASKED]", ok: true });
    expect(result.applied).toBe(true);
    expect(result.redactions).toBe(1);
  });
});
