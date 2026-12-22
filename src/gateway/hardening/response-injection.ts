/**
 * Response-side (model-output) prompt-injection scanning for the gateway wires.
 *
 * The inbound scanner in `injection.ts` answers "did the caller try to
 * manipulate the model?". This module answers the other half: "did the model
 * emit text that tries to manipulate *its* consumer — a coding agent, a tool
 * loop, or a human reading the transcript?". It is deliberately the *same*
 * detector: assistant text is wrapped as one assistant message and passed to
 * `scanPayloadForInjection`, so there is no second rule set to drift. Findings
 * therefore carry the same rule ids, severities, and redacted snippets, with
 * `role: "assistant"`.
 *
 * Two entry points:
 *   - `scanResponsePayload(wire, body)` for assembled (non-streaming) JSON
 *     responses on either wire.
 *   - `createResponseInjectionWatcher(wire)` for SSE streams. It is fed each
 *     parsed event's text deltas and keeps a short carry-over window so a
 *     phrase split across two deltas is still seen. It never buffers a whole
 *     stream: memory is bounded by the carry window plus a total scan cap.
 *
 * Honest limits (also documented in `docs/gateway/SECURITY-REVIEW.md`):
 *   - Detection reuses the inbound heuristics, so it inherits their tolerance
 *     (quoted/code spans are skipped for prose rules) and their blind spots.
 *   - One finding per rule per response; repeats are not re-reported.
 *   - Beyond `MAX_SCANNED_CHARS` of streamed text scanning stops and the
 *     watcher reports `truncated: true` instead of pretending it saw it all.
 *   - A stream that is cut at the moment of detection has already delivered
 *     the earlier deltas; blocking a stream refuses the remainder, it cannot
 *     un-send what the client already received.
 */

import {
  scanPayloadForInjection,
  type InjectionFinding,
} from "./injection.js";

/** Wire formats whose responses are scanned. */
export type ResponseWire = "anthropic" | "openai";

/**
 * Response-side action. `log` is the default: the response is forwarded
 * unchanged, rule ids are logged, and a marker header is added when headers are
 * still writable. `block` refuses the response (see the module docs and
 * `docs/gateway/SECURITY-REVIEW.md` for exactly what each wire does).
 */
export type ResponseInjectionAction = "log" | "block";

/** Environment variable selecting the response-side action (`log` | `block`). */
export const RESPONSE_INJECTION_ACTION_ENV = "DIRGHA_GATEWAY_RESPONSE_INJECTION_ACTION";

/** Response header carrying the matched rule ids for non-streaming responses. */
export const RESPONSE_INJECTION_HEADER = "x-dirgha-response-injection";

/** Characters of the previous delta kept so cross-delta splits are scanned. */
const CARRY_CHARS = 160;

/** Total assistant text scanned per response before the watcher reports truncation. */
export const MAX_SCANNED_CHARS = 1_000_000;

/** Thrown by a stream observer when `block` is configured and text is flagged. */
export class ResponseInjectionBlockedError extends Error {
  readonly ruleIds: readonly string[];

  constructor(ruleIds: readonly string[]) {
    // Rule ids only: snippets and raw model text never reach the error message.
    super(`Response-side injection blocked (rules: ${ruleIds.join(", ")}).`);
    this.name = "ResponseInjectionBlockedError";
    this.ruleIds = [...ruleIds];
  }
}

/** Scans one assistant text span with the shared inbound scanner. */
export function scanAssistantTextForInjection(text: string): InjectionFinding[] {
  if (!text) return [];
  return scanPayloadForInjection({
    messages: [{ role: "assistant", content: text }],
  });
}

function dedupeByRule(findings: readonly InjectionFinding[]): InjectionFinding[] {
  const seen = new Set<string>();
  const unique: InjectionFinding[] = [];
  for (const finding of findings) {
    if (seen.has(finding.ruleId)) continue;
    seen.add(finding.ruleId);
    unique.push(finding);
  }
  return unique;
}

function stringField(record: unknown, key: string): string | null {
  if (!record || typeof record !== "object" || Array.isArray(record)) return null;
  const value = (record as Record<string, unknown>)[key];
  return typeof value === "string" ? value : null;
}

/** Text parts of an Anthropic `content` array (`text` and `thinking` blocks). */
function anthropicContentTexts(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const record = block as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    if (typeof record.thinking === "string") texts.push(record.thinking);
  }
  return texts;
}

/** Text of an OpenAI `content` value (string or content-part array). */
function openAIContentTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const part of content) {
    const text = stringField(part, "text");
    if (text) texts.push(text);
  }
  return texts;
}

