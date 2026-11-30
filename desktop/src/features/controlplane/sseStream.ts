/**
 * A small Server-Sent Events reader.
 *
 * `EventSource` cannot send an Authorization header, and putting the token in
 * the URL would put it in every access log and screenshot the control plane
 * keeps. So the desktop reads the stream itself: `fetch` with the same headers
 * as every other call, a TextDecoder over the body, and the frame grammar from
 * the SSE spec. Reconnection is ours too, which is what lets `Last-Event-ID`
 * pick up where a dropped connection stopped instead of losing the minute.
 */

import type { ControlPlaneEvent } from "./controlPlaneContract";
import { asControlPlaneEvent } from "./controlPlaneContract";

export interface SseFrame {
  id?: string;
  event?: string;
  data: string;
}

/**
 * Split a buffer into complete frames, keeping the incomplete tail.
 * Comments (`: ping`) are skipped; a frame with only comments produces
 * nothing, which is exactly what a heartbeat should do.
 */
export function parseSseFrames(buffer: string): { frames: SseFrame[]; rest: string } {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() ?? "";
  const frames: SseFrame[] = [];
  for (const block of blocks) {
    if (!block.trim()) continue;
    let id: string | undefined;
    let event: string | undefined;
    const data: string[] = [];
    for (const line of block.split("\n")) {
      if (!line || line.startsWith(":")) continue;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "id") id = value;
      else if (field === "event") event = value;
      else if (field === "data") data.push(value);
    }
    if (data.length === 0) continue;
    frames.push({ id, event, data: data.join("\n") });
  }
  return { frames, rest };
}

export type StreamState = "connecting" | "live" | "reconnecting" | "off";

export interface ControlPlaneEventStreamHandlers {
  onEvent(event: ControlPlaneEvent): void;
  onState(state: StreamState): void;
}

export interface ControlPlaneEventStreamOptions {
  url: string;
  headers: Record<string, string>;
  credentials: RequestCredentials;
  handlers: ControlPlaneEventStreamHandlers;
  signal: AbortSignal;
  /** Reconnect pause; exposed so tests do not wait on real timers. */
  retryDelayMs?: (attempt: number) => number;
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * Read `/api/v1/events` until the signal aborts. A dropped stream reconnects
 * with backoff, replaying from the last event id the server gave us.
 */
export async function readControlPlaneEvents(
  options: ControlPlaneEventStreamOptions,
): Promise<void> {
  const retryDelay = options.retryDelayMs ?? ((attempt) => Math.min(1000 * 2 ** attempt, 10_000));
  let attempt = 0;
  let lastEventId: string | null = null;

  while (!options.signal.aborted) {
    options.handlers.onState(attempt === 0 ? "connecting" : "reconnecting");
    try {
      const headers: Record<string, string> = {
        ...options.headers,
        accept: "text/event-stream",
      };
      if (lastEventId) headers["last-event-id"] = lastEventId;
      const response = await fetch(options.url, {
        headers,
        credentials: options.credentials,
        signal: options.signal,
        cache: "no-store",
      });
      if (!response.ok || !response.body) {
        throw new Error(`event stream responded ${response.status}`);
      }
      attempt = 0;
      options.handlers.onState("live");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseFrames(buffer);
        buffer = parsed.rest;
        for (const frame of parsed.frames) {
          if (frame.id) lastEventId = frame.id;
          let payload: unknown;
          try {
            payload = JSON.parse(frame.data) as unknown;
          } catch {
            continue;
          }
          const event = asControlPlaneEvent(payload);
          if (event) options.handlers.onEvent(event);
        }
      }
    } catch {
      if (options.signal.aborted) break;
    }
    if (options.signal.aborted) break;
    attempt += 1;
    options.handlers.onState("reconnecting");
    await pause(retryDelay(attempt - 1), options.signal);
  }
  options.handlers.onState("off");
}
