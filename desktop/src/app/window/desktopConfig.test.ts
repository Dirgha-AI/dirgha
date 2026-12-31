import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import {
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  MIN_WINDOW_WIDTH,
} from "./types";

interface TauriConfig {
  app: {
    windows: Array<{
      label: string;
      title: string;
      width: number;
      height: number;
      minWidth: number;
      minHeight: number;
    }>;
  };
}

const configPath = [
  resolve(process.cwd(), "src-tauri/tauri.conf.json"),
  resolve(process.cwd(), "desktop/src-tauri/tauri.conf.json"),
].find(existsSync);
if (!configPath) {
  throw new Error("tauri.conf.json not found from the test working directory");
}

const config = JSON.parse(readFileSync(configPath, "utf8")) as TauriConfig;

describe("the native window configuration", () => {
  const main = config.app.windows.find((window) => window.label === "main");

  it("enforces the minimum width the window-state logic clamps to", () => {
    expect(main?.minWidth).toBe(MIN_WINDOW_WIDTH);
  });

  it("uses the plain Dirgha window title", () => {
    expect(main?.title).toBe("Dirgha");
  });

  it("opens at the size the state defaults use", () => {
    expect(main?.width).toBe(DEFAULT_WINDOW_WIDTH);
    expect(main?.height).toBe(DEFAULT_WINDOW_HEIGHT);
  });
});
