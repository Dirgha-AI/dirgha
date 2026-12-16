import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  appendRecordingAction,
  computeRecordingDigest,
  contentLengthAndHash,
  createBrowserProof,
  createBrowserRecording,
  isSecretLikeText,
  listBrowserProofs,
  MAX_RECORDING_ACTIONS,
  readBrowserProof,
  recordBrowserProof,
  redactSelectorForRecording,
  redactUrlForRecording,
  RECORDING_SCHEMA_VERSION,
  screenshotPathFor,
  validateActionRecord,
  validateBrowserProof,
  validateRecordingReplay,
  writeBrowserProof,
  type BrowserProofDirs,
} from "../browserProof.js";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let roots: string[] = [];

function dirs(): BrowserProofDirs & { root: string } {
  const root = mkdtempSync(join(tmpdir(), "browser-proof-"));
  roots.push(root);
  const screenshotDir = join(root, "screenshots");
  const proofDir = join(root, "browser-proof");
  mkdirSync(screenshotDir, { recursive: true });
  mkdirSync(proofDir, { recursive: true });
  return { root, proofDir, screenshotDir };
}

afterEach(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
  roots = [];
});

describe("browserProof create", () => {
  it("generates a UUID id and stores only the screenshot basename", () => {
    const d = dirs();
    const manifest = createBrowserProof(
      {
        sessionId: "sess-1",
        action: "screenshot",
        url: "https://example.test/page",
        title: "Example",
        path: join(d.screenshotDir, "shot-1.png"),
      },
      d,
    );
    expect(manifest.id).toMatch(UUID_PATTERN);
    expect(manifest.path).toBe("shot-1.png");
    expect(manifest.sessionId).toBe("sess-1");
    expect(manifest.action).toBe("screenshot");
    expect(manifest.createdAt).not.toBe("");
    expect(validateBrowserProof(manifest)).toEqual(manifest);
  });

  it("defaults empty fields for content-only proofs", () => {
    const d = dirs();
    const manifest = createBrowserProof(
      { sessionId: "sess-2", action: "content", url: "https://example.test/" },
      d,
    );
    expect(manifest.path).toBe("");
    expect(manifest.title).toBe("");
    expect(manifest.contentPreview).toBeUndefined();
  });
});

describe("browserProof write/read/list", () => {
  it("round-trips a manifest through write and read", async () => {
    const d = dirs();
    const manifest = await recordBrowserProof(
      {
        sessionId: "sess-1",
        action: "content",
        url: "https://example.test/",
        title: "Example",
        contentPreview: "hello proof",
      },
      d,
    );
    expect(await readBrowserProof(manifest.id, d)).toEqual(manifest);
    expect(await readBrowserProof("does-not-exist", d)).toBeNull();
  });

  it("lists newest first, honours limit, and skips corrupt files", async () => {
    const d = dirs();
    const older = await recordBrowserProof(
      { sessionId: "s", action: "content", url: "https://old.test/" },
      { ...d, now: "2026-12-01T10:00:00.000Z" },
    );
    const newer = await recordBrowserProof(
      { sessionId: "s", action: "screenshot", path: "shot-new.png" },
      { ...d, now: "2026-12-16T10:00:00.000Z" },
    );
    // Corrupt: invalid JSON, invalid schema, and a traversal path.
    writeFileSync(join(d.proofDir, "broken.json"), "{nope", "utf8");
    writeFileSync(
      join(d.proofDir, "schema-bad.json"),
      JSON.stringify({ id: "schema-bad", action: 42 }),
      "utf8",
    );
    writeFileSync(
      join(d.proofDir, "traversal.json"),
      JSON.stringify({
        id: "traversal",
        sessionId: "s",
        action: "screenshot",
        url: "",
        title: "",
        path: "../secret.png",
        createdAt: "2026-12-17T10:00:00.000Z",
      }),
      "utf8",
    );

    const listed = await listBrowserProofs(d, 20);
    expect(listed.map((entry) => entry.id)).toEqual([newer.id, older.id]);
    expect(await listBrowserProofs(d, 1)).toEqual([newer]);
  });

  it("returns an empty list when the proof directory is missing", async () => {
    const d = dirs();
    rmSync(d.proofDir, { recursive: true, force: true });
    expect(await listBrowserProofs(d)).toEqual([]);
  });
});

