import { afterEach, describe, expect, it, vi } from "vitest";
import { currentLogLevel, logLine, parseLogLevel } from "../log-level.js";

describe("--log-level / --print-logs (X-15)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("parses a level case-insensitively and rejects anything else", () => {
    expect(parseLogLevel("debug")).toBe("DEBUG");
    expect(parseLogLevel(" WARN ")).toBe("WARN");
    expect(parseLogLevel("trace")).toBeNull();
    expect(parseLogLevel(true)).toBeNull();
  });

  it("defaults to INFO and honours DIRGHA_LOG_LEVEL", () => {
    expect(currentLogLevel({})).toBe("INFO");
    expect(currentLogLevel({ DIRGHA_LOG_LEVEL: "error" })).toBe("ERROR");
    expect(currentLogLevel({ DIRGHA_LOG_LEVEL: "bogus" })).toBe("INFO");
  });

  it("writes a [LEVEL] line to stderr only at or above the threshold", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    expect(logLine("DEBUG", "hidden", { DIRGHA_LOG_LEVEL: "INFO" })).toBe(false);
    expect(logLine("WARN", "shown", { DIRGHA_LOG_LEVEL: "INFO" })).toBe(true);
    expect(logLine("DEBUG", "on", { DIRGHA_LOG_LEVEL: "DEBUG" })).toBe(true);
    expect(write.mock.calls.map((call) => call[0])).toEqual(["[WARN] shown\n", "[DEBUG] on\n"]);
  });
});
