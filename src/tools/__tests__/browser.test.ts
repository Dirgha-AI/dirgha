import { describe, expect, it } from "vitest";
import { captureScreenshot } from "../browser.js";

// Fake page: the screenshot seam needs only url() + screenshot(), so no
// Chromium is launched. screenshot() records its opts and writes nothing.
function fakePage(url: string) {
  const shots: Array<{ path: string; fullPage?: boolean }> = [];
  return {
    shots,
    page: {
      url: () => url,
      screenshot: async (opts: { path: string; fullPage?: boolean }) => {
        shots.push(opts);
        return Buffer.from("png");
      },
    },
  };
}

describe("browser screenshot provenance (T-367)", () => {
  it("screenshot result carries the page url at capture time", async () => {
    const fake = fakePage("https://example.com/some/path?q=1");
    const result = await captureScreenshot(fake.page, {
      action: "screenshot",
      path: "shot.png",
    });

    expect(result.isError).toBe(false);
    expect(fake.shots).toEqual([{ path: "shot.png", fullPage: false }]);
    if (result.isError) throw new Error("expected success result");
    expect(result.data).toEqual({
      action: "screenshot",
      path: "shot.png",
      url: "https://example.com/some/path?q=1",
    });
  });

  it("returns a non-http(s) page url verbatim for ingestion to omit", async () => {
    const fake = fakePage("about:blank");
    const result = await captureScreenshot(fake.page, {
      action: "screenshot",
      path: "shot.png",
      fullPage: true,
    });

    expect(result.isError).toBe(false);
    expect(fake.shots).toEqual([{ path: "shot.png", fullPage: true }]);
    if (result.isError) throw new Error("expected success result");
    expect(result.data?.url).toBe("about:blank");
  });
});