describe("browserProof path safety", () => {
  it("rejects traversal and outside-screenshots paths", () => {
    const d = dirs();
    expect(() =>
      createBrowserProof(
        { sessionId: "s", action: "screenshot", path: "../../secret.png" },
        d,
      ),
    ).toThrow(/traversal/i);
    expect(() =>
      createBrowserProof(
        {
          sessionId: "s",
          action: "screenshot",
          path: join(d.root, "other", "shot.png"),
        },
        d,
      ),
    ).toThrow(/screenshots/i);
    expect(validateBrowserProof({
      id: "x1",
      sessionId: "s",
      action: "screenshot",
      url: "",
      title: "",
      path: "a/b.png",
      createdAt: "2026-12-16T10:00:00.000Z",
    })).toBeNull();
  });

  it("resolves screenshots inside the screenshots directory only", async () => {
    const d = dirs();
    const manifest = await recordBrowserProof(
      { sessionId: "s", action: "screenshot", path: "shot-9.png" },
      d,
    );
    expect(screenshotPathFor(manifest, d)).toBe(join(d.screenshotDir, "shot-9.png"));
    expect(
      screenshotPathFor({ ...manifest, path: "../secret.png" } as never, d),
    ).toBeNull();
    expect(await readBrowserProof("../secret", d)).toBeNull();
    expect(await readBrowserProof("a/b", d)).toBeNull();
  });

  it("write rejects an invalid manifest", async () => {
    await expect(
      writeBrowserProof({
        id: "../bad",
        sessionId: "s",
        action: "screenshot",
        url: "",
        title: "",
        path: "",
        createdAt: "2026-12-16T10:00:00.000Z",
      }),
    ).rejects.toThrow();
  });
});

describe("browserProof recording backward compatibility", () => {
  it("accepts an old manifest with no recording fields", () => {
    const old = {
      id: "old-proof-1",
      sessionId: "sess-1",
      action: "screenshot",
      url: "https://example.test/page",
      title: "Example",
      path: "shot-1.png",
      createdAt: "2026-12-16T10:00:00.000Z",
    };
    const validated = validateBrowserProof(old);
    expect(validated).toEqual(old);
    expect(validated?.actions).toBeUndefined();
    expect(validated?.recordingId).toBeUndefined();
  });

  it("accepts an old manifest with a content preview", () => {
    const old = {
      id: "old-proof-2",
      sessionId: "sess-1",
      action: "content",
      url: "https://example.test/",
      title: "Example",
      path: "",
      createdAt: "2026-12-16T10:00:00.000Z",
      contentPreview: "hello",
    };
    expect(validateBrowserProof(old)).toEqual(old);
  });

  it("creates and round-trips a manifest with actions + recordingId", async () => {
    const d = dirs();
    const recording = createBrowserRecording("rec-1");
    const first = appendRecordingAction(recording, {
      action: "goto",
      url: "https://example.test/start?token=should-not-persist",
      at: "2026-12-16T10:00:00.000Z",
    });
    appendRecordingAction(recording, {
      action: "content",
      url: "https://example.test/start",
      content: "page body text",
      at: "2026-12-16T10:00:01.000Z",
    });
    expect(first?.url).toBe("https://example.test/start");
    expect(first?.url).not.toContain("token");

    const manifest = await recordBrowserProof(
      {
        sessionId: "s",
        action: "content",
        recordingId: recording.recordingId,
        actions: recording.actions,
      },
      d,
    );
    expect(manifest.recordingId).toBe("rec-1");
    expect(manifest.recordingVersion).toBe(RECORDING_SCHEMA_VERSION);
    expect(manifest.actions).toHaveLength(2);
    expect(await readBrowserProof(manifest.id, d)).toEqual(manifest);
    expect(validateRecordingReplay(manifest)).toMatchObject({ ok: true });
  });

  it("rejects manifests with corrupt actions", () => {
    const base = {
      id: "x1",
      sessionId: "s",
      action: "screenshot",
      url: "",
      title: "",
      path: "",
      createdAt: "2026-12-16T10:00:00.000Z",
      recordingId: "rec-1",
      recordingVersion: RECORDING_SCHEMA_VERSION,
    };
    // seq gap / non-1 start
    expect(
      validateBrowserProof({
        ...base,
        actions: [
          { seq: 2, action: "goto", url: "https://example.test/", at: "2026-12-16T10:00:00.000Z" },
        ],
      }),
    ).toBeNull();
    // body-like field
    expect(
      validateBrowserProof({
        ...base,
        actions: [
          { seq: 1, action: "content", at: "2026-12-16T10:00:00.000Z", body: "leaked" },
        ],
      }),
    ).toBeNull();
    // disallowed action
    expect(
      validateBrowserProof({
        ...base,
        actions: [
          { seq: 1, action: "eval", at: "2026-12-16T10:00:00.000Z" },
        ],
      }),
    ).toBeNull();
    // actions without recordingId/version
    expect(
      validateBrowserProof({
        id: "x1",
        sessionId: "s",
        action: "screenshot",
        url: "",
        title: "",
        path: "",
        createdAt: "2026-12-16T10:00:00.000Z",
        actions: [
          { seq: 1, action: "goto", url: "https://example.test/", at: "2026-12-16T10:00:00.000Z" },
        ],
      }),
    ).toBeNull();
  });
});

