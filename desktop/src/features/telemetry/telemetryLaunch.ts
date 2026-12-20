/**
 * The launch event: raw facts about this machine reduced to catalog tokens.
 *
 * This module is the only place a real value meets the catalog, and it is
 * written to lose information on purpose. An exact version becomes a minor
 * band, a user-agent string becomes one of four OS families, and a pixel
 * width becomes one of the three layout widths the shell already knows
 * (`shellLayoutAt`). Anything unrecognized becomes "unknown" rather than
 * being passed through, so a surprising platform cannot smuggle new text
 * into a payload.
 *
 * Nothing is sent before consent: `client.record` refuses while the record
 * is absent, stale or opted out, so a first launch asks its question and
 * reports nothing for that run.
 */

import { shellLayoutAt } from "../../app/layout";
import {
  telemetryFieldValues,
  type TelemetryEvent,
} from "./telemetryCatalog";
import type { TelemetryClient } from "./telemetryClient";

export interface LaunchContext {
  /** Full version string; only its major.minor band survives. */
  appVersion: string;
  /** `navigator.userAgent`; only an OS family survives. */
  userAgent: string;
  /** Viewport width in CSS pixels; only a layout width survives. */
  width: number;
  channel: "desktop" | "web";
}

const VERSION_BAND = /^(\d+)\.(\d+)\./;

/** "2.1.3" → "2.1.x", and "unknown" for anything not in the catalog. */
export function versionBand(appVersion: string): string {
  const match = VERSION_BAND.exec(appVersion);
  if (!match) return "unknown";
  const band = `${Number(match[1])}.${Number(match[2])}.x`;
  // Only bands the catalog lists are reportable; the catalog is the domain.
  const allowed = telemetryFieldValues("desktop.app.launched", "versionBand");
  return allowed?.includes(band) ? band : "unknown";
}

/** The OS family, coarse enough that two machines read the same. */
export function osFamilyFrom(userAgent: string): string {
  const agent = userAgent.toLowerCase();
  if (agent.includes("windows")) return "windows";
  if (agent.includes("android")) return "linux";
  if (agent.includes("iphone") || agent.includes("ipad") || agent.includes("mac os")) {
    return "macos";
  }
  if (agent.includes("linux")) return "linux";
  return "unknown";
}

/** The three layout widths, from the same numbers the shell lays out at. */
export function windowWidthToken(width: number): string {
  const { narrow, floatingReview } = shellLayoutAt(width);
  if (narrow) return "narrow";
  return floatingReview ? "medium" : "wide";
}

/**
 * Record the launch. Returns the queued event, or null when telemetry is off
 * or the context does not map cleanly — both are ordinary outcomes.
 */
export function recordAppLaunch(
  client: TelemetryClient,
  context: LaunchContext,
): TelemetryEvent | null {
  return client.record("desktop.app.launched", {
    versionBand: versionBand(context.appVersion),
    buildChannel: context.channel,
    osFamily: osFamilyFrom(context.userAgent),
    windowWidth: windowWidthToken(context.width),
  });
}
