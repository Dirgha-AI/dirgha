/**
 * Handoff export destination: inside the desktop shell the native save dialog
 * owns the path (and returns it), outside it the browser download fallback
 * runs. Regression for the export that landed in the app install directory.
 */
import { describe, expect, it, vi } from "vitest";
import { saveHandoffFile } from "../handoffActions";

describe("saveHandoffFile", () => {
  it("uses the native export command and returns the dialog path", async () => {
    const invoke = vi.fn().mockResolvedValue("/home/u/Downloads/handoff.json");
    const fallback = vi.fn();
    const saved = await saveHandoffFile("{}", "handoff.json", { invoke, fallback });
    expect(invoke).toHaveBeenCalledWith("export_handoff", {
      text: "{}",
      filename: "handoff.json",
    });
    expect(saved).toBe("/home/u/Downloads/handoff.json");
    expect(fallback).not.toHaveBeenCalled();
  });

  it("returns null when the user cancels the dialog", async () => {
    const invoke = vi.fn().mockResolvedValue(null);
    expect(await saveHandoffFile("{}", "handoff.json", { invoke })).toBeNull();
  });

  it("falls back to a browser download outside the desktop shell", async () => {
    const fallback = vi.fn();
    const saved = await saveHandoffFile("{}", "handoff.json", { fallback });
    expect(fallback).toHaveBeenCalledWith("{}", "handoff.json");
    expect(saved).toBeNull();
  });
});