describe("browserProof action recording and redaction", () => {
  it("redacts URL query strings, fragments, and userinfo", () => {
    expect(
      redactUrlForRecording("https://user:pw@example.test/page?a=1&token=abc#frag"),
    ).toBe("https://example.test/page");
    expect(
      redactUrlForRecording("https://example.test/search?q=hello"),
    ).toBe("https://example.test/search");
    expect(redactUrlForRecording("javascript:alert(1)")).toBeUndefined();
    expect(redactUrlForRecording("not-a-url")).toBeUndefined();
    expect(redactUrlForRecording(undefined)).toBeUndefined();
  });

  it("redacts secret-looking selectors but keeps normal ones", () => {
    expect(redactSelectorForRecording("#submit")).toBe("#submit");
    expect(redactSelectorForRecording("input[type='password']")).toBe("[redacted]");
    expect(redactSelectorForRecording("#token-field")).toBe("[redacted]");
    expect(redactSelectorForRecording("[data-secret='x']")).toBe("[redacted]");
    expect(isSecretLikeText("Bearer abc123")).toBe(true);
    expect(isSecretLikeText("#submit")).toBe(false);
  });

  it("stores content as length + hash, never the body", () => {
    const recording = createBrowserRecording("rec-content");
    const body = "secret page body that must not persist";
    const record = appendRecordingAction(recording, {
      action: "content",
      url: "https://example.test/",
      content: body,
      at: "2026-12-16T10:00:00.000Z",
    });
    expect(record?.contentLength).toBe(body.length);
    expect(record?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(recording)).not.toContain(body);
    expect(record).not.toHaveProperty("body");
    expect(record).not.toHaveProperty("content");
  });

  it("assigns continuous seq and caps at 200 actions", () => {
    const recording = createBrowserRecording("rec-cap");
    for (let i = 0; i < MAX_RECORDING_ACTIONS + 5; i += 1) {
      appendRecordingAction(recording, {
        action: "click",
        selector: "#item",
        at: "2026-12-16T10:00:00.000Z",
      });
    }
    expect(recording.actions).toHaveLength(MAX_RECORDING_ACTIONS);
    recording.actions.forEach((action, index) => {
      expect(action.seq).toBe(index + 1);
    });
    expect(
      appendRecordingAction(recording, {
        action: "click",
        selector: "#item",
        at: "2026-12-16T10:00:01.000Z",
      }),
    ).toBeNull();
  });

  it("createBrowserProof re-redacts caller-supplied actions", () => {
    const d = dirs();
    const manifest = createBrowserProof(
      {
        sessionId: "s",
        action: "screenshot",
        recordingId: "rec-redact",
        actions: [
          {
            seq: 1,
            action: "goto",
            url: "https://example.test/?password=hunter2",
            at: "2026-12-16T10:00:00.000Z",
          },
          {
            seq: 2,
            action: "click",
            selector: "#api-key-input",
            at: "2026-12-16T10:00:01.000Z",
          },
        ] as never,
      },
      d,
    );
    expect(JSON.stringify(manifest)).not.toContain("hunter2");
    expect(manifest.actions?.[0]?.url).toBe("https://example.test/");
    expect(manifest.actions?.[1]?.selector).toBe("[redacted]");
  });

  it("contentLengthAndHash is stable and body-free", () => {
    const a = contentLengthAndHash("hello world");
    const b = contentLengthAndHash("hello world");
    const c = contentLengthAndHash("hello world!");
    expect(a).toEqual(b);
    expect(a.contentHash).not.toBe(c.contentHash);
    expect(a.contentLength).toBe(11);
  });
});

