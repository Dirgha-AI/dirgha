/**
 * The catalog is the privacy boundary, so it is tested as one: every sample
 * previews, every preview validates through the sender's own builder, and a
 * payload that carries anything outside the allowlist is refused outright.
 */

import { describe, expect, it } from "vitest";

import {
  FORBIDDEN_FIELD_NAMES,
  TELEMETRY_EVENTS,
  TELEMETRY_EXCLUSIONS,
  TELEMETRY_PAYLOAD_VERSION,
  buildTelemetryEvent,
  previewTelemetryBatch,
  telemetryEventSpec,
} from "./telemetryCatalog";

describe("telemetry catalog", () => {
  it("declares every event exactly once, with a description and sample", () => {
    const names = TELEMETRY_EVENTS.map((spec) => spec.name);
    expect(new Set(names).size).toBe(names.length);
    for (const spec of TELEMETRY_EVENTS) {
      expect(spec.summary.length).toBeGreaterThan(0);
      for (const field of spec.fields) {
        expect(field.description.length).toBeGreaterThan(0);
        expect(field.values.length).toBeGreaterThan(1);
        expect(Object.hasOwn(spec.sample, field.name)).toBe(true);
      }
      // No undeclared sample key: the preview cannot show a field the
      // consent list does not name.
      expect(Object.keys(spec.sample).sort()).toEqual(
        spec.fields.map((field) => field.name).sort(),
      );
    }
  });

  it("keeps every field an enumerated token, never free text", () => {
    for (const spec of TELEMETRY_EVENTS) {
      for (const field of spec.fields) {
        for (const value of field.values) {
          // A token is short, lowercase and separator-bounded. A prompt,
          // a path or a file's contents could never satisfy this shape.
          expect(value).toMatch(/^[a-z0-9._+<>-]+$/);
          expect(value.length).toBeLessThanOrEqual(16);
        }
      }
    }
  });

  it("refuses an undeclared event", () => {
    expect(buildTelemetryEvent("desktop.prompt.captured", {})).toBeNull();
    expect(telemetryEventSpec("desktop.prompt.captured")).toBeUndefined();
  });

  it("refuses an event with a missing, extra or out-of-domain field", () => {
    const spec = telemetrySpec("desktop.turn.completed");
    expect(buildTelemetryEvent(spec.name, spec.sample)).not.toBeNull();
    // Missing one field.
    const missing: Record<string, string> = { ...spec.sample };
    delete missing.duration;
    expect(buildTelemetryEvent(spec.name, missing)).toBeNull();
    // An extra field is a leak, not a rounding error.
    expect(
      buildTelemetryEvent(spec.name, { ...spec.sample, extra: "ok" }),
    ).toBeNull();
    // A value outside the allowlist.
    expect(
      buildTelemetryEvent(spec.name, { ...spec.sample, outcome: "user typed" }),
    ).toBeNull();
    // A non-string value.
    expect(
      buildTelemetryEvent(spec.name, { ...spec.sample, toolCalls: 3 }),
    ).toBeNull();
  });

  it("refuses prompt, path and content shaped fields by name and by value", () => {
    const launch = telemetrySpec("desktop.app.launched").sample;
    for (const forbidden of ["prompt", "fileContents", "path", "apiKey"]) {
      expect(
        buildTelemetryEvent("desktop.app.launched", {
          ...launch,
          [forbidden]: "wide",
        }),
      ).toBeNull();
    }
    // A prompt pasted into a legitimate field is outside its domain.
    expect(
      buildTelemetryEvent("desktop.app.launched", {
        ...launch,
        windowWidth: "Help me refactor src/app/main.ts",
      }),
    ).toBeNull();
    expect(FORBIDDEN_FIELD_NAMES).toContain("prompt");
    expect(FORBIDDEN_FIELD_NAMES).toContain("fileContents");
  });

  it("previews the exact batch the sender builds, stamped with the version", () => {
    const batch = previewTelemetryBatch();
    expect(batch.payloadVersion).toBe(TELEMETRY_PAYLOAD_VERSION);
    expect(batch.events.map((event) => event.event)).toEqual(
      TELEMETRY_EVENTS.map((spec) => spec.name),
    );
    for (const event of batch.events) {
      // Round-tripping through the builder proves the preview obeys the
      // schema the transport is handed, not a parallel shape.
      expect(buildTelemetryEvent(event.event, event.fields)).toEqual(event);
      expect(telemetryEventSpec(event.event)?.fields).toHaveLength(
        Object.keys(event.fields).length,
      );
    }
  });

  it("states what is never sent, in user-facing words", () => {
    expect(TELEMETRY_EXCLUSIONS.length).toBeGreaterThanOrEqual(4);
    expect(TELEMETRY_EXCLUSIONS.join(" ")).toMatch(/prompt|messages/i);
    expect(TELEMETRY_EXCLUSIONS.join(" ")).toMatch(/file contents|file paths/i);
  });
});

function telemetrySpec(name: string) {
  const spec = telemetryEventSpec(name);
  if (!spec) throw new Error(`missing spec ${name}`);
  return spec;
}
