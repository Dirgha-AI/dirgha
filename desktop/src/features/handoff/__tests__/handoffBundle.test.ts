import { describe, expect, it } from "vitest";

import {
  HANDOFF_FORMAT,
  HANDOFF_SCHEMA_VERSION,
  buildSessionHandoff,
  findSecret,
  handoffFilename,
  parseSessionHandoff,
  redactSecrets,
  serializeSessionHandoff,
  validateSessionHandoff,
} from "../handoffBundle";
import {
  catchHandoffError,
  items,
  minimalBundle,
  message,
  source,
  turns,
} from "./fixtures";

describe("buildSessionHandoff", () => {
  it("carries the supported conversation, model and workspace fields", () => {
    const bundle = buildSessionHandoff(source());
    expect(bundle.format).toBe(HANDOFF_FORMAT);
    expect(bundle.schemaVersion).toBe(HANDOFF_SCHEMA_VERSION);
    expect(bundle.createdAt).toBe("2026-12-02T12:00:00.000Z");
    expect(bundle.workspace).toEqual({
      projectId: "proj-1",
      displayName: "Demo",
      path: "/work/demo",
      worktreePath: "/work/demo/.dirgha/worktrees/auth-fix",
    });
    expect(bundle.session).toEqual({
      threadId: "thread-1",
      title: "Ship the auth fix",
      mode: "code",
      status: "idle",
      model: "claude-sonnet-4-5",
      connectionId: "conn-1",
      reasoningEffort: "high",
      contextWindow: 200_000,
      accessPresetOverride: "ask",
      createdAt: "2026-12-01T10:01:00.000Z",
      updatedAt: "2026-12-02T09:30:00.000Z",
      archivedAt: null,
    });
    expect(bundle.messages.map((entry) => entry.role)).toEqual([
      "user",
      "tool",
      "assistant",
      // Turn 2's prompt is carried even though its items were an error.
      "user",
      "system",
    ]);
    // Private thinking never leaves the machine.
    expect(
      bundle.messages.some((entry) => entry.text.includes("thinking")),
    ).toBe(false);
    // Raw tool payloads are not carried; the summary is.
    expect(bundle.messages[1]?.text).toBe("Ran npm test");
    expect(JSON.stringify(bundle)).not.toContain("live-token-value-123456");
    expect(bundle.messages[0]?.skillIds).toEqual(["debug"]);
  });

  it("falls back to the Turn prompt when no user item was replayed", () => {
    const bundle = buildSessionHandoff(
      source({ items: items.filter((item) => item.kind !== "user_message") }),
    );
    expect(bundle.messages[0]).toMatchObject({
      role: "user",
      text: "Fix the login redirect",
      turnId: "turn-1",
      skillIds: ["debug"],
    });
  });

  it("carries only the open Session, never another thread's turns", () => {
    const bundle = buildSessionHandoff(
      source({
        turns: [
          ...turns,
          {
            ...turns[0]!,
            id: "turn-other",
            threadId: "thread-2",
            prompt: "Another Session's secret plan",
          },
        ],
        items: [
          ...items,
          {
            ...items[0]!,
            id: "item-other",
            threadId: "thread-2",
            turnId: "turn-other",
            payload: { text: "Another Session's secret plan" },
          },
        ],
      }),
    );
    expect(bundle.messages.some((entry) => entry.text === "Another Session's secret plan")).toBe(
      false,
    );
    expect(bundle.session.threadId).toBe("thread-1");
  });

  it("keeps a fresh Session as an empty but valid handoff", () => {
    const bundle = buildSessionHandoff(source({ turns: [], items: [] }));
    expect(bundle.messages).toEqual([]);
    expect(validateSessionHandoff(serializeSessionHandoff(bundle))).toMatchObject({
      ok: true,
    });
  });
});

describe("export/import round-trip", () => {
  it("is lossless for every supported field", () => {
    const bundle = buildSessionHandoff(source());
    const text = serializeSessionHandoff(bundle);
    const parsed = parseSessionHandoff(text);
    expect(parsed).toEqual(bundle);
    expect(serializeSessionHandoff(parsed)).toBe(text);
  });

  it("round-trips a bundle with a redacted field losslessly", () => {
    const bundle = buildSessionHandoff(
      source({
        items: [
          {
            ...items[0]!,
            payload: { text: `Use ${fakeOpenAiKey} for auth` },
          },
        ],
        turns: [turns[0]!],
      }),
    );
    const text = serializeSessionHandoff(bundle);
    expect(text).not.toContain("sk-live-");
    const parsed = parseSessionHandoff(text);
    expect(parsed).toEqual(bundle);
    expect(parsed.redactions).toBeGreaterThan(0);
  });

  it("names the file from the Session title and the export day", () => {
    expect(handoffFilename(buildSessionHandoff(source()))).toBe(
      "dirgha-handoff-ship-the-auth-fix-20261202.json",
    );
  });
});

// Synthetic credentials are assembled at runtime so a repository secret scan
// never has to reason about a literal test key.
const fakeGitHubToken = ["ghp_", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
const fakePassword = ["hunter2", "hunter2"].join("");
const fakeOpenAiKey = ["sk-", "live-abcdefghijklmnopqrstuvwxyz123456"].join("");

describe("secrets are excluded on export", () => {
  it("redacts credentials in the title, paths and message text", () => {
    const bundle = buildSessionHandoff(
      source({
        thread: {
          ...source().thread,
          title: `Rotate ${fakeGitHubToken}`,
          workspacePath: `/work/demo/password=${fakePassword}`,
        },
      }),
    );
    const text = serializeSessionHandoff(bundle);
    expect(text).not.toContain(fakeGitHubToken);
    expect(text).not.toContain(fakePassword);
    expect(bundle.redactions).toBeGreaterThanOrEqual(2);
    expect(parseSessionHandoff(text)).toEqual(bundle);
  });

  it("refuses to export a bundle that still looks like it holds one", () => {
    const error = catchHandoffError(() =>
      serializeSessionHandoff(
        minimalBundle({
          messages: [
            message({
              text: `Authorization: Bearer ${"abcdefghijklmnopqrstuvwxyz012345"}`,
            }),
          ],
        }),
      ),
    );
    expect(error.code).toBe("contains_secret");
  });

  it("refuses to export a bundle over the size limit", () => {
    const long = "y".repeat(2048);
    const error = catchHandoffError(() =>
      serializeSessionHandoff(
        minimalBundle({
          messages: Array.from({ length: 600 }, (_, index) =>
            message({ text: `${index} ${long}` }),
          ),
        }),
      ),
    );
    expect(error.code).toBe("too_large");
  });

  it("recognises the credential shapes it claims to", () => {
    expect(findSecret(["AKIA", "IOSFODNN7EXAMPLE"].join(""))).not.toBeNull();
    expect(
      findSecret("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"),
    ).not.toBeNull();
    expect(redactSecrets(`Bearer ${"abcdefghijklmnopqrstu"}`).count).toBe(1);
    expect(findSecret("The redirect is fixed.")).toBeNull();
    expect(findSecret("api_key = [redacted]")).toBeNull();
  });
});
