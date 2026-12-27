import { describe, expect, it } from "vitest";
import {
  isStandaloneExecutable,
  standaloneAssetName,
  standaloneReleaseUrl,
} from "../update.js";

describe("standalone executable update helpers", () => {
  it("names the release asset per platform", () => {
    expect(standaloneAssetName("2.2.8", "win32", "x64")).toBe("dirgha-2.2.8-win32-x64.exe");
    expect(standaloneAssetName("2.2.8", "darwin", "arm64")).toBe("dirgha-2.2.8-darwin-arm64");
    expect(standaloneAssetName("2.2.8", "linux", "x64")).toBe("dirgha-2.2.8-linux-x64");
  });

  it("points at the versioned GitHub release asset", () => {
    expect(standaloneReleaseUrl("2.2.8", "win32", "x64")).toBe(
      "https://github.com/Dirgha-AI/dirgha/releases/download/v2.2.8/dirgha-2.2.8-win32-x64.exe",
    );
  });

  it("is false under the test runner, which is not a single executable", () => {
    expect(isStandaloneExecutable()).toBe(false);
  });
});