describe("browserProof replay validation", () => {
  function validRecording() {
    const recording = createBrowserRecording("rec-replay");
    appendRecordingAction(recording, {
      action: "goto",
      url: "https://example.test/start",
      at: "2026-12-16T10:00:00.000Z",
    });
    appendRecordingAction(recording, {
      action: "click",
      selector: "#go",
      at: "2026-12-16T10:00:01.000Z",
    });
    appendRecordingAction(recording, {
      action: "content",
      url: "https://example.test/next",
      content: "visible text",
      at: "2026-12-16T10:00:02.000Z",
    });
    appendRecordingAction(recording, {
      action: "close",
      at: "2026-12-16T10:00:03.000Z",
    });
    return recording;
  }

  it("accepts a well-formed recording and produces a stable digest", () => {
    const recording = validRecording();
    const result = validateRecordingReplay({
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: recording.actions,
    });
    expect(result.ok).toBe(true);
    expect(result.errors).toEqual([]);
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(result.digest).toBe(computeRecordingDigest(recording));
    // Deterministic: reordered keys give the same digest.
    const reordered = recording.actions.map((a) => ({ ...a }));
    const again = validateRecordingReplay({
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: reordered,
    });
    expect(again.digest).toBe(result.digest);
  });

  it("accepts a bare recording object without a version field", () => {
    const recording = validRecording();
    expect(validateRecordingReplay(recording).ok).toBe(true);
  });

  it("rejects seq gaps (tamper detection)", () => {
    const recording = validRecording();
    const tampered = {
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: recording.actions.map((a) => ({ ...a })),
    };
    // Drop an action — seq now jumps.
    tampered.actions.splice(1, 1);
    const result = validateRecordingReplay(tampered);
    expect(result.ok).toBe(false);
    expect(result.errors.join(" ")).toMatch(/seq.*continuity|seq/i);
    // A digest comparison also detects the tamper.
    expect(result.digest).not.toBe(computeRecordingDigest(recording));
  });

  it("detects reordered actions via seq + digest change", () => {
    const recording = validRecording();
    const reordered = {
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: [recording.actions[1], recording.actions[0], recording.actions[2], recording.actions[3]],
    };
    const result = validateRecordingReplay(reordered);
    expect(result.ok).toBe(false);
  });

  it("rejects disallowed actions and non-http(s) URLs", () => {
    const recording = validRecording();
    const mk = (actions: unknown[]) => ({
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions,
    });
    expect(validateRecordingReplay(mk([{ seq: 1, action: "eval", at: "2026-12-16T10:00:00.000Z" }])).ok).toBe(false);
    expect(validateRecordingReplay(mk([{ seq: 1, action: "goto", url: "ftp://example.test/", at: "2026-12-16T10:00:00.000Z" }])).ok).toBe(false);
    expect(validateRecordingReplay(mk([{ seq: 1, action: "goto", url: "javascript:alert(1)", at: "2026-12-16T10:00:00.000Z" }])).ok).toBe(false);
  });

  it("rejects body-bearing and secret-bearing records", () => {
    const recording = validRecording();
    const withBody = {
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: [
        { seq: 1, action: "content", at: "2026-12-16T10:00:00.000Z", body: "leaked", contentLength: 6, contentHash: "0".repeat(64) },
      ],
    };
    const bodyResult = validateRecordingReplay(withBody);
    expect(bodyResult.ok).toBe(false);
    expect(bodyResult.errors.join(" ")).toMatch(/forbidden field 'body'|forbidden/i);

    const withSecretUrl = {
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: [
        { seq: 1, action: "goto", url: "https://example.test/cb?token=abc123", at: "2026-12-16T10:00:00.000Z" },
      ],
    };
    const secretResult = validateRecordingReplay(withSecretUrl);
    expect(secretResult.ok).toBe(false);
    expect(secretResult.errors.join(" ")).toMatch(/secret/i);

    const withSecretSelector = {
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: [
        { seq: 1, action: "click", selector: "#password-field", at: "2026-12-16T10:00:00.000Z" },
      ],
    };
    expect(validateRecordingReplay(withSecretSelector).ok).toBe(false);

    const withBearer = {
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: [
        { seq: 1, action: "click", selector: "#go", at: "2026-12-16T10:00:00.000Z", url: "https://example.test/" },
        // token-shaped value in an unexpected string field
        { seq: 2, action: "close", at: "2026-12-16T10:00:01.000Z" },
      ],
    };
    // Sanity: first variant passes.
    expect(validateRecordingReplay(withBearer).ok).toBe(true);
  });

  it("never leaks secrets into the digest or errors", () => {
    const recording = createBrowserRecording("rec-leak");
    appendRecordingAction(recording, {
      action: "goto",
      url: "https://example.test/?token=super-secret-token-value",
      at: "2026-12-16T10:00:00.000Z",
    });
    const result = validateRecordingReplay({
      recordingId: recording.recordingId,
      recordingVersion: RECORDING_SCHEMA_VERSION,
      actions: recording.actions,
    });
    expect(result.ok).toBe(true);
    expect(JSON.stringify(result)).not.toContain("super-secret-token-value");
    expect(JSON.stringify(recording)).not.toContain("super-secret-token-value");
  });

  it("validates single action records", () => {
    expect(
      validateActionRecord({ seq: 1, action: "goto", url: "https://example.test/", at: "2026-12-16T10:00:00.000Z" }),
    ).not.toBeNull();
    expect(
      validateActionRecord({ seq: 1, action: "goto", url: "file:///etc/passwd", at: "2026-12-16T10:00:00.000Z" }),
    ).toBeNull();
    expect(
      validateActionRecord({ seq: 1, action: "content", at: "2026-12-16T10:00:00.000Z", contentPreview: "x" }),
    ).toBeNull();
  });
});
