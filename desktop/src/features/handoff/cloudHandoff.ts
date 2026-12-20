/**
 * Cloud handoff — send this Session to a cloud background agent.
 *
 * The local handoff ships today: a bundle is copied or saved and nothing is
 * uploaded. This module adds the optional cloud leg behind an injected
 * transport, so the same bundle can be posted to a cloud worker when — and only
 * when — this build actually has a cloud target and a transport.
 *
 * Two rules decide the shape of everything here:
 *
 * 1. **Never fabricate success.** `handed_off` is entered only from a receipt
 *    that carries a real non-empty `handoffId`; a transport that resolves with
 *    nothing useful is an `invalid_response` error, not a success.
 * 2. **Never invent a target.** With no cloud endpoint configured the state is
 *    `unavailable` and names what is missing, so the user can continue locally
 *    instead of waiting for an upload that will never happen.
 *
 * The endpoint is validated before any request: https only, an absolute URL
 * with a host, no embedded credentials, no query or fragment.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import {
  serializeSessionHandoff,
  type SessionHandoffBundle,
} from "./handoffBundle";
import { messageOf } from "./handoffActions";

/** Path appended to a cloud target's base URL for a handoff request. */
export const CLOUD_HANDOFF_PATH = "/v1/session-handoffs";

export interface CloudHandoffTarget {
  /** Base URL of the cloud surface. Must be absolute https. */
  endpoint: string;
  /** Shown in the UI; never used to route. */
  label?: string | null;
}

export type CloudEndpointCode = "missing" | "insecure" | "invalid";

export type CloudEndpointCheck =
  | { ok: true; base: string; url: string }
  | { ok: false; code: CloudEndpointCode; message: string };

/**
 * Validate a cloud endpoint before anything is sent. https only: an http
 * handoff would put the whole conversation on the wire in the clear.
 */
export function validateCloudEndpoint(
  value: string | null | undefined,
): CloudEndpointCheck {
  const raw = typeof value === "string" ? value.trim() : "";
  if (!raw) {
    return {
      ok: false,
      code: "missing",
      message:
        "No cloud target is configured, so this Session cannot be handed to a cloud background agent.",
    };
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      ok: false,
      code: "invalid",
      message: `The cloud endpoint "${raw}" is not an absolute URL.`,
    };
  }
  if (parsed.protocol !== "https:") {
    const scheme = parsed.protocol.replace(/:$/, "") || "that";
    return {
      ok: false,
      code: "insecure",
      message: `Cloud handoff requires an https endpoint; "${scheme}:" would send the Session in the clear.`,
    };
  }
  if (!parsed.host) {
    return {
      ok: false,
      code: "invalid",
      message: `The cloud endpoint "${raw}" has no host.`,
    };
  }
  if (parsed.username || parsed.password) {
    return {
      ok: false,
      code: "invalid",
      message:
        "The cloud endpoint carries credentials in its URL; use a plain endpoint and send the token separately.",
    };
  }
  if (parsed.search || parsed.hash) {
    return {
      ok: false,
      code: "invalid",
      message:
        "The cloud endpoint must be a base URL without a query or fragment.",
    };
  }
  const base = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  return { ok: true, base, url: `${base}${CLOUD_HANDOFF_PATH}` };
}

export type CloudHandoffUnavailableReason =
  | "no_target"
  | "insecure_endpoint"
  | "invalid_endpoint"
  | "no_transport";

export type CloudHandoffErrorCode =
  | "invalid_bundle"
  | "transport_failed"
  | "invalid_response";

export type CloudHandoffState =
  | { status: "idle" }
  | { status: "requesting"; target: CloudHandoffTarget }
  | {
      status: "handed_off";
      target: CloudHandoffTarget;
      handoffId: string;
      /** Present only when the cloud reported a watch URL. */
      watchUrl: string | null;
      handedOffAt: string;
    }
  | {
      status: "unavailable";
      reason: CloudHandoffUnavailableReason;
      message: string;
    }
  | { status: "error"; code: CloudHandoffErrorCode; message: string };

export type CloudHandoffStatus = CloudHandoffState["status"];

/**
 * The transitions this client may take. `handed_off` is only reachable from
 * `requesting`, and `requesting` is only reachable from a resting state, so no
 * call can jump straight to success. `idle -> error` exists for the pre-flight
 * refusals (a bundle that still carries a secret, or one over the size cap):
 * those fail before any request is made, so they cannot be reached through
 * `requesting` the way a transport failure is.
 */
export const CLOUD_HANDOFF_TRANSITIONS: Readonly<
  Record<CloudHandoffStatus, readonly CloudHandoffStatus[]>
> = {
  idle: ["requesting", "unavailable", "error"],
  requesting: ["handed_off", "error"],
  handed_off: ["idle", "requesting"],
  unavailable: ["idle", "requesting"],
  error: ["idle", "requesting"],
};

export function canTransition(
  from: CloudHandoffStatus,
  to: CloudHandoffStatus,
): boolean {
  return CLOUD_HANDOFF_TRANSITIONS[from].includes(to);
}

export interface CloudHandoffTransportRequest {
  /** Validated absolute https URL: base + `CLOUD_HANDOFF_PATH`. */
  url: string;
  /** Serialised, secret-checked `dirgha.session-handoff/1` document. */
  body: string;
}

