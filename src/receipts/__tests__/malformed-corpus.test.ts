/**
 * Malformed/adversarial receipt corpus: every case must fail closed with the
 * exact documented reason (or verify, for the explicitly-labelled positive
 * controls that pin a boundary). Runs through the real `verifyReceipt` and,
 * for a representative subset including stdin, the real CLI subcommand.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CANONICAL_RECEIPT_KINDS,
  TrustStore,
  receiptKindBindingError,
  verifyReceipt,
  type ReceiptVerification,
} from "../index.js";
import {
  BINDING_KINDS,
  KIND_PAYLOADS,
  MALFORMED_CORPUS_PATH,
  buildMalformedCorpus,
  serializeMalformedCorpus,
  type MalformedCase,
  type MalformedCorpus,
} from "./support/malformed-corpus.js";
import { receiptStdin, receiptSubcommand } from "../../cli/subcommands/receipt.js";

const corpusPath = resolve(process.cwd(), MALFORMED_CORPUS_PATH);

/**
 * The committed corpus is ~91 KiB and one JSON.parse costs ~8 ms at load 8 and
 * ~16 ms at load 16 on a 2-core host. Every caller used to parse it again, 104
 * times per run, which was over half of this file's test-body time and the
 * largest single contributor to the 20 s timeout flake under host load. Parse
 * once per test file instead; the corpus is a committed, immutable fixture.
 */
let cachedCorpus: MalformedCorpus | undefined;

function loadCorpus(): MalformedCorpus {
  cachedCorpus ??= JSON.parse(readFileSync(corpusPath, "utf8")) as MalformedCorpus;
  return cachedCorpus;
}

/** One trust store for every case; verification never mutates it. */
let cachedTrustStore: TrustStore | undefined;

function trustStore(): TrustStore {
  cachedTrustStore ??= TrustStore.fromDict(loadCorpus().trust_store);
  return cachedTrustStore;
}

