import { describe, expect, it } from "vitest";

import {
  HANDOFF_FORMAT,
  HANDOFF_MAX_BYTES,
  HANDOFF_MAX_MESSAGES,
  parseSessionHandoff,
  serializeSessionHandoff,
  validateSessionHandoff,
} from "../handoffBundle";
import { buildSessionHandoff } from "../handoffBundle";
import { catchHandoffError, message, minimalBundle, source } from "./fixtures";

const fakeOpenAiKey = ["sk-", "live-abcdefghijklmnopqrstuvwxyz012345"].join("");

function expectRejected(
  run: () => unknown,
  code: string,
): Error & { code?: string } {
  const error = catchHandoffError(run);
  expect(error.code).toBe(code);
  return error;
}

describe("import fails closed", () => {
  it("rejects an empty document", () => {
    expectRejected(() => parseSessionHandoff("   \n"), "empty");
  });

  it("rejects malformed JSON", () => {
    const error = expectRejected(
      () => parseSessionHandoff('{"format": "dirgha.session-handoff",'),
      "malformed_json",
    );
    expect(error.message).toContain("valid JSON");
  });

  it("rejects another document format", () => {
    expectRejected(
      () => parseSessionHandoff(JSON.stringify({ format: "other", schemaVersion: 1 })),
      "unsupported_format",
    );
  });

  it("rejects an unknown schema version before looking at fields", () => {
    for (const schemaVersion of [2, 99, "2", null, undefined]) {
      const document =
        schemaVersion === undefined
          ? { format: HANDOFF_FORMAT, futureField: true }
          : { format: HANDOFF_FORMAT, schemaVersion, futureField: true };
      const error = expectRejected(
        () => parseSessionHandoff(JSON.stringify(document)),
        "unknown_version",
      );
      expect(error.message).toContain("newer Dirgha");
    }
  });

  it("rejects an oversized document before parsing it", () => {
    const oversized = `{"format":"${HANDOFF_FORMAT}","pad":"${"x".repeat(
      HANDOFF_MAX_BYTES,
    )}"}`;
    const error = expectRejected(
      () => parseSessionHandoff(oversized),
      "too_large",
    );
    expect(error.message).toContain("KiB");
  });

  it("rejects an incomplete or unexpected shape", () => {
    expectRejected(
      () =>
        parseSessionHandoff(
          JSON.stringify(
            minimalBundle({
              session: { ...minimalBundle().session, title: 3 as never },
            }),
          ),
        ),
      "invalid_shape",
    );
    expectRejected(
      () =>
        parseSessionHandoff(JSON.stringify({ ...minimalBundle(), extra: true })),
      "invalid_shape",
    );
    expectRejected(
      () =>
        parseSessionHandoff(
          JSON.stringify({
            ...minimalBundle(),
            messages: [{ role: "root", text: "hi", skillIds: [] }],
          }),
        ),
      "invalid_shape",
    );
  });

  it("rejects more messages than the cap", () => {
    expectRejected(
      () =>
        parseSessionHandoff(
          JSON.stringify({
            ...minimalBundle(),
            messages: Array.from({ length: HANDOFF_MAX_MESSAGES + 1 }, () =>
              message(),
            ),
          }),
        ),
      "too_many_messages",
    );
  });

  it("rejects an imported bundle that carries credentials", () => {
    const error = expectRejected(
      () =>
        parseSessionHandoff(
          JSON.stringify(
            minimalBundle({
              messages: [
                message({
                  text: `token: ${fakeOpenAiKey}`,
                }),
              ],
            }),
          ),
        ),
      "contains_secret",
    );
    expect(error.message).toContain("must not contain credentials");
  });

  it("returns a named error instead of throwing in the validating form", () => {
    const result = validateSessionHandoff('{"format":"nope"}');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("unsupported_format");
      expect(result.message).toContain("not a Dirgha session handoff");
    }
  });

  it("validates a well-formed bundle", () => {
    const text = serializeSessionHandoff(buildSessionHandoff(source()));
    const result = validateSessionHandoff(text);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.bundle.session.threadId).toBe("thread-1");
  });
});
