import { describe, expect, it } from "vitest";
import { redactTaskEvent, redactTaskEvents, redactText } from "../redact.js";
import type { TaskEvent } from "../contract.js";

describe("Savvy event redaction", () => {
  it("masks bearer tokens, provider keys and key/value secrets", () => {
    const samples = [
      "Authorization: Bearer abcdef1234567890",
      "used key sk-proj-abcdefghijklmnop",
      "github token ghp_abcdefghijklmnopqrstuvwxyz",
      "password=hunter2secret",
      'api_key: "super-secret-value"',
      "postgres://alice:s3cret@db.internal/app",
      "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----",
    ];
    for (const sample of samples) {
      const redacted = redactText(sample);
      expect(redacted).toContain("[REDACTED]");
      expect(redacted).not.toContain("hunter2secret");
      expect(redacted).not.toContain("abcdef1234567890");
      expect(redacted).not.toContain("MIIEow");
      expect(redacted).not.toContain("s3cret@");
    }
  });

  it("leaves ordinary prose intact and is idempotent", () => {
    const prose = "Clicked the Save button on the invoice form (step 2 of 5).";
    expect(redactText(prose)).toBe(prose);
    const once = redactText("token=abcdef123456");
    expect(redactText(once)).toBe(once);
  });

  it("redacts event messages and approval payloads", () => {
    const event: TaskEvent = {
      seq: 4,
      taskId: "t1",
      kind: "approval_request",
      level: "warn",
      message: "typing sk-live-abcdefghijklmnop into password field",
      at: null,
      approval: {
        id: "a1",
        action: "type password=hunter2secret",
        risk: "write",
        summary: "Use Bearer abcdef1234567890",
      },
    };
    const [redacted] = redactTaskEvents([event]);
    expect(redacted!.message).not.toContain("sk-live");
    expect(redacted!.approval!.action).not.toContain("hunter2secret");
    expect(redacted!.approval!.summary).not.toContain("abcdef1234567890");
    expect(redacted!.approval!.id).toBe("a1");
    expect(redactTaskEvent(event).seq).toBe(4);
  });
});
