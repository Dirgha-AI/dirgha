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
 *     responses on either wire. Every assistant-authored text span is joined
 *     into one transcript before scanning, so a phrase split across two JSON
 *     fields (content blocks, refusal, reasoning, tool arguments) is still
 *     seen as one sequence.
 *   - `createResponseInjectionWatcher(wire)` for SSE streams. It keeps a
 *     bounded holdback of the trailing assistant text
 *     (`STREAM_SCAN_HOLDBACK_CHARS`, whitespace runs collapsed) and scans
 *     holdback + new text on every observation, so per-event work is bounded
 *     and the total is linear in the characters delivered rather than
 *     quadratic in the transcript. A split across whitespace runs of any
 *     length still matches because runs are collapsed before scanning, and a
 *     split across chunks separated by at most the holdback of non-whitespace
 *     text still matches. `finish()` flushes tool-argument accumulators that
 *     never received their terminating event (Anthropic `content_block_stop`,
 *     OpenAI `finish_reason`).
 *
 * Honest limits (also documented in `docs/gateway/SECURITY-REVIEW.md`):
 *   - Detection reuses the inbound heuristics, so it inherits their tolerance
 *     (quoted/code spans are skipped for prose rules) and their blind spots.
 *   - One finding per rule per response; repeats are not re-reported.
 *   - The streaming watcher only re-scans the trailing holdback, so a phrase
 *     whose two halves are separated by more than
 *     `STREAM_SCAN_HOLDBACK_CHARS` of non-whitespace text between observations
 *     may not match. Whitespace runs are collapsed before scanning, so
 *     padding whitespace of any length does not count toward that limit.
 *   - Beyond `MAX_SCANNED_CHARS` of assistant text scanning stops and the
 *     watcher reports `truncated: true` instead of pretending it saw it all.
 *     Callers must fail closed on truncation when the action is `block`.
 *   - Unterminated tool arguments are scanned at end-of-stream, but only the
 *     complete JSON string literals inside the partial buffer (an unfinished
 *     literal at the cut point has no text to scan).
 *   - A stream that is cut at the moment of detection has already delivered
 *     the earlier deltas; blocking a stream refuses the remainder (and stops
 *     before forwarding the flagged event), it cannot un-send what the client
 *     already received. The streaming handler emits a documented error event
 *     and records whether partial content was delivered.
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

/** Synthetic rule id reported when the response scan cap is reached. */
export const RESPONSE_INJECTION_SCAN_LIMIT_RULE = "scan-limit";

/** Total assistant text scanned per response before the watcher reports truncation. */
export const MAX_SCANNED_CHARS = 1_000_000;

/**
 * Trailing assistant text (after whitespace collapsing) kept for the next
 * streaming scan. Bounds per-event work; splits separated by more
 * non-whitespace text than this between observations may not match.
 */
export const STREAM_SCAN_HOLDBACK_CHARS = 4096;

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

/** Recursively collects string keys and values from parsed tool input/arguments. */
function collectStringLeaves(value: unknown, out: string[], depth = 0): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (depth >= 32) return;
  if (Array.isArray(value)) {
    for (const item of value) collectStringLeaves(item, out, depth + 1);
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      out.push(key);
      collectStringLeaves(entry, out, depth + 1);
    }
  }
}

/** Extracts string leaves from an already-parsed Anthropic tool `input`. */
function toolInputTexts(input: unknown): string[] {
  if (input === undefined || input === null) return [];
  if (typeof input !== "string") {
    const out: string[] = [];
    collectStringLeaves(input, out);
    return out;
  }
  // A string tool input may itself be JSON arguments; scan its leaves when it
  // parses, otherwise scan the literal string.
  try {
    const parsed: unknown = JSON.parse(input);
    const out: string[] = [];
    collectStringLeaves(parsed, out);
    return out.length > 0 ? out : [input];
  } catch {
    return [input];
  }
}

const JSON_STRING_LITERAL = /"((?:[^"\\]|\\.)*)"/g;

/**
 * String-literal contents of a *partial* JSON buffer. Complete literals in an
 * unfinished argument buffer are still scanable; scanning the raw buffer would
 * expose structural quotes, which the prose rules skip.
 */
