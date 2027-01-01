import { describe, expect, it } from "vitest";
import { formatTerminalEntry } from "../TerminalPane.js";

describe("formatTerminalEntry", () => {
  it("renders the prompt line and the trimmed output", () => {
    const text = formatTerminalEntry({ command: "echo hi", output: "hi\r\n", exitCode: 0 });
    expect(text).toBe("$ echo hi\nhi");
  });

  it("notes when the command printed nothing", () => {
    const text = formatTerminalEntry({ command: "true", output: "", exitCode: 0 });
    expect(text).toBe("$ true\n(no output)");
  });

  it("adds the exit code only when it is non-zero", () => {
    const text = formatTerminalEntry({ command: "exit 3", output: "", exitCode: 3 });
    expect(text).toBe("$ exit 3\n(no output)\n(exit 3)");
  });
});
