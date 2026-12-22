/**
 * Deterministic malformed/adversarial corpus for the offline receipt verifier.
 *
 * Every case names the exact `ok`/`reason`/`format`/`state` the verifier must
 * return. Signatures are Ed25519 over fixed test-only seeds, so the committed
 * corpus (`src/receipts/vectors/malformed-v1.json`) is reproducible byte for
 * byte. The seeds are `Buffer.alloc(32, 0xNN)` literals used by the receipt
 * test suites; they are not secrets and never leave tests.
 *
 * Positive controls (expect.ok true) exist only to prove a boundary is *not*
 * rejected for the wrong reason: huge unicode payloads, control characters in
 * strings, duplicate JSON keys under a last-wins parser, `__proto__` as an own
 * payload key, unregistered kinds (signature-only by design) and the
 * summary-only legacy kinds.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import {
  canonicalizeJcs,
  encodeBase64,
  payloadSha256,
  signEd25519,
  toPrivateKeyObject,
  toPublicKeyObject,
  publicKeyRawBytes,
  sha256Hex,
  signReceipt,
  TrustStore,
  type CanonicalReceipt,
} from "../../index.js";
import { ALGORITHM_ED25519, CANONICAL_FIELDS, RECEIPT_SCHEMA } from "../../schema.js";

export interface MalformedExpectation {
  ok: boolean;
  reason: string;
  format: string;
  state: string;
}

export interface MalformedCase {
  id: string;
  group: string;
  /** Canonical kind the case exercises, when it names one. */
  kind?: string;
  input_type: "value" | "text";
  input: unknown;
  expect: MalformedExpectation;
  note?: string;
}

export interface MalformedCorpus {
  schema: string;
  note: string;
  trust_store: unknown;
  cases: MalformedCase[];
}

const CORPUS_SCHEMA = "dirgha.receipt-malformed-corpus/v1";
const SEED_ACTIVE = 0x11;
const SEED_REVOKED = 0x21;
const SEED_FOREIGN = 0x31;
const KEY_ACTIVE = "malformed-corpus-active";
const KEY_REVOKED = "malformed-corpus-revoked";
const KEY_UNKNOWN = "malformed-corpus-unknown";
const ISSUED_AT = "2026-12-22T00:00:00Z";

const activePublic = toPublicKeyObject(toPrivateKeyObject(Buffer.alloc(32, SEED_ACTIVE)));
const revokedPublic = toPublicKeyObject(toPrivateKeyObject(Buffer.alloc(32, SEED_REVOKED)));

function seedKey(seed: number) {
  return toPrivateKeyObject(Buffer.alloc(32, seed));
}

function trustStore(): TrustStore {
  const store = new TrustStore();
  store.addKey(KEY_ACTIVE, publicKeyRawBytes(activePublic));
  store.addKey(KEY_REVOKED, publicKeyRawBytes(revokedPublic));
  // Fixed revocation time keeps the committed trust store deterministic.
  store.revoke(KEY_REVOKED, { at: ISSUED_AT, reason: "malformed-corpus" });
  return store;
}

function nonceFor(id: string): string {
  return `nonce-${sha256Hex(id).slice(0, 32)}`;
}

/** Emit through the real emitter so valid cases stay byte-identical to production. */
function makeReceipt(
  id: string,
  payload: Record<string, unknown>,
  kind: string,
  seed: number = SEED_ACTIVE,
  keyId: string = KEY_ACTIVE,
): CanonicalReceipt {
  return signReceipt(payload, seedKey(seed), {
    keyId,
    kind,
    nonce: nonceFor(id),
    issuedAt: ISSUED_AT,
  });
}

/**
 * Hand-build an envelope so the corpus can carry shapes the emitter refuses
 * (invalid `kind` syntax, short nonce). Only used for adversarial cases.
 */
