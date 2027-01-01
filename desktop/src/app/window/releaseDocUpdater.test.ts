import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

function projectFile(relative: string): string {
  let dir = process.cwd();
  for (;;) {
    for (const prefix of ["", "desktop/"]) {
      const candidate = resolve(dir, prefix + relative);
      if (existsSync(candidate)) return candidate;
    }
    const parent = resolve(dir, "..");
    if (parent === dir) throw new Error(`${relative} not found`);
    dir = parent;
  }
}

const doc = readFileSync(projectFile("docs/desktop/RELEASE.md"), "utf8");
const config = JSON.parse(
  readFileSync(projectFile("desktop/src-tauri/tauri.conf.json"), "utf8"),
) as {
  plugins?: { updater?: { pubkey?: string; endpoints?: string[] } };
};

describe("the release doc's updater description", () => {
  it("matches the checked-in updater block in tauri.conf.json", () => {
    const updater = config.plugins?.updater ?? {};
    const configured =
      typeof updater.pubkey === "string" &&
      updater.pubkey.length > 0 &&
      Array.isArray(updater.endpoints) &&
      updater.endpoints.length > 0;
    // "it is not an empty placeholder" is the opposite claim, so strip the
    // negated phrase before looking for a doc that says the block is a stub.
    const claims = doc.replace(/not\s+an?\s+empty\s+placeholder/gi, "");
    const claimsEmpty = /empty\s+placeholder|intentionally unset/i.test(claims);
    expect(claimsEmpty && configured).toBe(false);
  });
});
