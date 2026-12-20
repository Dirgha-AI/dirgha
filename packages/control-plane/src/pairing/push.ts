/**
 * The push registration a revoked device must lose.
 *
 * Delivery is a separate slice; pairing only needs the unregister edge, so the
 * port stays injectable and the default is an honest no-op until a sender is
 * configured.
 */

export interface PushRegistrationPort {
  /** Drop every registration for a device. Must not decide whether revoke succeeds. */
  unregister(input: { deviceId: string; pushToken: string | null }): void | Promise<void>;
}

export class NoopPushRegistration implements PushRegistrationPort {
  unregister(): void {
    // No push sender in this deployment; nothing to unregister.
  }
}
