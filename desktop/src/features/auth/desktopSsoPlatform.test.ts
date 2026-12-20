/**
 * SSO platform adapter tests (DESK-28): the Tauri-backed `SsoPlatform` and its
 * fail-closed resolution. The `invoke` function is a recording fake, so the
 * exact command + payload are pinned and bridge errors map to the SSO codes.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import {
  createSsoPlatform,
  hasTauriHost,
  resolveSsoPlatform,
  toSsoError,
  type SsoInvoke,
} from "./desktopSsoPlatform";

afterEach(() => {
  mocks.invoke.mockReset();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

const URL = "https://idp.example/authorize?client_id=x";
const INFO = { handle: 7, redirectUri: "http://127.0.0.1:43210/callback" };

describe("createSsoPlatform", () => {
  it("opens the authorization URL through sso_open_external", async () => {
    mocks.invoke.mockResolvedValue(undefined);
    const platform = createSsoPlatform(mocks.invoke as SsoInvoke);

    await platform.openExternal(URL);
    expect(mocks.invoke).toHaveBeenCalledWith("sso_open_external", { url: URL });
  });

  it("maps an open failure to platform_unavailable", async () => {
    mocks.invoke.mockRejectedValue({ code: "SSO_OPEN_FAILED", message: "no browser" });
    const platform = createSsoPlatform(mocks.invoke as SsoInvoke);

    await expect(platform.openExternal(URL)).rejects.toMatchObject({
      code: "platform_unavailable",
    });
  });

  it("binds a listener and returns the callback URL once", async () => {
    mocks.invoke.mockResolvedValueOnce(INFO).mockResolvedValueOnce(
      "http://127.0.0.1:43210/callback?code=abc&state=def",
    );
    const platform = createSsoPlatform(mocks.invoke as SsoInvoke);

    const listener = await platform.listen();
    expect(listener.redirectUri).toBe(INFO.redirectUri);
    expect(mocks.invoke).toHaveBeenCalledWith("sso_listen", {
      timeoutMs: 180_000,
    });

    const request = await listener.next();
    expect(request.url).toContain("code=abc");
    expect(mocks.invoke).toHaveBeenCalledWith("sso_wait", {
      handle: 7,
      timeoutMs: 180_000,
    });
  });

  it("maps a loopback timeout to loopback_timeout", async () => {
    mocks.invoke
      .mockResolvedValueOnce(INFO)
      .mockRejectedValueOnce({ code: "SSO_LOOPBACK_TIMEOUT", message: "never called back" });
    const platform = createSsoPlatform(mocks.invoke as SsoInvoke);
    const listener = await platform.listen();

    await expect(listener.next()).rejects.toMatchObject({
      code: "loopback_timeout",
    });
  });

  it("cancels and closes through sso_cancel without throwing", async () => {
    mocks.invoke.mockResolvedValueOnce(INFO).mockRejectedValue(new Error("late"));
    const platform = createSsoPlatform(mocks.invoke as SsoInvoke);
    const listener = await platform.listen();

    listener.cancel();
    await listener.close();
    expect(mocks.invoke).toHaveBeenCalledWith("sso_cancel", { handle: 7 });
  });
});

describe("toSsoError", () => {
  it("maps native codes to the SSO vocabulary and passes SsoError through", () => {
    expect(toSsoError({ code: "SSO_CANCELLED" }, "loopback_unavailable").code).toBe(
      "cancelled",
    );
    expect(
      toSsoError({ code: "SSO_NO_LISTENER" }, "loopback_unavailable").code,
    ).toBe("loopback_unavailable");
    expect(
      toSsoError(new Error("boom"), "platform_unavailable").code,
    ).toBe("platform_unavailable");
  });
});

describe("resolveSsoPlatform", () => {
  it("fails closed when there is no Tauri host", async () => {
    expect(hasTauriHost()).toBe(false);
    const platform = resolveSsoPlatform();
    expect(platform.name).toBe("unconfigured");
    await expect(platform.listen()).rejects.toMatchObject({
      code: "loopback_unavailable",
    });
    await expect(platform.openExternal(URL)).rejects.toMatchObject({
      code: "platform_unavailable",
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("uses the native bridge on a desktop host", async () => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = {};
    mocks.invoke.mockResolvedValueOnce(INFO).mockResolvedValueOnce("http://c/");
    const platform = resolveSsoPlatform();

    expect(platform.name).toBe("desktop");
    const listener = await platform.listen();
    await listener.next();
    expect(mocks.invoke).toHaveBeenCalledWith("sso_listen", {
      timeoutMs: 180_000,
    });
  });
});