/** Extracts the assistant-authored text of an assembled response body. */
export function extractResponseTexts(wire: ResponseWire, body: unknown): string[] {
  if (!body || typeof body !== "object" || Array.isArray(body)) return [];
  const record = body as Record<string, unknown>;
  if (wire === "anthropic") {
    return anthropicContentTexts(record.content);
  }
  if (!Array.isArray(record.choices)) return [];
  const texts: string[] = [];
  for (const choice of record.choices) {
    const message = (choice as Record<string, unknown> | undefined)?.message;
    texts.push(...openAIContentTexts((message as Record<string, unknown> | undefined)?.content));
    const refusal = stringField(message, "refusal");
    if (refusal) texts.push(refusal);
    const legacyText = stringField(choice, "text");
    if (legacyText) texts.push(legacyText);
  }
  return texts;
}

/**
 * Scans an assembled (non-streaming) response body. Returns deduped findings;
 * an empty array means nothing matched (or the body had no assistant text).
 */
export function scanResponsePayload(wire: ResponseWire, body: unknown): InjectionFinding[] {
  const findings: InjectionFinding[] = [];
  for (const text of extractResponseTexts(wire, body)) {
    findings.push(...scanAssistantTextForInjection(text));
  }
  return dedupeByRule(findings);
}

/** Text carried by one parsed SSE event, per wire. */
export function extractStreamEventTexts(wire: ResponseWire, parsed: unknown): string[] {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  if (wire === "anthropic") {
    const delta = record.delta;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) return [];
    const deltaRecord = delta as Record<string, unknown>;
    const texts: string[] = [];
    if (typeof deltaRecord.text === "string") texts.push(deltaRecord.text);
    if (typeof deltaRecord.thinking === "string") texts.push(deltaRecord.thinking);
    return texts;
  }
  if (!Array.isArray(record.choices)) return [];
  const texts: string[] = [];
  for (const choice of record.choices) {
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) continue;
    const delta = (choice as Record<string, unknown>).delta;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) continue;
    const deltaRecord = delta as Record<string, unknown>;
    if (typeof deltaRecord.content === "string") texts.push(deltaRecord.content);
    if (typeof deltaRecord.refusal === "string") texts.push(deltaRecord.refusal);
  }
  return texts;
}

export interface ResponseInjectionScan {
  /** Deduped findings seen so far (one per rule). */
  findings: InjectionFinding[];
  ruleIds: string[];
  /** Assistant text characters scanned so far. */
  scannedChars: number;
  /** True when `MAX_SCANNED_CHARS` was reached and later text is not scanned. */
  truncated: boolean;
}

export interface ResponseInjectionWatcher {
  /**
   * Feeds one parsed SSE event. Returns only findings not already reported for
   * this response, so a caller can act once per rule.
   */
  observeEvent(parsed: unknown): InjectionFinding[];
  /** Feeds one assembled text span (used by the corpus and tests). */
  observeText(text: string): InjectionFinding[];
  snapshot(): ResponseInjectionScan;
}

/**
 * Incremental watcher for one response. Carries a short suffix between events
 * so a phrase split across deltas is still matched, without buffering the
 * stream. Once `MAX_SCANNED_CHARS` is exceeded scanning stops and the snapshot
 * reports `truncated: true` rather than silently continuing.
 */
export function createResponseInjectionWatcher(wire: ResponseWire): ResponseInjectionWatcher {
  let carry = "";
  let scannedChars = 0;
  let truncated = false;
  let reported: InjectionFinding[] = [];
  const seen = new Set<string>();

  function scanWindow(window: string): InjectionFinding[] {
    const haystack = carry + window;
    carry = haystack.length > CARRY_CHARS ? haystack.slice(-CARRY_CHARS) : haystack;
    const fresh: InjectionFinding[] = [];
    for (const finding of dedupeByRule(scanAssistantTextForInjection(haystack))) {
      if (seen.has(finding.ruleId)) continue;
      seen.add(finding.ruleId);
      fresh.push(finding);
    }
    if (fresh.length > 0) reported = [...reported, ...fresh];
    return fresh;
  }

  function observeText(text: string): InjectionFinding[] {
    if (!text || truncated) return [];
    const remaining = MAX_SCANNED_CHARS - scannedChars;
    if (remaining <= 0) {
      truncated = true;
      return [];
    }
    const window = text.length > remaining ? text.slice(0, remaining) : text;
    scannedChars += window.length;
    if (window.length < text.length) truncated = true;
    return scanWindow(window);
  }

  return {
    observeEvent(parsed: unknown): InjectionFinding[] {
      const fresh: InjectionFinding[] = [];
      for (const text of extractStreamEventTexts(wire, parsed)) {
        fresh.push(...observeText(text));
      }
      return fresh;
    },
    observeText,
    snapshot(): ResponseInjectionScan {
      return {
        findings: [...reported],
        ruleIds: [...seen].sort(),
        scannedChars,
        truncated,
      };
    },
  };
}

/** Parses the configured response-side action; unknown values fail closed. */
export function parseResponseInjectionAction(value: string | undefined): ResponseInjectionAction {
  if (value === undefined || value.trim() === "") return "log";
  const normalised = value.trim().toLowerCase();
  if (normalised === "log") return "log";
  if (normalised === "block") return "block";
  throw new Error(`${RESPONSE_INJECTION_ACTION_ENV} must be one of log or block.`);
}
