/**
 * APNs push adapter (M12), injectable.
 *
 * The adapter never talks to Apple directly. A bridge (the native shell or a
 * test double) owns permission prompts, registration and token callbacks; this
 * controller owns the state machine, expiry handling and the honest fallback
 * to the in-app inbox. Tokens are treated as secrets: they are never put in
 * events, logs or thrown messages.
 */

export type PushPermission = "granted" | "denied" | "prompt" | "unavailable";

export interface ApnsBridge {
  checkPermission(): Promise<PushPermission>;
  requestPermission(): Promise<PushPermission>;
  /** Ask the OS to register; the token arrives through the token listener. */
  register(): Promise<void>;
  unregister?(): Promise<void>;
}

export type ApnsEnvironment = "sandbox" | "production";

export interface ApnsToken {
  /** APNs device token, hex. Never log or render this value. */
  value: string;
  environment: ApnsEnvironment;
  obtainedAt: number;
}

export interface ApnsTokenEvent {
  onToken(token: ApnsToken): void;
  onRegistrationError?(error: { code: string; message: string }): void;
}

export type ApnsState =
  | "idle"
  | "requesting"
  | "denied"
  | "registering"
  | "registered"
  | "expired"
  | "unavailable";

export type ApnsExpiryReason = "410-unregistered" | "bad-device-token" | "ttl";

export interface ApnsResult {
  state: ApnsState;
  /** Set whenever the app must show the inbox instead of a push path. */
  fallback: "inbox" | null;
  /** Re-registration is worth attempting after an expiry. */
  shouldReRegister?: boolean;
  message?: string;
}

export interface ApnsControllerOptions {
  bridge: ApnsBridge;
  now?: () => number;
  /** Tokens older than this are treated as stale and re-registered. */
  tokenTtlMs?: number;
}

const DEFAULT_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const TOKEN_PATTERN = /^[0-9a-fA-F]{32,512}$/;

export class ApnsController {
  private readonly bridge: ApnsBridge;
  private readonly now: () => number;
  private readonly tokenTtlMs: number;

  private current: ApnsToken | null = null;
  private stateValue: ApnsState = "idle";
  private listeners: ApnsTokenEvent[] = [];

  constructor(options: ApnsControllerOptions) {
    this.bridge = options.bridge;
    this.now = options.now ?? Date.now;
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  }

  get state(): ApnsState {
    return this.stateValue;
  }

  /** Redacted view for UI and logs; the token itself never leaves. */
  describe(): {
    state: ApnsState;
    registered: boolean;
    environment: ApnsEnvironment | null;
    ageMs: number | null;
  } {
    return {
      state: this.stateValue,
      registered: this.current !== null,
      environment: this.current?.environment ?? null,
      ageMs: this.current === null ? null : this.now() - this.current.obtainedAt,
    };
  }

  onToken(listener: ApnsTokenEvent): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((entry) => entry !== listener);
    };
  }

  /**
   * Check/request permission, then register. A denied permission is a normal
   * outcome: the inbox takes over and no token is requested.
   */
  async register(): Promise<ApnsResult> {
    let permission: PushPermission;
    try {
      permission = await this.bridge.checkPermission();
    } catch {
      return this.fail("unavailable", "Push permission could not be checked.");
    }

    if (permission === "prompt") {
      this.stateValue = "requesting";
      try {
        permission = await this.bridge.requestPermission();
      } catch {
        return this.fail("unavailable", "Push permission could not be requested.");
      }
    }

    if (permission !== "granted") {
      this.stateValue = permission === "denied" ? "denied" : "unavailable";
      return {
        state: this.stateValue,
        fallback: "inbox",
        message:
          permission === "denied"
            ? "Notifications are off. Approvals arrive in your inbox."
            : "Push is unavailable on this device. Approvals arrive in your inbox.",
      };
    }

    this.stateValue = "registering";
    try {
      await this.bridge.register();
    } catch {
      return this.fail("unavailable", "Push registration failed. Approvals arrive in your inbox.");
    }
    // The token arrives asynchronously through acceptToken().
    return { state: this.stateValue, fallback: null };
  }

  /** Called by the native token callback. Returns false for a malformed token. */
  acceptToken(input: { value: string; environment?: ApnsEnvironment }): boolean {
    if (!TOKEN_PATTERN.test(input.value)) return false;
    const token: ApnsToken = {
      value: input.value,
      environment: input.environment ?? "production",
      obtainedAt: this.now(),
    };
    this.current = token;
    this.stateValue = "registered";
    for (const listener of this.listeners) listener.onToken(token);
    return true;
  }

  registrationFailed(error: { code: string; message: string }): ApnsResult {
    this.stateValue = "expired";
    for (const listener of this.listeners) listener.onRegistrationError?.(error);
    return {
      state: "expired",
      fallback: "inbox",
      shouldReRegister: true,
      message: "Push registration expired. Approvals arrive in your inbox until it renews.",
    };
  }

  /**
   * The provider said the token is no longer valid (410 Unregistered,
   * BadDeviceToken) or it aged past the TTL. Drop it, keep the inbox serving.
   */
  expire(reason: ApnsExpiryReason): ApnsResult {
    this.current = null;
    this.stateValue = "expired";
    return {
      state: "expired",
      fallback: "inbox",
      shouldReRegister: true,
      message:
        reason === "ttl"
          ? "Push registration is stale. Approvals arrive in your inbox until it renews."
          : "Push registration expired. Approvals arrive in your inbox until it renews.",
    };
  }

  /** Stale tokens are re-registered before they are trusted again. */
  tokenStatus(): "fresh" | "stale" | "none" {
    if (this.current === null) return "none";
    return this.now() - this.current.obtainedAt > this.tokenTtlMs ? "stale" : "fresh";
  }

  async unregister(): Promise<void> {
    this.current = null;
    this.stateValue = "idle";
    await this.bridge.unregister?.();
  }

  private fail(state: ApnsState, message: string): ApnsResult {
    this.stateValue = state;
    return { state, fallback: "inbox", message };
  }
}
