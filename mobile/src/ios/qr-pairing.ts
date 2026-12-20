/**
 * QR pairing boundary (M12), injectable.
 *
 * The native shell owns the camera and the QR bitmap; this module owns the
 * payload contract, the scan state machine and the instrumentation. Camera
 * access is a port, so the flow is testable without a device and degrades to
 * manual code entry when permission is denied. Instrumentation never carries
 * the pairing code.
 */

export interface CameraPort {
  requestPermission(): Promise<"granted" | "denied" | "unavailable">;
  start(handlers: {
    onCode(text: string): void;
    onError(error: { code: string; message: string }): void;
  }): Promise<void>;
  stop(): Promise<void>;
}

export interface QrDisplayPort {
  show(payload: string): Promise<void> | void;
  clear(): Promise<void> | void;
}

export interface PairingPayload {
  code: string;
  server?: string;
}

export type PairingParseResult =
  | { ok: true; payload: PairingPayload }
  | { ok: false; reason: "empty" | "not-pairing-link" | "missing-code" | "bad-code" | "bad-server" };

const CODE_PATTERN = /^[A-Za-z0-9._-]{16,256}$/;

export function buildPairingPayload(input: PairingPayload): string {
  const params = new URLSearchParams({ code: input.code });
  if (input.server) params.set("server", input.server);
  return `dirgha://pair?${params.toString()}`;
}

export function parsePairingPayload(raw: string): PairingParseResult {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty" };

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "not-pairing-link" };
  }

  let params: URLSearchParams;
  if (url.protocol === "dirgha:" && url.hostname === "pair") {
    params = url.searchParams;
  } else if (
    url.protocol === "https:" &&
    url.hostname === "dirgha.ai" &&
    url.pathname.replace(/\/+$/, "") === "/pair"
  ) {
    params = new URLSearchParams([...url.searchParams, ...new URLSearchParams(url.hash.replace(/^#/, ""))]);
  } else {
    return { ok: false, reason: "not-pairing-link" };
  }

  const code = params.get("code");
  if (!code) return { ok: false, reason: "missing-code" };
  if (!CODE_PATTERN.test(code)) return { ok: false, reason: "bad-code" };

  const server = params.get("server");
  if (server) {
    let parsed: URL;
    try {
      parsed = new URL(server);
    } catch {
      return { ok: false, reason: "bad-server" };
    }
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
      return { ok: false, reason: "bad-server" };
    }
    return {
      ok: true,
      payload: { code, server: `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}` },
    };
  }

  return { ok: true, payload: { code } };
}

export type ScanEventName =
  | "scan:started"
  | "scan:permission-denied"
  | "scan:camera-unavailable"
  | "scan:code-accepted"
  | "scan:code-rejected"
  | "scan:error"
  | "scan:cancelled"
  | "scan:stopped";

export type ScanResult =
  | { status: "scanned"; payload: PairingPayload }
  | { status: "invalid"; reason: "empty" | "not-pairing-link" | "missing-code" | "bad-code" | "bad-server" }
  | { status: "denied"; fallback: "manual-entry"; message: string }
  | { status: "unavailable"; fallback: "manual-entry"; message: string }
  | { status: "busy" }
  | { status: "cancelled" };

export class PairingScanner {
  private readonly camera: CameraPort;
  private readonly log: ScanEventName[] = [];
  private settle: ((result: ScanResult) => void) | null = null;
  private stopping: Promise<void> | null = null;

  constructor(camera: CameraPort) {
    this.camera = camera;
  }

  /** Event names only; never the code or the payload. */
  get events(): readonly ScanEventName[] {
    return [...this.log];
  }

  async scan(): Promise<ScanResult> {
    if (this.settle) return { status: "busy" };

    let permission: "granted" | "denied" | "unavailable";
    try {
      permission = await this.camera.requestPermission();
    } catch {
      permission = "unavailable";
    }
    if (permission === "denied") {
      this.log.push("scan:permission-denied");
      return {
        status: "denied",
        fallback: "manual-entry",
        message: "Camera access is off. Enter the pairing code manually.",
      };
    }
    if (permission !== "granted") {
      this.log.push("scan:camera-unavailable");
      return {
        status: "unavailable",
        fallback: "manual-entry",
        message: "The camera is unavailable. Enter the pairing code manually.",
      };
    }

    const result = new Promise<ScanResult>((resolve) => {
      this.settle = resolve;
    });
    this.log.push("scan:started");
    try {
      await this.camera.start({
        onCode: (text) => void this.handleCode(text),
        onError: () => void this.finish({ status: "unavailable", fallback: "manual-entry", message: "The camera stopped. Enter the pairing code manually." }),
      });
    } catch {
      this.log.push("scan:error");
      await this.finish({
        status: "unavailable",
        fallback: "manual-entry",
        message: "The camera could not start. Enter the pairing code manually.",
      });
    }
    return result;
  }

  /** Close the camera and resolve a pending scan as cancelled. */
  async cancel(): Promise<boolean> {
    if (!this.settle) return false;
    this.log.push("scan:cancelled");
    await this.finish({ status: "cancelled" });
    return true;
  }

  private async handleCode(text: string): Promise<void> {
    if (!this.settle) return;
    const parsed = parsePairingPayload(text);
    if (parsed.ok) {
      this.log.push("scan:code-accepted");
      await this.finish({ status: "scanned", payload: parsed.payload });
      return;
    }
    this.log.push("scan:code-rejected");
    await this.finish({ status: "invalid", reason: parsed.reason });
  }

  private async finish(result: ScanResult): Promise<void> {
    const settle = this.settle;
    if (!settle) return;
    this.settle = null;
    await this.stopCamera();
    settle(result);
  }

  private async stopCamera(): Promise<void> {
    if (this.stopping) return this.stopping;
    this.stopping = this.camera
      .stop()
      .catch(() => undefined)
      .then(() => {
        this.log.push("scan:stopped");
        this.stopping = null;
      });
    return this.stopping;
  }
}

export class PairingDisplay {
  private readonly display: QrDisplayPort;
  private current: string | null = null;

  constructor(display: QrDisplayPort) {
    this.display = display;
  }

  get payload(): string | null {
    return this.current;
  }

  async show(input: PairingPayload): Promise<string> {
    const payload = buildPairingPayload(input);
    await this.display.show(payload);
    this.current = payload;
    return payload;
  }

  async clear(): Promise<void> {
    await this.display.clear?.();
    this.current = null;
  }
}
