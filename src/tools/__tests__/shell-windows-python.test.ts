/**
 * Windows Store Python alias fallback: the shell tool detects the
 * WindowsApps `python`/`python3` alias (exit 9009) and rewrites the command
 * to the `py` launcher when it is available. The pure helpers are tested
 * here with injected probes; the Windows spawn path itself is exercised on
 * Windows CI.
 */

import { describe, expect, it } from "vitest";
import {
  commandInvokesWindowsPython,
  isWindowsPythonAliasStderr,
  isWindowsStorePythonAliasPath,
  resolveWindowsPythonCommand,
  rewriteWindowsPythonCommand,
  type WindowsPythonProbe,
} from "../shell.js";

function probe(needsPy: boolean, pyAvailable: boolean): WindowsPythonProbe & {
  calls: string[];
} {
  const calls: string[] = [];
  return {
    calls,
    async pythonNeedsPy(exe) {
      calls.push(`needsPy:${exe}`);
      return needsPy;
    },
    async pyAvailable() {
      calls.push("pyAvailable");
      return pyAvailable;
    },
  };
}

describe("Windows Store Python alias detection", () => {
  it.each([
    "C:\\Users\\salik\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe",
    "C:\\Users\\salik\\AppData\\Local\\Microsoft\\WindowsApps\\python3.exe",
    "c:/users/salik/appdata/local/microsoft/windowsapps/python.exe",
  ])("recognises the Store alias path %s", (path) => {
    expect(isWindowsStorePythonAliasPath(path)).toBe(true);
  });

  it.each([
    "C:\\Python312\\python.exe",
    "C:\\Users\\salik\\AppData\\Local\\Programs\\Python\\Python312\\python.exe",
    "/usr/bin/python3",
    "C:\\Windows\\System32\\py.exe",
  ])("does not treat %s as the Store alias", (path) => {
    expect(isWindowsStorePythonAliasPath(path)).toBe(false);
  });
});

describe("isWindowsPythonAliasStderr", () => {
  it.each([
    "Python was not found; run without arguments to install from the Microsoft Store, or disable this shortcut from Settings > Manage App Execution Aliases.",
    "'python' is not recognized as an internal or external command,\r\noperable program or batch file.",
    "python3: The term 'python3' is not recognized as the name of a cmdlet, function, script file, or operable program.",
  ])("recognises the alias/missing-interpreter message %j", (text) => {
    expect(isWindowsPythonAliasStderr(text)).toBe(true);
  });

  it.each([
    "AssertionError: expected 1 to equal 2",
    "Error: script failed with exit code 9009",
    "",
  ])("does not treat %j as an alias message", (text) => {
    expect(isWindowsPythonAliasStderr(text)).toBe(false);
  });
});

describe("rewriteWindowsPythonCommand", () => {
  it.each([
    ["python -m pytest", "py -m pytest"],
    ["python3 -m pytest -q", "py -m pytest -q"],
    ["python.exe script.py", "py script.py"],
    ["python3.exe script.py", "py script.py"],
    ["  python -m pytest", "  py -m pytest"],
    ["cd sub && python -m pytest", "cd sub && py -m pytest"],
    ["python -m pytest && python3 -V", "py -m pytest && py -V"],
    ["npm test; python check.py", "npm test; py check.py"],
  ])("rewrites %j to %j", (input, expected) => {
    const result = rewriteWindowsPythonCommand(input);
    expect(result.rewritten).toBe(true);
    expect(result.command).toBe(expected);
  });

  it.each([
    "node python.js",
    "echo python",
    "npm test",
    "pythonista --help",
    "C:\\Python312\\python.exe script.py",
  ])("leaves %j untouched", (input) => {
    const result = rewriteWindowsPythonCommand(input);
    expect(result.rewritten).toBe(false);
    expect(result.command).toBe(input);
  });

  it("detects whether a command invokes python/python3", () => {
    expect(commandInvokesWindowsPython("python -m pytest")).toBe(true);
    expect(commandInvokesWindowsPython("cd sub && python3 -V")).toBe(true);
    expect(commandInvokesWindowsPython("node python.js")).toBe(false);
    expect(commandInvokesWindowsPython("npm test")).toBe(false);
  });
});

describe("resolveWindowsPythonCommand", () => {
  it("falls back to py when python is the Store alias and py is available", async () => {
    const p = probe(true, true);
    const result = await resolveWindowsPythonCommand("python -m pytest", p);
    expect(result).toEqual({ command: "py -m pytest", fallback: true });
    expect(p.calls).toEqual(["needsPy:python", "pyAvailable"]);
  });

  it("checks python3 separately when the command uses python3", async () => {
    const p = probe(true, true);
    const result = await resolveWindowsPythonCommand("python3 script.py", p);
    expect(result).toEqual({ command: "py script.py", fallback: true });
    expect(p.calls).toEqual(["needsPy:python3", "pyAvailable"]);
  });

  it("does not rewrite when python is a real interpreter", async () => {
    const p = probe(false, true);
    const result = await resolveWindowsPythonCommand("python -m pytest", p);
    expect(result).toEqual({ command: "python -m pytest", fallback: false });
    expect(p.calls).toEqual(["needsPy:python"]);
  });

  it("does not rewrite when py is not installed", async () => {
    const p = probe(true, false);
    const result = await resolveWindowsPythonCommand("python -m pytest", p);
    expect(result).toEqual({ command: "python -m pytest", fallback: false });
    expect(p.calls).toEqual(["needsPy:python", "pyAvailable"]);
  });

  it("does not probe for commands that do not invoke python", async () => {
    const p = probe(true, true);
    const result = await resolveWindowsPythonCommand("npm test", p);
    expect(result).toEqual({ command: "npm test", fallback: false });
    expect(p.calls).toEqual([]);
  });
});