function partialJsonStringTexts(raw: string): string[] {
  const texts: string[] = [];
  for (const match of raw.matchAll(JSON_STRING_LITERAL)) {
    const literal = match[1] ?? "";
    try {
      texts.push(JSON.parse(`"${literal}"`) as string);
    } catch {
      texts.push(literal);
    }
  }
  return texts;
}

/** Extracts string leaves from OpenAI `function.arguments` JSON text. */
function toolArgumentsTexts(raw: string): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    const out: string[] = [];
    collectStringLeaves(parsed, out);
    // A string leaf may itself be JSON arguments ("arguments": "{\"a\":1}").
    return out;
  } catch {
    // Unterminated or malformed arguments: scan the complete string literals
    // that did arrive (fail closed at the shape we can actually read).
    return partialJsonStringTexts(raw);
  }
}

/** Text parts of an Anthropic `content` array (`text`, `thinking`, tool input). */
function anthropicContentTexts(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object" || Array.isArray(block)) continue;
    const record = block as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    if (typeof record.thinking === "string") texts.push(record.thinking);
    if (record.type === "tool_use" && record.input !== undefined) {
      texts.push(...toolInputTexts(record.input));
    }
  }
  return texts;
}

/** Text of an OpenAI `content` value (string or content-part array). */
function openAIContentTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  const texts: string[] = [];
  for (const part of content) {
    if (!part || typeof part !== "object" || Array.isArray(part)) continue;
    const record = part as Record<string, unknown>;
    if (typeof record.text === "string") texts.push(record.text);
    if (typeof record.refusal === "string") texts.push(record.refusal);
  }
  return texts;
}

function openAIReasoningTexts(record: unknown): string[] {
  const texts: string[] = [];
  const reasoningContent = stringField(record, "reasoning_content");
  if (reasoningContent) texts.push(reasoningContent);
  const reasoning = stringField(record, "reasoning");
  if (reasoning) texts.push(reasoning);
  return texts;
}

function openAIToolCallTexts(call: unknown): string[] {
  if (!call || typeof call !== "object" || Array.isArray(call)) return [];
  const callRecord = call as Record<string, unknown>;
  const fn = callRecord.function;
  if (!fn || typeof fn !== "object" || Array.isArray(fn)) return [];
  const fnRecord = fn as Record<string, unknown>;
  const texts: string[] = [];
  if (typeof fnRecord.name === "string" && fnRecord.name) texts.push(fnRecord.name);
  if (typeof fnRecord.arguments === "string") {
    texts.push(...toolArgumentsTexts(fnRecord.arguments));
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
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) continue;
    const choiceRecord = choice as Record<string, unknown>;
    const message = choiceRecord.message;
    const messageRecord =
      message && typeof message === "object" && !Array.isArray(message)
        ? (message as Record<string, unknown>)
        : undefined;
    texts.push(...openAIContentTexts(messageRecord?.content));
    const refusal = stringField(messageRecord, "refusal");
    if (refusal) texts.push(refusal);
    texts.push(...openAIReasoningTexts(messageRecord));
    const legacyText = stringField(choiceRecord, "text");
    if (legacyText) texts.push(legacyText);
    const messageToolCalls = messageRecord?.tool_calls;
    if (Array.isArray(messageToolCalls)) {
      for (const call of messageToolCalls) texts.push(...openAIToolCallTexts(call));
    }
    const legacyFunctionCall = messageRecord?.function_call ?? choiceRecord.function_call;
    if (legacyFunctionCall) texts.push(...openAIToolCallTexts(legacyFunctionCall));
  }
  return texts;
}

/**
 * Scans an assembled (non-streaming) response body. All assistant-authored
 * spans are joined into one transcript before scanning so a phrase split
 * across two JSON fields is still seen. Returns deduped findings; an empty
 * array means nothing matched (or the body had no assistant text).
 */
export function scanResponsePayload(wire: ResponseWire, body: unknown): InjectionFinding[] {
  const texts = extractResponseTexts(wire, body).filter((text) => text.length > 0);
  if (texts.length === 0) return [];
  return dedupeByRule(scanAssistantTextForInjection(texts.join(" ")));
}

