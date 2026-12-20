/**
 * Privacy screen and screenshot-protection boundary.
 *
 * The controller owns the policy; native behaviour is injected. A shell that
 * has not installed a privacy plugin reports `unavailable` instead of claiming
 * the screen is blurred. The policy is deliberately simple: blur whenever the
 * app is not active (inactive covers the app switcher and permission sheets,
 * background covers a fully hidden app), and keep the screenshot block on only
 * while a sensitive screen is visible.
 */

export type LifecycleState = "active" | "inactive" | "background";

export interface PrivacyScreenAdapter {
  readonly kind: string;
  isSupported(): boolean;
  setPrivacyScreen(enabled: boolean): Promise<void>;
}

export interface ScreenshotProtectionAdapter {
  readonly kind: string;
  isSupported(): boolean;
  setScreenshotProtection(enabled: boolean): Promise<void>;
}

export const unavailablePrivacyScreenAdapter: PrivacyScreenAdapter =
  Object.freeze({
    kind: "unavailable",
    isSupported: () => false,
    setPrivacyScreen: async () => undefined,
  });

export const unavailableScreenshotProtectionAdapter: ScreenshotProtectionAdapter =
  Object.freeze({
    kind: "unavailable",
    isSupported: () => false,
    setScreenshotProtection: async () => undefined,
  });

export type ProtectionStatus = "enabled" | "disabled" | "unavailable";

export interface PrivacyScreenState {
  readonly lifecycle: LifecycleState;
  readonly sensitiveScreen: boolean;
  readonly privacyScreen: ProtectionStatus;
  readonly screenshotProtection: ProtectionStatus;
  /** Honest explanation when a protection is unavailable, otherwise null. */
  readonly reason: string | null;
}

export interface PrivacyScreenControllerOptions {
  readonly privacyScreen?: PrivacyScreenAdapter;
  readonly screenshotProtection?: ScreenshotProtectionAdapter;
  readonly onChange?: (state: PrivacyScreenState) => void;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "unknown adapter error";
}

export class PrivacyScreenController {
  private readonly privacyScreen: PrivacyScreenAdapter;
  private readonly screenshotProtection: ScreenshotProtectionAdapter;
  private readonly onChange:
    | ((state: PrivacyScreenState) => void)
    | undefined;
  private lifecycle: LifecycleState = "active";
  private sensitiveScreen = false;
  private privacyStatus: ProtectionStatus = "disabled";
  private screenshotStatus: ProtectionStatus = "disabled";
  private reason: string | null = null;

  constructor(options: PrivacyScreenControllerOptions = {}) {
    this.privacyScreen =
      options.privacyScreen ?? unavailablePrivacyScreenAdapter;
    this.screenshotProtection =
      options.screenshotProtection ?? unavailableScreenshotProtectionAdapter;
    this.onChange = options.onChange;
  }

  getState(): PrivacyScreenState {
    return {
      lifecycle: this.lifecycle,
      sensitiveScreen: this.sensitiveScreen,
      privacyScreen: this.privacyStatus,
      screenshotProtection: this.screenshotStatus,
      reason: this.reason,
    };
  }

  async handleLifecycle(next: LifecycleState): Promise<PrivacyScreenState> {
    this.lifecycle = next;
    await this.apply();
    return this.getState();
  }

  async setSensitiveScreen(sensitive: boolean): Promise<PrivacyScreenState> {
    this.sensitiveScreen = sensitive;
    await this.apply();
    return this.getState();
  }

  private async apply(): Promise<void> {
    let reason: string | null = null;
    const wantsBlur = this.lifecycle !== "active";

    if (!this.privacyScreen.isSupported()) {
      this.privacyStatus = "unavailable";
      reason = "No native privacy-screen adapter is installed";
    } else {
      try {
        await this.privacyScreen.setPrivacyScreen(wantsBlur);
        this.privacyStatus = wantsBlur ? "enabled" : "disabled";
      } catch (error) {
        this.privacyStatus = "unavailable";
        reason = `Privacy screen failed: ${errorMessage(error)}`;
      }
    }

    if (!this.screenshotProtection.isSupported()) {
      this.screenshotStatus = "unavailable";
      reason ??= "No native screenshot-protection adapter is installed";
    } else {
      const wantsScreenshotBlock = this.sensitiveScreen;
      try {
        await this.screenshotProtection.setScreenshotProtection(
          wantsScreenshotBlock,
        );
        this.screenshotStatus = wantsScreenshotBlock
          ? "enabled"
          : "disabled";
      } catch (error) {
        this.screenshotStatus = "unavailable";
        reason = `Screenshot protection failed: ${errorMessage(error)}`;
      }
    }

    this.reason = reason;
    this.onChange?.(this.getState());
  }
}
