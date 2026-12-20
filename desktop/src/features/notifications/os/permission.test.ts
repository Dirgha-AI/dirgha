import { describe, expect, it } from "vitest";

import {
  describeAvailability,
  normalizePermission,
  permissionView,
} from "./permission";

describe("normalizing permissions", () => {
  it("keeps the three known states and maps everything else to unsupported", () => {
    expect(normalizePermission("granted")).toBe("granted");
    expect(normalizePermission("denied")).toBe("denied");
    expect(normalizePermission("default")).toBe("default");
    expect(normalizePermission("unsupported")).toBe("unsupported");
    expect(normalizePermission("prompt")).toBe("unsupported");
    expect(normalizePermission(undefined)).toBe("unsupported");
    expect(normalizePermission(null)).toBe("unsupported");
  });
});

describe("permission views", () => {
  it("only granted allows desktop alerts", () => {
    expect(permissionView("granted")).toEqual({
      permission: "granted",
      desktopAlerts: true,
      tone: "ready",
      messageKey: null,
      defaultMessage: null,
      canRequest: false,
      fallback: "none",
    });
  });

  it("states blocked, prompt and unavailable honestly with in-app fallback", () => {
    expect(permissionView("denied")).toMatchObject({
      desktopAlerts: false,
      tone: "blocked",
      messageKey: "notifications.permission.denied",
      canRequest: false,
      fallback: "in-app",
    });
    expect(permissionView("default")).toMatchObject({
      desktopAlerts: false,
      tone: "prompt",
      messageKey: "notifications.permission.default",
      canRequest: true,
      fallback: "in-app",
    });
    expect(permissionView("unsupported")).toMatchObject({
      desktopAlerts: false,
      tone: "unavailable",
      messageKey: "notifications.permission.unsupported",
      canRequest: false,
      fallback: "in-app",
    });
    for (const state of ["denied", "default", "unsupported"] as const) {
      expect(permissionView(state).defaultMessage).toBeTruthy();
    }
  });
});

describe("availability", () => {
  it("is always unavailable when no host exists, even if granted is claimed", () => {
    for (const claimed of ["granted", "denied", "default", "unsupported"] as const) {
      expect(describeAvailability(claimed, false)).toEqual({
        hostPresent: false,
        permission: "unsupported",
        canDeliver: false,
        status: "unavailable",
        messageKey: "notifications.permission.unsupported",
        canRequest: false,
        fallback: "in-app",
      });
    }
  });

  it("maps host-present states to deliverable or honest refusal", () => {
    expect(describeAvailability("granted", true)).toEqual({
      hostPresent: true,
      permission: "granted",
      canDeliver: true,
      status: "available",
      messageKey: null,
      canRequest: false,
      fallback: "none",
    });
    expect(describeAvailability("denied", true)).toMatchObject({
      canDeliver: false,
      status: "denied",
      messageKey: "notifications.permission.denied",
      canRequest: false,
      fallback: "in-app",
    });
    expect(describeAvailability("default", true)).toMatchObject({
      canDeliver: false,
      status: "needs-permission",
      messageKey: "notifications.permission.default",
      canRequest: true,
      fallback: "in-app",
    });
    expect(describeAvailability("unsupported", true)).toMatchObject({
      canDeliver: false,
      status: "unavailable",
      messageKey: "notifications.permission.unsupported",
      canRequest: false,
      fallback: "in-app",
    });
  });

  it("does not claim it can prompt when the host cannot ask", () => {
    expect(
      describeAvailability("default", true, { canRequest: false }).canRequest,
    ).toBe(false);
  });
});
