/**
 * QR display boundary. The native shell owns the actual bitmap (a Capacitor
 * barcode/QR plugin later); this module owns the payload and expiry state, so
 * it stays testable without a screen.
 */

import { buildPairingDeepLink } from "./protocol.ts";

export interface QrRenderer {
  render(payload: string): void | Promise<void>;
  clear?(): void | Promise<void>;
}

export interface PairingQr {
  payload: string;
  expiresAt: string | null;
}

export class PairingQrView {
  private readonly renderer: QrRenderer;
  private current: PairingQr | null = null;

  constructor(renderer: QrRenderer) {
    this.renderer = renderer;
  }

  get displayed(): PairingQr | null {
    return this.current;
  }

  /** Build the deep link for a freshly created code and hand it to the renderer. */
  async show(input: { code: string; server?: string; expiresAt?: string }): Promise<PairingQr> {
    const payload = buildPairingDeepLink({ code: input.code, server: input.server });
    await this.renderer.render(payload);
    this.current = { payload, expiresAt: input.expiresAt ?? null };
    return this.current;
  }

  /** Wipe the code from the screen as soon as it is redeemed or expires. */
  async clear(): Promise<void> {
    await this.renderer.clear?.();
    this.current = null;
  }
}
