/**
 * Mail clients — the injectable external boundary.
 *
 * Nothing here talks to a network, holds a credential or delivers real mail.
 * The fake records calls so tests can prove the boundary was (or was not)
 * crossed; the unavailable client exists so a misconfigured deployment fails
 * closed instead of silently "succeeding".
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { MailClient, MailResult, MailSendRequest } from "./types.js";

export interface FakeMailClientOptions {
  /** Deterministic message reference for successful sends. */
  messageId?: string;
  /** Refuse instead of sending (drives the refusal path). */
  refuse?: { code?: string; message?: string };
  /** Throw instead of answering (drives the transport-failure path). */
  throwOnSend?: Error | string;
}

export interface FakeMailClient extends MailClient {
  readonly calls: readonly MailSendRequest[];
}

/**
 * In-memory mail client for tests. Reports `live: false` and never leaves the
 * process: no credential, no SMTP, no HTTP, no delivery.
 */
export function createFakeMailClient(options: FakeMailClientOptions = {}): FakeMailClient {
  const calls: MailSendRequest[] = [];
  return {
    id: "fake-mail-client",
    live: false,
    calls,
    async send(request) {
      calls.push({ ...request, attachments: [...request.attachments] });
      if (options.throwOnSend !== undefined) {
        throw typeof options.throwOnSend === "string"
          ? new Error(options.throwOnSend)
          : options.throwOnSend;
      }
      if (options.refuse !== undefined) {
        return {
          ok: false,
          messageId: null,
          code: options.refuse.code ?? "mail_declined",
          message: options.refuse.message ?? "The mail client declined the send",
          simulated: true,
        };
      }
      return {
        ok: true,
        messageId: options.messageId ?? `fake:${request.intentDigest.slice(7, 23)}`,
        code: "sent",
        message: "Simulated send (no mail delivered)",
        simulated: true,
      };
    },
  };
}

/**
 * A mail client that is never reachable. Any send through it fails closed with
 * `mail_unavailable`; used when the external module is not configured.
 */
export function createUnavailableMailClient(
  reason = "no mail client configured",
): MailClient {
  return {
    id: "unavailable-mail-client",
    live: false,
    async send(): Promise<MailResult> {
      throw new Error(reason);
    },
  };
}