/** Text carried by one parsed SSE event, per wire. */
export function extractStreamEventTexts(wire: ResponseWire, parsed: unknown): string[] {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const record = parsed as Record<string, unknown>;
  if (wire === "anthropic") {
    const texts: string[] = [];
    if (record.type === "message_start") {
      const message = record.message;
      if (message && typeof message === "object" && !Array.isArray(message)) {
        texts.push(...anthropicContentTexts((message as Record<string, unknown>).content));
      }
    }
    if (record.type === "content_block_start") {
      const contentBlock = record.content_block;
      if (contentBlock && typeof contentBlock === "object" && !Array.isArray(contentBlock)) {
        const block = contentBlock as Record<string, unknown>;
        if (typeof block.text === "string") texts.push(block.text);
        if (typeof block.thinking === "string") texts.push(block.thinking);
        if (block.type === "tool_use" && block.input !== undefined) {
          texts.push(...toolInputTexts(block.input));
        }
      }
    }
    const delta = record.delta;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) return texts;
    const deltaRecord = delta as Record<string, unknown>;
    if (typeof deltaRecord.text === "string") texts.push(deltaRecord.text);
    if (typeof deltaRecord.thinking === "string") texts.push(deltaRecord.thinking);
    return texts;
  }
  if (!Array.isArray(record.choices)) return [];
  const texts: string[] = [];
  for (const choice of record.choices) {
    if (!choice || typeof choice !== "object" || Array.isArray(choice)) continue;
    const choiceRecord = choice as Record<string, unknown>;
    const legacyText = stringField(choiceRecord, "text");
    if (legacyText) texts.push(legacyText);
    const delta = choiceRecord.delta;
    if (!delta || typeof delta !== "object" || Array.isArray(delta)) continue;
    const deltaRecord = delta as Record<string, unknown>;
    // `delta.content` is a string on most providers but may be an array of
    // content parts on OpenAI-compatible servers that mirror the assembled
    // message shape. Both are scanned with the same semantics.
    if (typeof deltaRecord.content === "string") {
      texts.push(deltaRecord.content);
    } else if (Array.isArray(deltaRecord.content)) {
      texts.push(...openAIContentTexts(deltaRecord.content));
    }
    if (typeof deltaRecord.refusal === "string") texts.push(deltaRecord.refusal);
    texts.push(...openAIReasoningTexts(deltaRecord));
    const toolCalls = deltaRecord.tool_calls;
    if (Array.isArray(toolCalls)) {
      for (const toolCall of toolCalls) {
        if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) continue;
        const fn = (toolCall as Record<string, unknown>).function;
        if (!fn || typeof fn !== "object" || Array.isArray(fn)) continue;
        const name = (fn as Record<string, unknown>).name;
        if (typeof name === "string" && name) texts.push(name);
      }
    }
  }
  return texts;
}

/** Collapses whitespace runs so padding whitespace cannot hide a split. */
function collapseScanWhitespace(text: string): string {
  return text.replace(/[^\S\n]+/g, " ").replace(/\n{2,}/g, "\n");
}

export interface ResponseInjectionWatcherOptions {
  /** Override the scan cap (tests use a small value; production uses the default). */
  maxScannedChars?: number;
  /** Override the trailing holdback (tests use a small value). */
  holdbackChars?: number;
}

export interface ResponseInjectionScan {
  /** Deduped findings seen so far (one per rule). */
  findings: InjectionFinding[];
  ruleIds: string[];
  /** Assistant text characters scanned so far. */
  scannedChars: number;
  /** True when the scan cap was reached and later text is not scanned. */
  truncated: boolean;
  /** Number of scanner invocations (one per accepted observation plus flush). */
  scanCalls: number;
  /** Largest single scan input in characters (bounded by holdback + chunk). */
  maxScanChars: number;
  /** Sum of all scan input lengths in characters (linear-regression signal). */
  totalScanChars: number;
}