export interface CloudHandoffReceipt {
  /** Assigned by the cloud. Required; there is no local substitute. */
  handoffId: string;
  /** Optional https link to watch the background agent. */
  watchUrl?: string | null;
}

/** The seam: the only way this module reaches the network. */
export type CloudHandoffTransport = (
  request: CloudHandoffTransportRequest,
) => Promise<CloudHandoffReceipt>;

export interface CloudHandoffClientOptions {
  /** Null or absent means "no cloud target configured". */
  target?: CloudHandoffTarget | null;
  /** Null or absent means this build has no cloud transport. */
  transport?: CloudHandoffTransport | null;
  /** Injected in tests so `handedOffAt` is deterministic. */
  now?: () => Date;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function httpsOrNull(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" && parsed.host
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Accept a receipt only when it carries a real handoff id. A missing id, a
 * blank id or a non-object means the cloud did not confirm anything.
 */
function receiptFrom(value: unknown): CloudHandoffReceipt | null {
  if (!isRecord(value)) return null;
  const handoffId = value.handoffId;
  if (typeof handoffId !== "string") return null;
  const id = handoffId.trim();
  if (!id || id.length > 200) return null;
  const watchUrl = httpsOrNull(value.watchUrl);
  if (watchUrl === undefined) return null;
  return { handoffId: id, watchUrl };
}

export class CloudHandoffClient {
  private current: CloudHandoffState = { status: "idle" };
  private readonly listeners = new Set<(state: CloudHandoffState) => void>();
  private readonly target: CloudHandoffTarget | null;
  private readonly transport: CloudHandoffTransport | null;
  private readonly now: () => Date;

  constructor(options: CloudHandoffClientOptions = {}) {
    this.target = options.target ?? null;
    this.transport = options.transport ?? null;
    this.now = options.now ?? (() => new Date());
    // Start honest: a build without a target or transport is unavailable
    // before the user presses anything, not only after a failed attempt.
    this.probe();
  }

  get state(): CloudHandoffState {
    return this.current;
  }

  /** Subscribe to state changes; returns the unsubscribe function. */
  subscribe(listener: (state: CloudHandoffState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Move the machine. An illegal transition is refused rather than applied, so
   * the state can never reach a status the flow does not allow.
   */
  private enter(next: CloudHandoffState): CloudHandoffState {
    if (!canTransition(this.current.status, next.status)) return this.current;
    this.current = next;
    for (const listener of this.listeners) listener(next);
    return next;
  }

  /** Return to `idle`; used by the UI after a terminal state is read. */
  reset(): CloudHandoffState {
    return this.enter({ status: "idle" });
  }

  /**
   * Report whether a cloud handoff could be attempted at all, without sending
   * anything. Unavailable always names the missing part; a configured target
   * and transport leave the state `idle`.
   */
  probe(): CloudHandoffState {
    const endpoint = validateCloudEndpoint(this.target?.endpoint);
    if (!endpoint.ok) {
      const reason: CloudHandoffUnavailableReason =
        endpoint.code === "missing"
          ? "no_target"
          : endpoint.code === "insecure"
            ? "insecure_endpoint"
            : "invalid_endpoint";
      return this.enter({
        status: "unavailable",
        reason,
        message: endpoint.message,
      });
    }
    if (!this.transport) {
      return this.enter({
        status: "unavailable",
        reason: "no_transport",
        message:
          "This build has no cloud transport, so a cloud handoff cannot be sent. Continue locally with Copy bundle or Save .json.",
      });
    }
    return this.current;
  }

  /**
   * Offer this Session to the configured cloud target.
   *
   * Order matters: the target and transport are checked before the bundle is
   * serialised, and the bundle is serialised (secret scan + size cap) before
   * any request is made. Nothing is sent that `serializeSessionHandoff` would
   * refuse to write to a file.
   */
  async handoff(bundle: SessionHandoffBundle): Promise<CloudHandoffState> {
    // One request at a time: a double click must not upload twice.
    if (this.current.status === "requesting") return this.current;

    const checked = this.probe();
    if (checked.status === "unavailable") return checked;
    const endpoint = validateCloudEndpoint(this.target?.endpoint);
    if (!endpoint.ok || !this.transport) {
      // `probe` has already reported this; read it again rather than assume.
      return this.current;
    }

    let body: string;
    try {
      body = serializeSessionHandoff(bundle);
    } catch (cause) {
      return this.enter({
        status: "error",
        code: "invalid_bundle",
        message: messageOf(cause),
      });
    }

    const target: CloudHandoffTarget = {
      endpoint: endpoint.base,
      label: this.target?.label ?? null,
    };
    this.enter({ status: "requesting", target });

    let receipt: unknown;
    try {
      receipt = await this.transport({ url: endpoint.url, body });
    } catch (cause) {
      return this.enter({
        status: "error",
        code: "transport_failed",
        message: messageOf(cause),
      });
    }

    const accepted = receiptFrom(receipt);
    if (!accepted) {
      return this.enter({
        status: "error",
        code: "invalid_response",
        message:
          "The cloud endpoint answered without a handoff id, so nothing was recorded as handed off.",
      });
    }
    return this.enter({
      status: "handed_off",
      target,
      handoffId: accepted.handoffId,
      watchUrl: accepted.watchUrl ?? null,
      handedOffAt: this.now().toISOString(),
    });
  }
}