/** Text inputs are parsed when valid JSON, otherwise handed to the verifier raw. */
function resolveInput(entry: MalformedCase): unknown {
  if (entry.input_type === "value") return entry.input;
  const text = String(entry.input);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function verifyCase(entry: MalformedCase): ReceiptVerification {
  return verifyReceipt(resolveInput(entry), { keyResolver: trustStore().resolver() });
}

describe("malformed receipt corpus", () => {
  it("is the deterministic builder output, byte for byte", () => {
    const built = buildMalformedCorpus();
    const serialized = serializeMalformedCorpus(built);
    if (process.env.DIRGHA_UPDATE_RECEIPT_CORPUS === "1") {
      writeFileSync(corpusPath, serialized, "utf8");
      // The file now holds exactly this corpus; keep the parse caches coherent.
      cachedCorpus = built;
      cachedTrustStore = undefined;
    }
    const committed = readFileSync(corpusPath, "utf8");
    expect(committed).toBe(serialized);
    expect(JSON.parse(committed)).toEqual(built);
  });

  it("covers every required group, kind and case id exactly once", () => {
    const corpus = loadCorpus();
    const ids = corpus.cases.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(corpus.cases.length).toBeGreaterThanOrEqual(70);

    const groups = new Set(corpus.cases.map((entry) => entry.group));
    for (const required of [
      "raw-input",
      "envelope-missing",
      "envelope-extra",
      "envelope-schema",
      "payload-binding",
      "signature",
      "keys",
      "kind",
      "kind-payload-mismatch",
      "kind-summary-only",
      "duplicate-keys",
      "transport",
    ]) {
      expect(groups.has(required), `missing group ${required}`).toBe(true);
    }

    // Every registered binding kind has a cross-kind mismatch case.
    for (const kind of BINDING_KINDS) {
      expect(
        corpus.cases.some(
          (entry) => entry.group === "kind-payload-mismatch" && entry.id.includes(kind),
        ),
        `missing mismatch case for ${kind}`,
      ).toBe(true);
    }

    // Every fixture payload actually carries its own kind's marker, so a
    // mismatch case fails for payload reasons rather than fixture drift.
    for (const kind of BINDING_KINDS) {
      expect(CANONICAL_RECEIPT_KINDS).toContain(kind);
      expect(receiptKindBindingError(kind, KIND_PAYLOADS[kind]), kind).toBeNull();
    }

    for (const entry of corpus.cases) {
      expect(entry.expect.reason.length).toBeGreaterThan(0);
      if (entry.expect.ok) {
        expect(entry.expect.state, entry.id).toBe("verified");
        expect(entry.expect.reason, entry.id).toBe("ok");
      } else {
        expect(entry.expect.state, entry.id).toBe("failed");
        expect(entry.expect.reason, entry.id).not.toBe("ok");
      }
    }
  });

  it("fails every adversarial case closed with the exact reason", () => {
    const corpus = loadCorpus();
    const failures: string[] = [];
    for (const entry of corpus.cases) {
      const result = verifyCase(entry);
      const okMatches = result.ok === entry.expect.ok;
      const reasonMatches = result.reason === entry.expect.reason;
      const formatMatches = result.format === entry.expect.format;
      const stateMatches = result.state === entry.expect.state;
      if (!(okMatches && reasonMatches && formatMatches && stateMatches)) {
        failures.push(
          `${entry.id}: expected ok=${entry.expect.ok}/${entry.expect.reason}/${entry.expect.format}/${entry.expect.state} ` +
            `got ok=${result.ok}/${result.reason}/${result.format}/${result.state}`,
        );
      }
      if (!entry.expect.ok) expect(result.trust, entry.id).toBe("untrusted");
    }
    expect(failures).toEqual([]);
  });

  it("parses the committed corpus and trust store once per test file", () => {
    // Regression pin for the 20 s timeout flake: every case used to re-read and
    // re-parse the 91 KiB corpus. Identity proves the memo stays in place.
    expect(loadCorpus()).toBe(loadCorpus());
    expect(trustStore()).toBe(trustStore());
  });

  it("leaves Object.prototype clean after a __proto__ payload", () => {
    const entry = loadCorpus().cases.find((item) => item.id === "payload_proto_key_valid");
    expect(entry).toBeDefined();
    expect(verifyCase(entry!).ok).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

/**
 * Wall-clock ceiling for one test that drives the real `receiptSubcommand`
 * across the whole CLI subset. A hang guard, not a performance assertion: it
 * does not change what the test proves.
 *
 * Measured on a shared 2-core Linux host, Dec 2026, with this file's corpus
 * parsed once: the 17-case subset takes ~0.6 s at load 8 and 6.1 s / 8.2 s /
 * 11.0 s at load 16-19 (three runs) -- a 10-18x stretch from CPU and file I/O
 * contention. PR #369 already saw the default 20 s ceiling expire on a loaded
 * host. 120 s keeps ~11x over the worst measured run so a slow host cannot
 * read as a hung subcommand, matching the 120 s guard taken in #365.
 */
const CLI_SUBSET_TIMEOUT_MS = 120_000;

describe("malformed corpus through the CLI", () => {
  const CLI_CASES: Array<{ id: string; reason: string; ok: boolean; kindKnown?: boolean }> = [
    { id: "raw_empty_string", reason: "malformed_input", ok: false },
    { id: "raw_truncated_json", reason: "malformed_input", ok: false },
    { id: "raw_non_json_text", reason: "malformed_input", ok: false },
    { id: "raw_json_number", reason: "unknown_format", ok: false },
    { id: "raw_json_array", reason: "no_records", ok: false },
    { id: "envelope_missing_kind", reason: "malformed_receipt", ok: false },
    { id: "envelope_extra_note", reason: "malformed_receipt", ok: false },
    // The CLI dispatches unknown-schema records to verifyAnyReceipt, which
    // reports unknown_format rather than unsupported_schema. Recorded here.
    { id: "schema_wrong_version", reason: "unknown_format", ok: false },
    { id: "payload_tampered_after_signing", reason: "payload_hash_mismatch", ok: false },
    { id: "signature_tampered_first_byte", reason: "signature_invalid", ok: false },
    { id: "signature_inner_whitespace", reason: "signature_invalid", ok: false },
    { id: "key_id_unknown", reason: "unknown_key_id", ok: false },
    { id: "key_id_revoked", reason: "key_revoked", ok: false },
    { id: "kind_invalid_uppercase", reason: "malformed_receipt", ok: false },
    { id: "kind_unregistered_signed", reason: "ok", ok: true, kindKnown: false },
    {
      id: "kind_payload_mismatch_guard.decision_as_guard.rule-approved",
      reason: "kind_payload_mismatch",
      ok: false,
    },
    {
      id: "summary_only_decision_accepts_guard_payload",
      reason: "ok",
      ok: true,
      kindKnown: true,
    },
  ];

  let directory: string;
  let stdout: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "dirgha-receipt-malformed-"));
    stdout = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  function stdoutText(): string {
    return stdout.mock.calls.map(([chunk]) => String(chunk)).join("");
  }

  function caseById(id: string): MalformedCase {
    const entry = loadCorpus().cases.find((item) => item.id === id);
    if (!entry) throw new Error(`corpus case not found: ${id}`);
    return entry;
  }

  async function writeTrustStore(): Promise<string> {
    const path = join(directory, "trust-store.json");
    await writeFile(path, JSON.stringify(loadCorpus().trust_store), "utf8");
    return path;
  }

  it("reports exact reasons and exit codes for the representative subset", { timeout: CLI_SUBSET_TIMEOUT_MS }, async () => {
    const trust = await writeTrustStore();
    for (const expected of CLI_CASES) {
      const entry = caseById(expected.id);
      const path = join(directory, `${entry.id.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
      const body =
        entry.input_type === "text" ? String(entry.input) : JSON.stringify(entry.input);
      await writeFile(path, body, "utf8");
      stdout.mockClear();
      const code = await receiptSubcommand.run(
        ["verify", "--in", path, "--trust-store", trust],
        { cwd: directory },
      );
      const output = JSON.parse(stdoutText()) as {
        ok: boolean;
        reason: string;
        state: string;
        kind_known?: boolean;
      };
      expect(code, expected.id).toBe(expected.ok ? 0 : 1);
      expect(output.ok, expected.id).toBe(expected.ok);
      expect(output.reason, expected.id).toBe(expected.reason);
      expect(output.state, expected.id).toBe(expected.ok ? "verified" : "failed");
      if (expected.kindKnown !== undefined) {
        expect(output.kind_known, expected.id).toBe(expected.kindKnown);
      }
      if (expected.ok) expect(stdoutText()).not.toContain('"trust": "untrusted"');
    }
  });

  it("fails closed over stdin for both a valid unknown kind and malformed JSON", { timeout: CLI_SUBSET_TIMEOUT_MS }, async () => {
    const trust = await writeTrustStore();
    const unknown = caseById("kind_unregistered_signed");

    vi.spyOn(receiptStdin, "read").mockReturnValue(JSON.stringify(unknown.input));
    expect(
      await receiptSubcommand.run(["verify", "--in", "-", "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(0);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: true,
      reason: "ok",
      kind: "third.party.kind",
      kind_known: false,
    });

    stdout.mockClear();
    vi.spyOn(receiptStdin, "read").mockReturnValue('{"schema":"dirgha.receipt/v1"');
    expect(
      await receiptSubcommand.run(["verify", "--in", "-", "--trust-store", trust], {
        cwd: directory,
      }),
    ).toBe(1);
    expect(JSON.parse(stdoutText())).toMatchObject({
      ok: false,
      state: "failed",
      reason: "malformed_input",
    });
  });
});