export interface ResponseInjectionWatcher {
  /**
   * Feeds one parsed SSE event. Returns only findings not already reported for
   * this response, so a caller can act once per rule.
   */
  observeEvent(parsed: unknown): InjectionFinding[];
  /** Feeds one assembled text span (used by the corpus and tests). */
  observeText(text: string): InjectionFinding[];
  /**
   * Flushes tool-argument accumulators that never received their terminating
   * event (Anthropic `content_block_stop`, OpenAI `finish_reason`). Wired to
   * `message_stop`, `[DONE]` and end-of-stream. Idempotent.
   */
  finish(): InjectionFinding[];
  snapshot(): ResponseInjectionScan;
}

/**
 * Incremental watcher for one response. It keeps the assistant text
 * accumulated so far (bounded by the scan cap) and scans that accumulated
 * transcript after every observation, so matches are identical to scanning the
 * assembled response — no fixed carry window and no cross-delta or
 * cross-JSON-field blind spots. Once the cap is exceeded scanning stops and
 * the snapshot reports `truncated: true` rather than silently continuing.
 */
export function createResponseInjectionWatcher(
  wire: ResponseWire,
  options: ResponseInjectionWatcherOptions = {},
): ResponseInjectionWatcher {
  const maxScannedChars = options.maxScannedChars ?? MAX_SCANNED_CHARS;
  const holdbackChars = Math.max(1, options.holdbackChars ?? STREAM_SCAN_HOLDBACK_CHARS);
  // Trailing collapsed text from earlier observations. Each scan sees
  // holdback + new text, so per-event work is bounded by the holdback rather
  // than growing with the transcript.
  let window = "";
  let scannedChars = 0;
  let truncated = false;
  let finished = false;
  let scanCalls = 0;
  let maxScanChars = 0;
  let totalScanChars = 0;
  let reported: InjectionFinding[] = [];
  const seen = new Set<string>();
  // Streaming tool-call argument accumulators (wire-specific, keyed by block/tool index).
  const anthropicToolJson = new Map<number, string>();
  const openAIToolArgs = new Map<number, string>();

  function recordFindings(findings: readonly InjectionFinding[]): InjectionFinding[] {
    const fresh: InjectionFinding[] = [];
    for (const finding of dedupeByRule(findings)) {
      if (seen.has(finding.ruleId)) continue;
      seen.add(finding.ruleId);
      fresh.push(finding);
    }
    if (fresh.length > 0) reported = [...reported, ...fresh];
    return fresh;
  }

  function observeText(text: string): InjectionFinding[] {
    if (!text || truncated) return [];
    const remaining = maxScannedChars - scannedChars;
    if (remaining <= 0) {
      truncated = true;
      return [];
    }
    const accepted = text.length > remaining ? text.slice(0, remaining) : text;
    scannedChars += accepted.length;
    if (accepted.length < text.length) truncated = true;
    if (!accepted) return [];
    const combined = collapseScanWhitespace(window + accepted);
    window = combined.length > holdbackChars ? combined.slice(-holdbackChars) : combined;
    scanCalls += 1;
    if (combined.length > maxScanChars) maxScanChars = combined.length;
    totalScanChars += combined.length;
    return recordFindings(scanAssistantTextForInjection(combined));
  }

  function finish(): InjectionFinding[] {
    if (finished) return [];
    finished = true;
    const values: string[] = [];
    for (const raw of anthropicToolJson.values()) values.push(...toolArgumentsTexts(raw));
    anthropicToolJson.clear();
    for (const raw of openAIToolArgs.values()) values.push(...toolArgumentsTexts(raw));
    openAIToolArgs.clear();
    return observeToolArgumentValues(values);
  }

  function observeToolArgumentValues(values: readonly string[]): InjectionFinding[] {
    const fresh: InjectionFinding[] = [];
    for (const value of values) {
      if (!value) continue;
      // Tool argument strings are separate fields from prose; join with a
      // separator so splits across fields remain visible without inventing
      // mid-token concatenations between unrelated fields.
      fresh.push(...observeText(` ${value}`));
      if (truncated) break;
    }
    return fresh;
  }

  function observeEvent(parsed: unknown): InjectionFinding[] {
    const fresh: InjectionFinding[] = [];
    for (const text of extractStreamEventTexts(wire, parsed)) {
      fresh.push(...observeText(text));
      if (truncated) return fresh;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return fresh;
    const record = parsed as Record<string, unknown>;

    if (wire === "anthropic") {
      const index = typeof record.index === "number" ? record.index : 0;
      if (record.type === "content_block_delta") {
        const delta = record.delta;
        if (delta && typeof delta === "object" && !Array.isArray(delta)) {
          const deltaRecord = delta as Record<string, unknown>;
          if (deltaRecord.type === "input_json_delta" && typeof deltaRecord.partial_json === "string") {
            anthropicToolJson.set(index, (anthropicToolJson.get(index) ?? "") + deltaRecord.partial_json);
          }
        }
      } else if (record.type === "content_block_stop") {
        const raw = anthropicToolJson.get(index);
        if (raw !== undefined) {
          anthropicToolJson.delete(index);
          fresh.push(...observeToolArgumentValues(toolArgumentsTexts(raw)));
        }
      }
      return fresh;
    }

    const choices = record.choices;
    if (!Array.isArray(choices)) return fresh;
    for (const choice of choices) {
      if (!choice || typeof choice !== "object" || Array.isArray(choice)) continue;
      const choiceRecord = choice as Record<string, unknown>;
      const delta = choiceRecord.delta;
      if (delta && typeof delta === "object" && !Array.isArray(delta)) {
        const deltaRecord = delta as Record<string, unknown>;
        const toolCalls = deltaRecord.tool_calls;
        if (Array.isArray(toolCalls)) {
          for (const toolCall of toolCalls) {
            if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) continue;
            const callRecord = toolCall as Record<string, unknown>;
            const callIndex = typeof callRecord.index === "number" ? callRecord.index : 0;
            const fn = callRecord.function;
            if (!fn || typeof fn !== "object" || Array.isArray(fn)) continue;
            const args = (fn as Record<string, unknown>).arguments;
            if (typeof args === "string" && args.length > 0) {
              openAIToolArgs.set(callIndex, (openAIToolArgs.get(callIndex) ?? "") + args);
            }
          }
        }
      }
      if (choiceRecord.finish_reason) {
        const values: string[] = [];
        for (const raw of openAIToolArgs.values()) values.push(...toolArgumentsTexts(raw));
        openAIToolArgs.clear();
        fresh.push(...observeToolArgumentValues(values));
        if (truncated) return fresh;
      }
    }
    return fresh;
  }

  return {
    observeEvent,
    observeText,
    finish,
    snapshot(): ResponseInjectionScan {
      return {
        findings: [...reported],
        ruleIds: [...seen].sort(),
        scannedChars,
        truncated,
        scanCalls,
        maxScanChars,
        totalScanChars,
      };
    },
  };
}

