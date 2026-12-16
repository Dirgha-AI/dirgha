import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  createBrowserProof,
  listBrowserProofs,
  readBrowserProof,
  recordBrowserProof,
  screenshotPathFor,
  validateBrowserProof,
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
    const d = dirs();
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
