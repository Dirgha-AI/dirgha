/**
 * Pilot lifecycle events: one JSON line per transition.
 *
 * Integrate-first note (factory POLICY.md): structured logging is commodity.
 * This uses Node's own `stderr`/`fs` rather than adding a logging framework, so
 * the dependency set does not grow for a JSON serialisation. What is ours is
 * the vocabulary: a bounded event name, a stage, an actor role, a reason code
 * and a pseudonymous request reference. Free text, contact fields and raw ids
 * never reach the sink.
 *
 * Sinks:
 *   "stderr" (the default in `loadConfig`)  one line on standard error
 *   "off"                                   nothing is written
 *   any other non-empty string              appended to that file
 *
 * A sink failure must never fail the lifecycle write that produced the event,
 * so the writer falls back to stderr and keeps the request path alive.
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { sha256Hex } from "../lib/crypto.ts";
import type { Role } from "../types.ts";
import type { PilotStage } from "./contract.ts";

export const PILOT_EVENT_SCHEMA = 1;
export const PILOT_EVENT_NAME = "pilot.transition";

/** `public` is the unauthenticated intake; `unknown` is an actor with no seat. */
export type PilotEventRole = Role | "public" | "unknown";

export interface PilotTransitionEventInput {
  /** Canonical UTC instant of the transition. */
  at: string;
  workspaceId: string;
  /** The request's opaque public id; it is hashed, never written as-is. */
  requestPublicId: string;
  stage: PilotStage;
  role: PilotEventRole;
  /** A bounded code such as `stage.advanced`, never an operator's note. */
  reasonCode: string;
  /** The stage the request left, for a stage move. */
  from?: PilotStage;
  gate?: string;
  deliveryState?: string;
}

export interface PilotEventWriter {
  emit(input: PilotTransitionEventInput): void;
}

/**
 * A stable pseudonym for one request inside one workspace.
 *
 * The line has to correlate two events about the same request without carrying
 * the public id (a capability the requester holds) or the contact email. A
 * truncated SHA-256 is enough for correlation and is not reversible from the
 * log alone.
 */
export function pilotRequestRef(workspaceId: string, publicId: string): string {
  return `req_${sha256Hex(`${workspaceId}\n${publicId}`).slice(0, 16)}`;
}

/** The exact bytes written for one event. Key order is fixed for diffing. */
export function serializePilotEvent(input: PilotTransitionEventInput): string {
  const line: Record<string, unknown> = {
    event: PILOT_EVENT_NAME,
    schema: PILOT_EVENT_SCHEMA,
    at: input.at,
    request: pilotRequestRef(input.workspaceId, input.requestPublicId),
    stage: input.stage,
    role: input.role,
    reasonCode: input.reasonCode,
  };
  if (input.from) line.from = input.from;
  if (input.gate) line.gate = input.gate;
  if (input.deliveryState) line.deliveryState = input.deliveryState;
  return `${JSON.stringify(line)}\n`;
}

function writeStderr(line: string): void {
  try {
    process.stderr.write(line);
  } catch {
    // stderr itself is gone; there is nowhere left to report that.
  }
}

/**
 * Build the writer once per app. `undefined`/`""`/"off" keep tests and
 * deployments quiet; `loadConfig` supplies "stderr" by default.
 */
export function createPilotEventWriter(target: string | undefined): PilotEventWriter {
  const sink = (target ?? "off").trim();
  if (sink === "" || sink === "off") {
    return { emit() {} };
  }
  if (sink === "stderr") {
    return {
      emit(input) {
        writeStderr(serializePilotEvent(input));
      },
    };
  }
  return {
    emit(input) {
      const line = serializePilotEvent(input);
      try {
        mkdirSync(dirname(sink), { recursive: true });
        appendFileSync(sink, line, "utf8");
      } catch {
        // A broken sink must not lose the audit write that already committed.
        writeStderr(line);
      }
    },
  };
}
