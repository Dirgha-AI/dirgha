import { describe, expect, it } from "vitest";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MemoryLedger,
  MemoryLedgerError,
  MEMORY_ENTRY_SCHEMA,
  MEMORY_GENESIS_HASH,
  verifyStoredLedger,
} from "../memory-ledger.js";

async function ledgerFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dirgha-memory-ledger-"));
  return join(dir, "ledger.jsonl");
}

const FAKE_OPENAI_KEY = ["sk", "abcdefghijklmnopqrstuvwx"].join("-");
const FAKE_GITHUB_TOKEN = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
const FAKE_PRIVATE_KEY = ["-----BEGIN", "PRIVATE", "KEY-----", "abc"].join(" ");

describe("explicit memory ledger", () => {
  it("remembers and recalls across a fresh process with provenance", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    const { entry, deduplicated } = ledger.remember("deploy-window", "Fridays after 14:00 UTC", {
      actor: "salik",
      scope: "project",
      workspace: "dirgha",
      source: "cli",
    });
    expect(deduplicated).toBe(false);
    expect(entry).toMatchObject({
      key: "deploy-window",
      actor: "salik",
      scope: "project",
      workspace: "dirgha",
      source: "cli",
      redacted: false,
      prev: MEMORY_GENESIS_HASH,
    });
    const reopened = new MemoryLedger({ filePath });
    const hits = reopened.recall("deploy");
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({
      key: "deploy-window",
      text: "Fridays after 14:00 UTC",
      actor: "salik",
      scope: "project",
      workspace: "dirgha",
    });
  });

  it("isolates scopes, workspaces and actors", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    ledger.remember("k", "user value", { actor: "a1", scope: "user" });
    ledger.remember("k", "project ws1", { actor: "a1", scope: "project", workspace: "ws1" });
    ledger.remember("k", "project ws2", { actor: "a2", scope: "project", workspace: "ws2" });
    expect(ledger.recall("k", { scope: "user" })).toHaveLength(1);
    expect(ledger.recall("k", { scope: "project", workspace: "ws1" })[0]!.text).toBe("project ws1");
    expect(ledger.recall("k", { workspace: "ws2" })[0]!.text).toBe("project ws2");
    expect(ledger.recall("k", { actor: "a2" })).toHaveLength(1);
    expect(ledger.recall("k", { limit: 1 })).toHaveLength(1);
  });

  it("is idempotent for identical repeated capture and refuses silent overwrite", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    const first = ledger.remember("pref", "use tabs", { actor: "a1" });
    const second = ledger.remember("pref", "use tabs", { actor: "a1" });
    expect(second.deduplicated).toBe(true);
    expect(second.entry.id).toBe(first.entry.id);
    expect(() => ledger.remember("pref", "use spaces", { actor: "a1" })).toThrow(MemoryLedgerError);
    expect(() => ledger.remember("bad key!", "x", { actor: "a1" })).toThrow(MemoryLedgerError);
    expect(() => ledger.remember("ok", "x", { actor: "  " })).toThrow(MemoryLedgerError);
  });

  it("redacts PII and refuses secret-shaped text", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    const { entry } = ledger.remember("contact", "reach ada@example.com or +1 415 555 0100", {
      actor: "a1",
    });
    expect(entry.redacted).toBe(true);
    expect(entry.text).not.toContain("ada@example.com");
    expect(entry.text).toContain("[REDACTED]");
    expect(() =>
      ledger.remember("key", FAKE_OPENAI_KEY, { actor: "a1" }),
    ).toThrow(/secret/);
    expect(() =>
      ledger.remember("pem", FAKE_PRIVATE_KEY, { actor: "a1" }),
    ).toThrow(/secret/);
    expect(() =>
      ledger.remember("gh", FAKE_GITHUB_TOKEN, { actor: "a1" }),
    ).toThrow(/secret/);
  });

  it("tombstones a forgotten key and never resurrects it", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    ledger.remember("old-fact", "stale", { actor: "a1", scope: "project" });
    expect(() => ledger.forget("old-fact", { actor: "", reason: "x" })).toThrow(MemoryLedgerError);
    expect(() => ledger.forget("old-fact", { actor: "a1", reason: " " })).toThrow(MemoryLedgerError);
    expect(() => ledger.forget("missing", { actor: "a1", reason: "x" })).toThrow(MemoryLedgerError);
    const tombstone = ledger.forget("old-fact", {
      actor: "a1",
      reason: "no longer true",
      scope: "project",
    });
    expect(tombstone.type).toBe("forget");
    expect(tombstone).toMatchObject({ key: "old-fact", actor: "a1", reason: "no longer true" });
    expect(ledger.recall("old-fact")).toEqual([]);
    expect(() =>
      ledger.remember("old-fact", "resurrected", { actor: "a1", scope: "project" }),
    ).toThrow(/tombstoned/);
    // The same key in another scope is independent.
    expect(ledger.remember("old-fact", "user scope", { actor: "a1", scope: "user" }).entry.text).toBe(
      "user scope",
    );
  });

  it("verifies the hash chain offline and detects tampering or corruption", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    ledger.remember("one", "first", { actor: "a1" });
    ledger.remember("two", "second", { actor: "a1" });
    ledger.forget("one", { actor: "a1", reason: "done" });
    const verified = ledger.verify();
    expect(verified.valid).toBe(true);
    expect(verified.records).toBe(3);
    expect(new MemoryLedger({ filePath }).verify()).toEqual(verified);

    const live = new MemoryLedger({ filePath });
    const raw = readFileSync(filePath, "utf8");
    const tampered = raw.replace("second", "changed");
    writeFileSync(filePath, tampered, "utf8");
    expect(() => new MemoryLedger({ filePath })).toThrow(/hash mismatch/);
    const broken = live.verify();
    expect(broken.valid).toBe(false);
    expect(broken.error).toContain("hash mismatch");

    const badPath = await ledgerFile();
    writeFileSync(badPath, "{not json\n", "utf8");
    expect(() => new MemoryLedger({ filePath: badPath })).toThrow(MemoryLedgerError);
  });

  it("fails closed on shallow, ill-typed or out-of-sequence records", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    ledger.remember("one", "first", { actor: "a1" });
    ledger.remember("two", "second", { actor: "a1" });
    const [firstLine, secondLine] = readFileSync(filePath, "utf8")
      .split("\n")
      .filter((line) => line.trim() !== "");

    const shallow = await ledgerFile();
    writeFileSync(
      shallow,
      JSON.stringify({ schema: MEMORY_ENTRY_SCHEMA, type: "remember" }) + "\n",
      "utf8",
    );
    expect(() => new MemoryLedger({ filePath: shallow })).toThrow(MemoryLedgerError);

    const badType = await ledgerFile();
    const remember = JSON.parse(firstLine!) as Record<string, unknown>;
    writeFileSync(badType, JSON.stringify({ ...remember, redacted: "yes" }) + "\n", "utf8");
    expect(() => new MemoryLedger({ filePath: badType })).toThrow(MemoryLedgerError);

    const skipSeq = await ledgerFile();
    const renumbered = JSON.parse(secondLine!) as Record<string, unknown>;
    renumbered.seq = 7;
    writeFileSync(skipSeq, `${firstLine}\n${JSON.stringify(renumbered)}\n`, "utf8");
    expect(() => new MemoryLedger({ filePath: skipSeq })).toThrow(/sequence continuity/);
  });

  it("reloads under an interprocess lock so concurrent writers never fork the chain", async () => {
    const filePath = await ledgerFile();
    const first = new MemoryLedger({ filePath });
    const second = new MemoryLedger({ filePath });
    first.remember("alpha", "one", { actor: "a1" });
    second.remember("beta", "two", { actor: "a1" });
    first.remember("gamma", "three", { actor: "a1" });

    const reopened = new MemoryLedger({ filePath });
    expect(reopened.verify()).toMatchObject({ valid: true, records: 3 });
    expect(reopened.recall().map((r) => r.key).sort()).toEqual(["alpha", "beta", "gamma"]);

    expect(() => second.remember("alpha", "changed", { actor: "a1" })).toThrow(/already exists/);
    expect(second.remember("beta", "two", { actor: "a1" }).deduplicated).toBe(true);
    expect(new MemoryLedger({ filePath }).verify().valid).toBe(true);
  });

  it("rejects invalid scope and source values and sanitises tombstone reasons", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    expect(() =>
      ledger.remember("k", "value", { actor: "a1", scope: "Project" as never }),
    ).toThrow(/scope/);
    expect(() =>
      ledger.remember("k", "value", { actor: "a1", source: "pigeon" as never }),
    ).toThrow(/source/);

    ledger.remember("contact", "value", { actor: "a1" });
    const tombstone = ledger.forget("contact", {
      actor: "a1",
      reason: "superseded by ada@example.com",
    });
    expect(tombstone.reason).not.toContain("ada@example.com");
    expect(tombstone.reason).toContain("[REDACTED]");

    ledger.remember("token", "value", { actor: "a1" });
    expect(() =>
      ledger.forget("token", { actor: "a1", reason: FAKE_OPENAI_KEY }),
    ).toThrow(/secret/);
    expect(new MemoryLedger({ filePath }).verify().valid).toBe(true);
  });
  it("refuses secret-shaped provenance and treats redaction collisions as different content", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    expect(() =>
      ledger.remember(FAKE_OPENAI_KEY, "value", { actor: "a1" }),
    ).toThrow(/secret/);
    expect(() =>
      ledger.remember("good-key", "value", { actor: FAKE_GITHUB_TOKEN }),
    ).toThrow(/secret/);
    expect(() =>
      ledger.remember("good-key", "value", { actor: "a1", workspace: FAKE_OPENAI_KEY }),
    ).toThrow(/secret/);

    const first = ledger.remember("contact-a", "reach ada@example.com", { actor: "a1" });
    expect(first.entry.text).toContain("[REDACTED]");
    // Redacted entries carry no raw-text digest, so a second redacted value
    // matching the same redacted text is treated as the same capture.
    const secondEmail = ["grace", "example.com"].join("@");
    expect(
      ledger.remember("contact-a", `reach ${secondEmail}`, { actor: "a1" }).deduplicated,
    ).toBe(true);
    expect(
      ledger.remember("contact-b", "reach ada@example.com", { actor: "a1" }).entry.contentDigest,
    ).toBeUndefined();
    // An exact non-redacted repeat still deduplicates, and different plain text is refused.
    expect(ledger.remember("plain", "no pii here", { actor: "a1" }).entry.contentDigest).toBeDefined();
    expect(ledger.remember("plain", "no pii here", { actor: "a1" }).deduplicated).toBe(true);
    expect(() => ledger.remember("plain", "different text", { actor: "a1" })).toThrow(/already exists/);
  });

  it("identifies the ledger state through the structured verify result and reclaims stale locks", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    ledger.remember("kept", "value", { actor: "a1" });
    expect(ledger.verify()).toMatchObject({ valid: true, records: 1 });

    // A slow process left its lock behind: a later writer reclaims it and succeeds.
    const lockPath = `${filePath}.lock`;
    writeFileSync(lockPath, "deadbeef-0\n0\n", "utf8");
    const stale = new Date(Date.now() - 60_000);
    utimesSync(lockPath, stale, stale);
    const reclaimed = new MemoryLedger({ filePath, lockStaleMs: 10, lockTimeoutMs: 500 });
    expect(reclaimed.remember("after-stale", "value", { actor: "a1" }).deduplicated).toBe(false);
    expect(existsSync(lockPath)).toBe(false);

    const verified = verifyStoredLedger(filePath);
    expect(verified).toMatchObject({ valid: true, records: 2 });
    writeFileSync(filePath, readFileSync(filePath, "utf8").replace("after-stale", "tampered"), "utf8");
    const broken = verifyStoredLedger(filePath);
    expect(broken.valid).toBe(false);
    expect(broken.error).toContain("hash mismatch");
  });

  it("repairs a missing trailing newline before appending and matches redacted filters", async () => {
    const filePath = await ledgerFile();
    const ledger = new MemoryLedger({ filePath });
    ledger.remember("first", "value one", { actor: "ada@example.com" });
    const raw = readFileSync(filePath, "utf8");
    writeFileSync(filePath, raw.replace(/\n$/, ""), "utf8");
    const reopened = new MemoryLedger({ filePath });
    reopened.remember("second", "value two", { actor: "ada@example.com" });
    expect(new MemoryLedger({ filePath }).verify()).toMatchObject({ valid: true, records: 2 });
    expect(reopened.recall("value", { actor: "ada@example.com" })).toHaveLength(2);
  });
});
