import { beforeEach, describe, expect, it } from "vitest";

import {
  CONTROL_PLANE_DEFAULT_URL,
  EMPTY_CONNECTION,
  connectionUsable,
  loadConnection,
  maskToken,
  normalizeBaseUrl,
  saveConnection,
} from "./controlPlaneConnection";

describe("controlPlaneConnection", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("accepts an address with or without a scheme and strips trailing slashes", () => {
    expect(normalizeBaseUrl("127.0.0.1:4100")).toBe("http://127.0.0.1:4100");
    expect(normalizeBaseUrl("  http://localhost:4100///  ")).toBe("http://localhost:4100");
    expect(normalizeBaseUrl("https://console.example.com/")).toBe("https://console.example.com");
  });

  it("keeps an empty address empty, because that is the same-origin case", () => {
    expect(normalizeBaseUrl("   ")).toBe("");
  });

  it("masks a token down to a recognisable head and tail", () => {
    const masked = maskToken("drg_live_0123456789abcdef");
    expect(masked).toBe("drg_live_…cdef");
    expect(masked).not.toContain("0123456789ab");
  });

  it("round-trips a connection through local storage", () => {
    saveConnection({
      baseUrl: "http://127.0.0.1:4100/",
      authMode: "token",
      token: "  drg_live_abc  ",
      workspaceId: "wsp_1",
    });
    expect(loadConnection()).toEqual({
      baseUrl: "http://127.0.0.1:4100",
      authMode: "token",
      token: "drg_live_abc",
      workspaceId: "wsp_1",
    });
  });

  it("drops a token stored alongside session mode", () => {
    saveConnection({
      baseUrl: "",
      authMode: "session",
      token: "drg_live_should_not_persist",
      workspaceId: null,
    });
    expect(loadConnection().token).toBe("");
  });

  it("falls back to defaults when storage holds nonsense", () => {
    localStorage.setItem("dirgha.desktop.controlplane.v1", "{not json");
    expect(loadConnection()).toEqual(EMPTY_CONNECTION);
  });

  it("treats a token connection as unusable until it has an address and a token", () => {
    expect(connectionUsable({ ...EMPTY_CONNECTION, token: "" })).toBe(false);
    expect(
      connectionUsable({ baseUrl: CONTROL_PLANE_DEFAULT_URL, authMode: "token", token: "drg_live_x", workspaceId: null }),
    ).toBe(true);
    expect(
      connectionUsable({ baseUrl: "", authMode: "session", token: "", workspaceId: null }),
    ).toBe(true);
  });
});
