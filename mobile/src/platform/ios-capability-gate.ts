/**
 * iOS PWA capability gate for Web Push, Declarative Web Push and passkeys.
 *
 * Detection is injected so the same logic runs in a browser, in a Capacitor
 * WebView and in tests. Every unavailable capability explains itself and the
 * product falls back to the in-app inbox; nothing promises a notification the
 * platform cannot deliver.
 *
 * Platform facts encoded here:
 * - Web Push on iOS requires iOS 16.4+ and an installed Home Screen web app.
 * - Declarative Web Push requires iOS 18.4+.
 * - Passkeys need WebAuthn plus a platform authenticator (Face ID/Touch ID).
 * - iOS has no `beforeinstallprompt`; installation is Share > Add to Home Screen.
 */

export type PlatformKind = "ios" | "android" | "web" | "other";

export type NotificationPermissionState =
  | "default"
  | "granted"
  | "denied"
  | "unsupported";

export interface PlatformEnvironment {
  readonly platform: PlatformKind;
  /** iOS version such as `16.4` or `18.4.1`; ignored on other platforms. */
  readonly iosVersion?: string;
  /** True when running from the Home Screen (iOS `navigator.standalone`). */
  readonly standalone: boolean;
  readonly notificationSupported: boolean;
  readonly pushManagerSupported: boolean;
  readonly serviceWorkerSupported: boolean;
  readonly permission: NotificationPermissionState;
  readonly webAuthnSupported: boolean;
  /** null means "not probed yet", which stays unknown rather than failing. */
  readonly platformAuthenticatorAvailable: boolean | null;
  readonly beforeInstallPromptAvailable?: boolean;
}

export type CapabilityStatus =
  | "available"
  | "unavailable"
  | "needs-install"
  | "needs-permission"
  | "unknown";

export interface Capability {
  readonly status: CapabilityStatus;
  readonly reason: string;
}

export interface InstallGuidance {
  readonly installed: boolean;
  /** True when a native/Android install prompt can be shown programmatically. */
  readonly canPrompt: boolean;
  readonly title: string;
  readonly steps: readonly string[];
}

export interface IosCapabilityGate {
  readonly platform: PlatformKind;
  readonly webPush: Capability;
  readonly declarativeWebPush: Capability;
  readonly passkeys: Capability;
  readonly install: InstallGuidance;
  readonly fallback: {
    readonly route: "inbox";
    readonly message: string;
  };
  readonly notificationsMessage: string;
}

export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const right = b.split(".").map((part) => Number.parseInt(part, 10) || 0);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const diff = (left[index] ?? 0) - (right[index] ?? 0);
    if (diff !== 0) {
      return diff < 0 ? -1 : 1;
    }
  }
  return 0;
}

export function isVersionAtLeast(
  version: string | undefined,
  minimum: string,
): boolean {
  if (version === undefined || version.length === 0) {
    return false;
  }
  return compareVersions(version, minimum) >= 0;
}

function webPushCapability(env: PlatformEnvironment): Capability {
  if (!env.notificationSupported || !env.pushManagerSupported) {
    return {
      status: "unavailable",
      reason: "This browser does not expose Web Push",
    };
  }
  if (!env.serviceWorkerSupported) {
    return {
      status: "unavailable",
      reason: "This browser does not support service workers",
    };
  }
  if (env.platform === "ios") {
    if (!isVersionAtLeast(env.iosVersion, "16.4")) {
      return {
        status: "unavailable",
        reason: "Web Push on iPhone needs iOS 16.4 or later",
      };
    }
    if (!env.standalone) {
      return {
        status: "needs-install",
        reason:
          "Add Dirgha to the Home Screen to receive notifications on iPhone",
      };
    }
  }
  if (env.permission === "denied") {
    return {
      status: "unavailable",
      reason:
        "Notifications are blocked; allow them in Settings or use the inbox",
    };
  }
  if (env.permission === "default") {
    return {
      status: "needs-permission",
      reason: "Notification permission has not been granted yet",
    };
  }
  return { status: "available", reason: "Web Push is available" };
}

function declarativeWebPushCapability(
  env: PlatformEnvironment,
  webPush: Capability,
): Capability {
  if (env.platform !== "ios") {
    // Declarative Web Push is a Safari feature (iOS 18.4+ Home Screen web
    // apps, macOS 18.5+). Android and other engines still need the service
    // worker path, so never promise it there.
    return {
      status: "unavailable",
      reason:
        "Declarative Web Push is not supported on this platform; use Web Push instead",
    };
  }
  if (!isVersionAtLeast(env.iosVersion, "18.4")) {
    return {
      status: "unavailable",
      reason: "Declarative Web Push needs iOS 18.4 or later",
    };
  }
  if (webPush.status !== "available") {
    return {
      status: webPush.status,
      reason: `Declarative Web Push needs Web Push first: ${webPush.reason}`,
    };
  }
  return {
    status: "available",
    reason: "Declarative Web Push is available",
  };
}

function passkeyCapability(env: PlatformEnvironment): Capability {
  if (!env.webAuthnSupported) {
    return {
      status: "unavailable",
      reason: "This browser does not support passkeys",
    };
  }
  if (env.platformAuthenticatorAvailable === null) {
    return {
      status: "unknown",
      reason: "Platform authenticator has not been probed",
    };
  }
  if (!env.platformAuthenticatorAvailable) {
    return {
      status: "unavailable",
      reason: "No Face ID, Touch ID or device passcode authenticator",
    };
  }
  return { status: "available", reason: "Passkeys are available" };
}

export function getInstallGuidance(env: PlatformEnvironment): InstallGuidance {
  if (env.standalone) {
    return {
      installed: true,
      canPrompt: false,
      title: "Dirgha is installed",
      steps: [],
    };
  }
  if (env.platform === "ios") {
    return {
      installed: false,
      canPrompt: false,
      title: "Install Dirgha for notifications",
      steps: [
        "Open this page in Safari",
        "Tap the Share button",
        "Choose Add to Home Screen",
        "Open Dirgha from the Home Screen",
      ],
    };
  }
  if (env.platform === "android") {
    if (env.beforeInstallPromptAvailable === true) {
      return {
        installed: false,
        canPrompt: true,
        title: "Install Dirgha",
        steps: ["Tap Install"],
      };
    }
    return {
      installed: false,
      canPrompt: false,
      title: "Install Dirgha for notifications",
      steps: [
        "Open the browser menu",
        "Choose Install app (or Add to Home screen)",
        "Open Dirgha from the Home Screen",
      ],
    };
  }
  return {
    installed: false,
    canPrompt: env.beforeInstallPromptAvailable === true,
    title: "Install Dirgha",
    steps: [
      "Use your browser's install action",
      "Open Dirgha from the installed window",
    ],
  };
}

export function evaluateIosCapabilityGate(
  env: PlatformEnvironment,
): IosCapabilityGate {
  const webPush = webPushCapability(env);
  const declarativeWebPush = declarativeWebPushCapability(env, webPush);
  const passkeys = passkeyCapability(env);

  const notificationsMessage =
    webPush.status === "available"
      ? "Notifications are on"
      : `${webPush.reason}. Approvals and messages still arrive in your inbox.`;

  return {
    platform: env.platform,
    webPush,
    declarativeWebPush,
    passkeys,
    install: getInstallGuidance(env),
    fallback: {
      route: "inbox",
      message:
        "If notifications are unavailable, approvals and messages appear in the in-app inbox.",
    },
    notificationsMessage,
  };
}
