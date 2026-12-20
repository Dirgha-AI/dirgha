/**
 * Checkpoint schema versioning tests (MO1): v2 envelope checksum, v1
 * migration, fail-closed unknown versions, tamper rejection and session
 * checkpoint tool integration.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CHECKPOINT_ENVELOPE_SCHEMA,
  CHECKPOINT_SCHEMA_VERSION,
  CheckpointFormatError,
  CheckpointIntegrityError,
  UnsupportedCheckpointVersionError,
  createCheckpointEnvelope,
  decodeCheckpointEnvelope,
  serializeCheckpointEnvelope,
} from "../index.js";
import { createCheckpointTool } from "../../tools/checkpoint.js";
import { SessionStore } from "../../context/session.js";
import type { ToolContext } from "../../tools/registry.js";

const tempDirs: string[] = [];

function tempSessionStore(): SessionStore {
  const dir = mkdtempSync(join(tmpdir(), "dirgha-workflow-cp-"));
  tempDirs.push(dir);
  return new SessionStore(dir);
}

function context(sessionId: string, cwd = "/workspace/proj"): ToolContext {
  return {
    cwd,
    env: {},
    sessionId,
    signal: new AbortController().signal,
    sandbox: null,
    sandboxMode: "off",
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("versioned checkpoint envelope", () => {
  it("round-trips a v2 envelope with a sha256 checksum", () => {
    const payload = { workflowId: "w", steps: { a: { output: { value: 1 } } } };
    const envelope = createCheckpointEnvelope(payload);
    expect(envelope).toMatchObject({
      schema: CHECKPOINT_ENVELOPE_SCHEMA,
      version: CHECKPOINT_SCHEMA_VERSION,
    });
    expect(envelope.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);
    const serialized = serializeCheckpointEnvelope(envelope);
    const decoded = decodeCheckpointEnvelope<typeof payload>(serialized);
    expect(decoded.payload).toEqual(payload);
    expect(decoded.migrated).toBe(false);
    expect(decoded.fromVersion).toBe(2);
    expect(decoded.envelope).toEqual(envelope);
  });

  it("migrates a v1 envelope in memory and produces a valid v2 envelope", () => {
    const payload = { workflowId: "w", steps: {} };
    const v1 = { schema: CHECKPOINT_ENVELOPE_SCHEMA, version: 1, payload };
    const decoded = decodeCheckpointEnvelope<typeof payload>(v1);
    expect(decoded.migrated).toBe(true);
    expect(decoded.fromVersion).toBe(1);
    expect(decoded.payload).toEqual(payload);
    expect(decoded.envelope.version).toBe(2);
    expect(decoded.envelope.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);
    // Migrated envelope verifies on a second decode.
    expect(decodeCheckpointEnvelope(decoded.envelope).payload).toEqual(payload);
  });

  it("migrates a legacy flat payload only when explicitly allowed", () => {
    const legacy = { id: "cp-1", sessionId: "s-1", messages: [] };
    expect(() => decodeCheckpointEnvelope(legacy)).toThrow(CheckpointFormatError);
    const decoded = decodeCheckpointEnvelope<typeof legacy>(legacy, {
      acceptLegacyPayload: true,
    });
    expect(decoded.migrated).toBe(true);
    expect(decoded.fromVersion).toBe(1);
    expect(decoded.payload).toEqual(legacy);
    expect(decoded.envelope.version).toBe(2);
  });

  it("fails closed on unknown or newer versions with a named error", () => {
    for (const version of [0, 3, 7, 99]) {
      let caught: unknown;
      try {
        decodeCheckpointEnvelope({
          schema: CHECKPOINT_ENVELOPE_SCHEMA,
          version,
          checksum: `sha256:${"0".repeat(64)}`,
          payload: {},
        });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(UnsupportedCheckpointVersionError);
      expect(caught).toMatchObject({
        name: "UnsupportedCheckpointVersionError",
        code: "CHECKPOINT_VERSION_UNSUPPORTED",
        version,
        supportedVersions: [1, 2],
      });
    }
  });

  it("rejects tampered payload, checksum, schema and malformed input", () => {
    const envelope = createCheckpointEnvelope({ value: 1 });
    const tamperedPayload = { ...envelope, payload: { value: 2 } };
    expect(() => decodeCheckpointEnvelope(tamperedPayload)).toThrow(
      CheckpointIntegrityError,
    );
    try {
      decodeCheckpointEnvelope(tamperedPayload);
    } catch (error) {
      expect(error).toMatchObject({
        name: "CheckpointIntegrityError",
        code: "CHECKPOINT_INTEGRITY_FAILED",
        message: "checkpoint checksum mismatch",
      });
    }

    const tamperedChecksum = { ...envelope, checksum: `sha256:${"f".repeat(64)}` };
    expect(() => decodeCheckpointEnvelope(tamperedChecksum)).toThrow(
      CheckpointIntegrityError,
    );

    const missingChecksum = {
      schema: CHECKPOINT_ENVELOPE_SCHEMA,
      version: 2,
      payload: { value: 1 },
    };
    expect(() => decodeCheckpointEnvelope(missingChecksum)).toThrow(
      CheckpointIntegrityError,
    );

    expect(() =>
      decodeCheckpointEnvelope({ ...envelope, schema: "other.schema" }),
    ).toThrow(CheckpointFormatError);
    expect(() => decodeCheckpointEnvelope("{not json")).toThrow(CheckpointFormatError);
    expect(() => decodeCheckpointEnvelope("[]")).toThrow(CheckpointFormatError);
    expect(() => decodeCheckpointEnvelope({ version: "2", payload: {} })).toThrow(
      CheckpointFormatError,
    );
  });
});

describe("session checkpoint tool integration", () => {
  it("writes a v2 envelope, restores legacy v1 and rejects tampered/unknown files", async () => {
    const store = tempSessionStore();
    const source = await store.create("source-session");
    await source.append({
      type: "message",
      ts: "2026-12-19T00:00:00.000Z",
      message: { role: "user", content: "remember this" },
    });
    const tool = createCheckpointTool({ store });
    const saved = await tool.execute({ action: "save", label: "golden" }, context("source-session"));
    expect(saved.isError).toBe(false);
    const summary = saved.data as { id: string; path: string; messageCount: number };
    expect(summary.messageCount).toBe(1);

    const onDisk = JSON.parse(readFileSync(summary.path, "utf8")) as Record<string, unknown>;
    expect(onDisk).toMatchObject({
      schema: CHECKPOINT_ENVELOPE_SCHEMA,
      version: 2,
      payload: {
        id: summary.id,
        sessionId: "source-session",
        label: "golden",
        messageCount: 1,
      },
    });
    expect(onDisk.checksum).toMatch(/^sha256:[a-f0-9]{64}$/);

    // Current envelope restores.
    await store.create("target-a");
    const restored = await tool.execute(
      { action: "restore", id: summary.id },
      context("target-a"),
    );
    expect(restored.isError).toBe(false);
    const targetA = await store.open("target-a");
    expect((await targetA!.messages()).map((m) => m.content)).toEqual(["remember this"]);

    // Legacy flat v1 file (pre-envelope) still restores after upgrade.
    const legacyPayload = onDisk.payload as Record<string, unknown>;
    writeFileSync(summary.path, JSON.stringify(legacyPayload, null, 2), "utf8");
    await store.create("target-b");
    const migrated = await tool.execute(
      { action: "restore", id: summary.id },
      context("target-b"),
    );
    expect(migrated.isError).toBe(false);
    const targetB = await store.open("target-b");
    expect((await targetB!.messages()).map((m) => m.content)).toEqual(["remember this"]);

    // Tampered v2 payload is rejected with a named error.
    const tampered = JSON.parse(JSON.stringify(onDisk)) as {
      payload: { messages: Array<{ content: string }> };
    };
    tampered.payload.messages[0].content = "tampered";
    writeFileSync(summary.path, JSON.stringify(tampered, null, 2), "utf8");
    await store.create("target-c");
    const rejected = await tool.execute(
      { action: "restore", id: summary.id },
      context("target-c"),
    );
    expect(rejected.isError).toBe(true);
    expect(rejected.content).toContain("CheckpointIntegrityError");
    expect(rejected.content).toContain("CHECKPOINT_INTEGRITY_FAILED");

    // Unknown/newer version fails closed with a named error.
    const newer = { ...onDisk, version: 99 };
    writeFileSync(summary.path, JSON.stringify(newer, null, 2), "utf8");
    await store.create("target-d");
    const unsupported = await tool.execute(
      { action: "restore", id: summary.id },
      context("target-d"),
    );
    expect(unsupported.isError).toBe(true);
    expect(unsupported.content).toContain("UnsupportedCheckpointVersionError");
    expect(unsupported.content).toContain("CHECKPOINT_VERSION_UNSUPPORTED");
  });
});