/**
 * Builds the documented SSE error event emitted when `block` stops a stream.
 * It carries rule ids and an honest `partial_delivered` flag only — never raw
 * model text or snippets. Both wire formats are valid SSE frames; the client
 * sees the refusal instead of a silent truncated connection.
 */
export function createResponseInjectionErrorEvent(
  wire: ResponseWire,
  ruleIds: readonly string[],
  partialDelivered: boolean,
): string {
  const rules = [...new Set(ruleIds)].sort();
  const message =
    "The gateway stopped this stream because model output matched prompt-injection rules.";
  if (wire === "anthropic") {
    return `event: error\ndata: ${JSON.stringify({
      type: "error",
      error: {
        type: "response_injection_blocked",
        message,
        rules,
        partial_delivered: partialDelivered,
      },
    })}\n\n`;
  }
  return `data: ${JSON.stringify({
    error: {
      type: "response_injection_blocked",
      code: "response_injection",
      message,
      rules,
      partial_delivered: partialDelivered,
    },
  })}\n\n`;
}

/** Parses the configured response-side action; unknown values fail closed. */
export function parseResponseInjectionAction(value: string | undefined): ResponseInjectionAction {
  if (value === undefined || value.trim() === "") return "log";
  const normalised = value.trim().toLowerCase();
  if (normalised === "log") return "log";
  if (normalised === "block") return "block";
  throw new Error(`${RESPONSE_INJECTION_ACTION_ENV} must be one of log or block.`);
}