function handBuilt(
  id: string,
  payload: Record<string, unknown>,
  kind: string,
  overrides: { nonce?: string; issuedAt?: string; keyId?: string; seed?: number } = {},
): Record<string, unknown> {
  const unsigned = {
    schema: RECEIPT_SCHEMA,
    kind,
    key_id: overrides.keyId ?? KEY_ACTIVE,
    algorithm: ALGORITHM_ED25519,
    payload,
    payload_sha256: payloadSha256(payload),
    issued_at: overrides.issuedAt ?? ISSUED_AT,
    nonce: overrides.nonce ?? nonceFor(id),
  };
  const signature = encodeBase64(
    signEd25519(
      Buffer.from(canonicalizeJcs(unsigned), "utf8"),
      seedKey(overrides.seed ?? SEED_ACTIVE),
    ),
  );
  return { ...unsigned, signature };
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Payloads that carry each registered kind's own marker. */
export const KIND_PAYLOADS: Record<string, Record<string, unknown>> = {
  "guard.decision": {
    source_schema: "dirgha.guard.decision-log.v1",
    module: "dirgha-cli",
    verdict: "allow",
    requires_approval: false,
  },
  "guard.rule-approved": {
    source_schema: "dirgha.guard.rule-proposal.v1",
    event: "approved",
    proposal_id: "proposal-1",
    rule_id: "rule-a",
  },
  "guard.rule-applied": {
    source_schema: "dirgha.guard.rule-proposal.v1",
    event: "applied",
    proposal_id: "proposal-1",
    rule_id: "rule-a",
    applied: true,
  },
  "pay.spend.decision": {
    source_schema: "dirgha.pay.spend-receipt-payload/v1",
    module: "pay",
    intent_digest: `sha256:${"a".repeat(64)}`,
    amount: 2500,
    currency: "usd_cents",
    verdict: "allow",
  },
  "pay.spend.outcome": {
    source_schema: "dirgha.pay.spend-receipt-payload/v1",
    module: "pay",
    intent_digest: `sha256:${"a".repeat(64)}`,
    amount: 2500,
    outcome: "settled",
  },
  "heal.proposed": {
    source_schema: "dirgha.appsec.heal-proposal.v1",
    event: "proposed",
    proposal_id: "heal-1",
    finding_id: "finding-1",
  },
  "heal.applied": {
    source_schema: "dirgha.appsec.heal-proposal.v1",
    event: "applied",
    proposal_id: "heal-1",
    finding_id: "finding-1",
    applied: true,
  },
  "redteam.campaign": {
    schema: "dirgha.redteam.campaign-receipt/1",
    campaign_id: "campaign-1",
    stage: "recon",
    seq: 0,
  },
  "redteam.scope": {
    schema: "dirgha.redteam.scope/1",
    scope_id: "redteam-scope:1",
    targets: [{ kind: "loopback_url", origin: "http://127.0.0.1:8080" }],
  },
  "mail.send.decision": {
    source_schema: "dirgha.mail.send-receipt-payload/v1",
    module: "mail",
    recipient: "ops@example.test",
    subject: "Release notice",
    verdict: "allow",
  },
  "mail.send.outcome": {
    source_schema: "dirgha.mail.send-receipt-payload/v1",
    module: "mail",
    recipient: "ops@example.test",
    subject: "Release notice",
    outcome: "sent",
  },
};

/** Kinds whose registry entry requires the payload to carry a marker. */
export const BINDING_KINDS = Object.keys(KIND_PAYLOADS);

const FAIL = (reason: string, format = "canonical"): MalformedExpectation => ({
  ok: false,
  reason,
  format,
  state: "failed",
});

const OK = (format = "canonical"): MalformedExpectation => ({
  ok: true,
  reason: "ok",
  format,
  state: "verified",
});

export function buildMalformedCorpus(): MalformedCorpus {
  const cases: MalformedCase[] = [];
  const value = (
    id: string,
    group: string,
    input: unknown,
    expect: MalformedExpectation,
    extra: { kind?: string; note?: string } = {},
  ): void => {
    cases.push({ id, group, input_type: "value", input, expect, ...extra });
  };
  const text = (
    id: string,
    group: string,
    input: string,
    expect: MalformedExpectation,
    extra: { kind?: string; note?: string } = {},
  ): void => {
    cases.push({ id, group, input_type: "text", input, expect, ...extra });
  };

  const base = makeReceipt("base", KIND_PAYLOADS["guard.decision"]!, "guard.decision");

  // --- Raw text / non-record JSON -------------------------------------------
  const notAReceipt = (): MalformedExpectation => FAIL("unknown_format", "unknown");
  text("raw_empty_string", "raw-input", "", notAReceipt(), {
    note: "The CLI reports malformed_input before the verifier sees this.",
  });
  text("raw_whitespace_only", "raw-input", "   \n\t", notAReceipt());
  text("raw_truncated_json", "raw-input", '{"schema":"dirgha.receipt/v1"', notAReceipt());
  text("raw_non_json_text", "raw-input", "this is not a receipt", notAReceipt());
  text("raw_json_array", "raw-input", "[]", notAReceipt());
  text("raw_json_array_with_record", "raw-input", "[{}]", notAReceipt(), {
    note: "The CLI treats a top-level array as a list and reports no_records.",
  });
  text("raw_json_number", "raw-input", "42", notAReceipt());
  text("raw_json_null", "raw-input", "null", notAReceipt());
  text("raw_json_string", "raw-input", '"dirgha.receipt/v1"', notAReceipt());
  text("raw_json_boolean", "raw-input", "false", notAReceipt());
  value("value_empty_object", "raw-input", {}, notAReceipt());

  // --- Missing envelope members --------------------------------------------
  for (const field of CANONICAL_FIELDS) {
    const input = clone(base) as Record<string, unknown>;
    delete input[field];
    value(
      `envelope_missing_${field}`,
      "envelope-missing",
      input,
      field === "schema" ? FAIL("unknown_format", "unknown") : FAIL("malformed_receipt"),
    );
  }

  // --- Extra envelope members ----------------------------------------------
  value(
    "envelope_extra_public_key",
    "envelope-extra",
    { ...base, public_key: activePublic.export({ type: "spki", format: "der" }).toString("base64") },
    FAIL("unknown_format", "unknown"),
    { note: "An embedded public_key makes the shape ambiguous, so it is not canonical." },
  );
  value("envelope_extra_scheme", "envelope-extra", { ...base, scheme: "ed25519-v1" }, FAIL("unknown_format", "unknown"));
  value("envelope_extra_note", "envelope-extra", { ...base, note: "extra" }, FAIL("malformed_receipt"));
  value("envelope_extra_kind_duplicate_field", "envelope-extra", { ...base, kind_known: true }, FAIL("malformed_receipt"));

  // --- Schema and algorithm ------------------------------------------------
  value("schema_wrong_version", "envelope-schema", { ...base, schema: "dirgha.receipt/v2" }, FAIL("unsupported_schema", "unknown"));
  value("schema_null", "envelope-schema", { ...base, schema: null }, FAIL("unsupported_schema", "unknown"));
  value("algorithm_rsa", "envelope-schema", { ...base, algorithm: "RSA" }, FAIL("unsupported_algorithm"));
  value("algorithm_lowercase", "envelope-schema", { ...base, algorithm: "ed25519" }, FAIL("unsupported_algorithm"));

  // --- Payload binding ------------------------------------------------------
  value(
    "payload_tampered_after_signing",
    "payload-binding",
    { ...base, payload: { ...base.payload, verdict: "deny" } },
    FAIL("payload_hash_mismatch"),
    { kind: "guard.decision" },
  );
  value("payload_sha256_zeroed", "payload-binding", { ...base, payload_sha256: "0".repeat(64) }, FAIL("payload_hash_mismatch"));
  value("payload_sha256_uppercase", "payload-binding", { ...base, payload_sha256: base.payload_sha256.toUpperCase() }, FAIL("malformed_receipt"));
  value("payload_sha256_short", "payload-binding", { ...base, payload_sha256: base.payload_sha256.slice(0, 32) }, FAIL("malformed_receipt"));
  value("payload_is_array", "payload-binding", { ...base, payload: [] }, FAIL("malformed_receipt"));
  value("payload_is_null", "payload-binding", { ...base, payload: null }, FAIL("malformed_receipt"));

  const hugePayload = {
    source_schema: "dirgha.guard.decision-log.v1",
    heading: "Receipt \u2014 決済 \u05d0\u05d1\u05d2",
    body: "日本語テキスト".repeat(400),
    combining: "e\u0301".repeat(50),
    emoji: "\ud83d\udd10\ud83d\udee1\ufe0f".repeat(80),
    note: "h\u00e9llo w\u00f6rld",
  };
  value(
    "payload_huge_unicode_valid",
    "payload-binding",
    makeReceipt("payload_huge_unicode", hugePayload, "guard.decision"),
    OK(),
    { kind: "guard.decision", note: "~5 KiB unicode payload verifies without truncation." },
  );
  value(
    "payload_huge_unicode_tampered",
    "payload-binding",
    { ...makeReceipt("payload_huge_unicode_tamper", hugePayload, "guard.decision"), payload: { ...hugePayload, note: "tampered" } },
    FAIL("payload_hash_mismatch"),
  );
  const controlPayload = { text: "a\u0000b\u001fc\nd\te\\f" };
  value(
    "payload_control_characters_valid",
    "payload-binding",
    makeReceipt("payload_control", controlPayload, "decision"),
    OK(),
    { kind: "decision", note: "JCS escapes control characters; this must not be a failure." },
  );
  const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"action_id":"act-proto"}') as Record<string, unknown>;
  value(
    "payload_proto_key_valid",
    "payload-binding",
    makeReceipt("payload_proto", protoPayload, "decision"),
    OK(),
    { kind: "decision", note: "`__proto__` stays an own data key; no prototype pollution." },
  );

  // --- Signature encoding and bytes ----------------------------------------
  const flip = (text: string, index: number): string => {
    const char = text.charAt(index);
    return `${text.slice(0, index)}${char === "A" ? "B" : "A"}${text.slice(index + 1)}`;
  };
  value("signature_tampered_first_byte", "signature", { ...base, signature: flip(base.signature, 0) }, FAIL("signature_invalid"));
  value("signature_tampered_middle_byte", "signature", { ...base, signature: flip(base.signature, 40) }, FAIL("signature_invalid"));
  value(
    "signature_wrong_length_32",
    "signature",
    { ...base, signature: Buffer.alloc(32, 0x7f).toString("base64") },
    FAIL("signature_invalid"),
    { note: "43 base64 chars decode to 32 bytes, not 64." },
  );
  value("signature_hex_128", "signature", { ...base, signature: "0".repeat(128) }, FAIL("signature_invalid"), {
    note: "Hex text is base64-valid but decodes to 96 bytes.",
  });
  value("signature_non_base64", "signature", { ...base, signature: "!!!not-base64!!!" }, FAIL("signature_invalid"));
  value("signature_inner_whitespace", "signature", { ...base, signature: ` ${base.signature.slice(0, 40)} ${base.signature.slice(40)}` }, FAIL("signature_invalid"));
  value("signature_no_padding", "signature", { ...base, signature: base.signature.slice(0, -2) }, FAIL("signature_invalid"));
  value("signature_empty_string", "signature", { ...base, signature: "" }, FAIL("malformed_receipt"));
  value("signature_null", "signature", { ...base, signature: null }, FAIL("malformed_receipt"));
  value(
    "signature_from_foreign_key",
    "signature",
    makeReceipt("signature_foreign", base.payload, "guard.decision", SEED_FOREIGN, KEY_ACTIVE),
    FAIL("signature_invalid"),
    { kind: "guard.decision", note: "Payload hash is valid; the signature belongs to another key." },
  );

  // --- Key resolution -------------------------------------------------------
  value(
    "key_id_unknown",
    "keys",
    makeReceipt("key_unknown", base.payload, "guard.decision", SEED_ACTIVE, KEY_UNKNOWN),
    FAIL("unknown_key_id"),
  );
  value(
    "key_id_revoked",
    "keys",
    makeReceipt("key_revoked", base.payload, "guard.decision", SEED_REVOKED, KEY_REVOKED),
    FAIL("key_revoked"),
  );
  value("key_id_not_string", "keys", { ...base, key_id: 123 }, FAIL("malformed_receipt"));

  // --- Kind syntax and unknown kinds ---------------------------------------
  value(
    "kind_unregistered_signed",
    "kind",
    makeReceipt("kind_unknown", { custom: true }, "third.party.kind"),
    OK(),
    {
      kind: "third.party.kind",
      note: "Docs: unregistered kinds keep raw-envelope verification; the CLI reports kind_known=false.",
    },
  );
  for (const [id, kind] of [
    ["uppercase", "Bad.Kind"],
    ["space", "has space"],
    ["leading_digit", "9kind"],
    ["leading_dot", ".kind"],
  ] as const) {
    value(`kind_invalid_${id}`, "kind", handBuilt(`kind_${id}`, { custom: true }, kind), FAIL("malformed_receipt"), {
      kind,
      note: "Envelope violates the documented ^[a-z][a-z0-9._-]*$ pattern.",
    });
  }
  value("kind_empty_string", "kind", { ...base, kind: "" }, FAIL("malformed_receipt"));
  value(
    "nonce_short_permissive",
    "kind",
    handBuilt("nonce_short", { custom: true }, "decision", { nonce: "c" }),
    OK(),
    {
      kind: "decision",
      note: "Observed: verifyCanonical accepts a 1-char nonce while the emitter and docs require >=16. Recorded as remains, not a verified-good envelope.",
    },
  );
  value(
    "nonce_exactly_16_valid",
    "kind",
    handBuilt("nonce_16", { custom: true }, "decision", { nonce: "0123456789abcdef" }),
    OK(),
    { kind: "decision" },
  );
  value("issued_at_empty_string", "kind", handBuilt("issued_at_empty", { custom: true }, "decision", { issuedAt: "" }), FAIL("malformed_receipt"));

  // --- Kind/payload mismatch: every binding kind under another kind --------
  for (let index = 0; index < BINDING_KINDS.length; index += 1) {
    const sourceKind = BINDING_KINDS[index]!;
    const targetKind = BINDING_KINDS[(index + 1) % BINDING_KINDS.length]!;
    value(
      `kind_payload_mismatch_${sourceKind}_as_${targetKind}`,
      "kind-payload-mismatch",
      makeReceipt(`mismatch_${sourceKind}`, KIND_PAYLOADS[sourceKind]!, targetKind),
      FAIL("kind_payload_mismatch"),
      { kind: targetKind, note: `Valid ${sourceKind} payload signed under ${targetKind}.` },
    );
  }
  value(
    "kind_payload_mismatch_sentinel_as_guard",
    "kind-payload-mismatch",
    makeReceipt("mismatch_sentinel", { sentinel: true }, "guard.decision"),
    FAIL("kind_payload_mismatch"),
    { kind: "guard.decision" },
  );
  value(
    "kind_payload_mismatch_decision_as_outcome",
    "kind-payload-mismatch",
    makeReceipt("mismatch_pay_decision", KIND_PAYLOADS["pay.spend.decision"]!, "pay.spend.outcome"),
    FAIL("kind_payload_mismatch"),
    { kind: "pay.spend.outcome" },
  );

  // --- Summary-only kinds keep signature-only verification ----------------
  for (const kind of ["decision", "audit", "run-record"]) {
    value(
      `summary_only_${kind}_accepts_guard_payload`,
      "kind-summary-only",
      makeReceipt(`summary_${kind}`, KIND_PAYLOADS["guard.decision"]!, kind),
      OK(),
      { kind, note: "Summary-only legacy kind: signature-only by design, no marker binding." },
    );
  }
  value(
    "summary_only_head_pin_kind",
    "kind-summary-only",
    makeReceipt("summary_head", { count: 0, head: "GENESIS", issued_at: ISSUED_AT }, "guard.decision-log.head"),
    OK(),
    {
      kind: "guard.decision-log.head",
      note: "The CLI routes signed head pins through verifyGuardDecisionLogHead by schema; this case records the generic verifier's behaviour.",
    },
  );

  // --- Duplicate JSON keys (parser is last-wins) ---------------------------
  const baseJson = JSON.stringify(base);
  const hashNeedle = `"payload_sha256":"${base.payload_sha256}"`;
  const payloadNeedle = `"payload":${JSON.stringify(base.payload)}`;
  text(
    "duplicate_payload_sha256_last_correct",
    "duplicate-keys",
    baseJson.replace(hashNeedle, `${hashNeedle},${hashNeedle}`),
    OK(),
    { kind: "guard.decision", note: "JSON.parse keeps the last duplicate; both values are the correct digest." },
  );
  text(
    "duplicate_payload_sha256_last_tampered",
    "duplicate-keys",
    baseJson.replace(hashNeedle, `${hashNeedle},"payload_sha256":"${"0".repeat(64)}"`),
    FAIL("payload_hash_mismatch"),
    { note: "Last-wins means the tampered digest is the one verified." },
  );
  text(
    "duplicate_payload_last_tampered",
    "duplicate-keys",
    baseJson.replace(payloadNeedle, `${payloadNeedle},"payload":${JSON.stringify({ ...base.payload, tampered: true })}`),
    FAIL("payload_hash_mismatch"),
    { note: "Last-wins means the tampered payload is the one hashed." },
  );

  // --- Transport formatting -------------------------------------------------
  text("text_pretty_printed_valid", "transport", `${JSON.stringify(base, null, 2)}\n`, OK(), {
    kind: "guard.decision",
    note: "Whitespace is not signed; a pretty-printed receipt verifies.",
  });
  text(
    "text_leading_trailing_whitespace_valid",
    "transport",
    `\n\t ${JSON.stringify(base)} \r\n`,
    OK(),
    { kind: "guard.decision" },
  );

  return {
    schema: CORPUS_SCHEMA,
    note: "Deterministic malformed/adversarial corpus. Built by src/receipts/__tests__/support/malformed-corpus.ts from fixed test-only seeds; regenerate with DIRGHA_UPDATE_RECEIPT_CORPUS=1.",
    trust_store: trustStore().toDict(),
    cases,
  };
}

/** Stable serialization used by the committed corpus file. */
export function serializeMalformedCorpus(corpus: MalformedCorpus): string {
  return `${JSON.stringify(corpus, null, 2)}\n`;
}

export const MALFORMED_CORPUS_PATH = "src/receipts/vectors/malformed-v1.json";
