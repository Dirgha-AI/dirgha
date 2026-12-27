/**
 * Assistant output-anomaly guard.
 *
 * Treats malformed model output as a recoverable transport condition rather
 * than letting one bad turn poison history or the tool loop. The pipeline is
 * a ladder:
 *
 *   1. Sanitise text only (orphaned think-closing tags, encoding damage,
 *      pathological blank-line runs). Tool calls and thinking are untouched.
 *   2. Rebuild complete literal tool-call frames deterministically into real
 *      structured tool calls. Text before the frame is preserved as content.
 *      Unknown tool names are still rebuilt so the normal unknown-tool error
 *      teaches the model. A rebuild does not spend retry budget.
 *   3. Retry only recoverable classes with bounded per-turn budgets: tool-like
 *      leakage that did not parse, premature action stops, think-only empty
 *      output, repeated lines/reasoning, repeated character/unit runs, heavy
 *      encoding damage, and length truncation.
 *   4. Resolve length truncation by continuation, not blind resampling: keep
 *      the truncated assistant message and append a direct resume instruction.
 *      A thinking-only truncation drops the runaway reasoning and asks for a
 *      visible result; after the budget is spent a final thinking-off attempt
 *      is requested. Truncated tool calls are never retried here — the loop
 *      fails them back to the model so it can re-emit complete arguments.
 *   5. Fall back explicitly: a repeated anomaly fingerprint or an exhausted
 *      budget strips bare literal frames in place, and a thinking-only empty
 *      response commits a "(no content)" placeholder rather than an empty
 *      message.
 *
 * Every decision carries a tag and fingerprint so the agent loop can emit a
 * receipted `output_anomaly` event and audit entry. Observe-only mode
 * (`DIRGHA_OUTPUT_GUARD_OBSERVE=1`) records hits without retrying or
 * sanitising.
 */

import type {
  ContentPart,
  Message,
  StopReason,
  TextPart,
  ThinkingPart,
  ToolUsePart,
} from "./types.js";

export type OutputGuardTag =
  | "accept"
  | "toollike-rebuild"
  | "toollike-guided"
  | "toollike-stripped"
  | "toollike-similar-stripped"
  | "think-only-guided"
  | "think-only-silent"
  | "think-only-placeholder"
  | "premature-guided"
  | "premature-exhausted"
  | "encoding-heavy-guided"
  | "encoding-heavy-exhausted"
  | "unit-run-silent"
  | "unit-run-exhausted"
  | "reason-r2-silent"
  | "reason-r2-exhausted"
  | "length-resume"
  | "length-thinking-only"
  | "length-thinking-off"
  | "length-exhausted"
  | "length-exhausted-placeholder"
  | "repeat-char-guided"
  | "repeat-char-exhausted"
  | "massive-rep-guided"
  | "line-r2-silent"
  | "line-r2-exhausted";

export interface OutputGuardDecision {
  /** True when the loop should discard this attempt and re-sample. */
  retry: boolean;
  /** Message to commit (accepted) or replay locally for a guided retry. */
  message?: Message;
  /** Guided-retry instruction appended after the discarded assistant message. */
  retryHint?: string;
  /** Keep the truncated assistant (including thinking) for a length resume. */
  keepThinking?: boolean;
  /** Disable reasoning for this one re-sample request. */
  thinkingOff?: boolean;
  /** Classification tag for telemetry and audit. */
  tag: OutputGuardTag;
  /** True when sanitisation changed the text. */
  sanitized: boolean;
  /** Fingerprint of the anomaly text (for repeat detection and logging). */
  fingerprint?: string;
}

export interface OutputGuardContext {
  /** Stop reason of the provider turn (Dirgha StopReason vocabulary). */
  stopReason: StopReason;
  /** Durable history length; constant across retries within one turn. */
  messageLength?: number;
  /** Turn index for correlation. */
  turnIndex?: number;
}

export interface OutputGuardBudgets {
  silent: number;
  toollike: number;
  premature: number;
  repetition: number;
  length: number;
  thinkingOnly: number;
  lengthThinkingOff: number;
}

export interface OutputGuardOptions {
  budgets?: Partial<OutputGuardBudgets>;
  /** Observe-only: classify and report, never retry or sanitise. */
  observe?: boolean;
}

export type OutputGuardHandler = (
  message: Message,
  ctx: OutputGuardContext,
) => OutputGuardDecision;

// ── Literal tool-call frame parsing ─────────────────────────────────────────

const LT = String.fromCharCode(60);
const GT = String.fromCharCode(62);
const OPEN = `${LT}tool_call${GT}`;
const CLOSE = `${LT}/tool_call${GT}`;
const KEY_OPEN = `${LT}arg_key${GT}`;
const KEY_CLOSE = `${LT}/arg_key${GT}`;
const VAL_OPEN = `${LT}arg_value${GT}`;
const VAL_CLOSE = `${LT}/arg_value${GT}`;
const NAME_RE = /^\s*([A-Za-z_][A-Za-z0-9_.]*)/;

export interface ParsedLiteralToolCall {
  name: string;
  args: Record<string, unknown>;
  complete: boolean;
}

export interface LiteralToolCallParseResult {
  /** Plain text left after stripping every frame (text before a frame is kept). */
  remainder: string;
  calls: ParsedLiteralToolCall[];
}

function skipWs(text: string, pos: number): number {
  while (pos < text.length && /\s/.test(text[pos] as string)) pos++;
  return pos;
}

function parseValueToArgument(raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed.length > 0 && (trimmed[0] === "{" || trimmed[0] === "[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      // Keep the raw string; schema validation can report the mismatch.
    }
  }
  return raw;
}

function parseFrameBody(body: string): ParsedLiteralToolCall {
  const nameMatch = NAME_RE.exec(body);
  if (!nameMatch) {
    return { name: "", args: {}, complete: false };
  }
  const name = nameMatch[1] as string;
  const args: Record<string, unknown> = {};
  let cursor = skipWs(body, nameMatch[0].length);
  for (;;) {
    if (!body.startsWith(KEY_OPEN, cursor)) break;
    const keyStart = skipWs(body, cursor + KEY_OPEN.length);
    const keyEnd = body.indexOf(KEY_CLOSE, keyStart);
    if (keyEnd === -1) return { name, args, complete: false };
    const key = body.slice(keyStart, keyEnd).trim();
    if (!key) return { name, args, complete: false };
    cursor = skipWs(body, keyEnd + KEY_CLOSE.length);
    if (!body.startsWith(VAL_OPEN, cursor)) return { name, args, complete: false };
    const valStart = cursor + VAL_OPEN.length;
    const valueClose = body.indexOf(VAL_CLOSE, valStart);
    const nextKey = body.indexOf(KEY_OPEN, valStart);
    let valueEnd: number;
    let nextCursor: number;
    let valueClosed: boolean;
    if (valueClose !== -1 && (nextKey === -1 || valueClose < nextKey)) {
      valueEnd = valueClose;
      nextCursor = skipWs(body, valueClose + VAL_CLOSE.length);
      valueClosed = true;
    } else if (nextKey !== -1) {
      valueEnd = nextKey;
      nextCursor = nextKey;
      valueClosed = false;
    } else {
      valueEnd = body.length;
      nextCursor = body.length;
      valueClosed = false;
    }
    args[key] = parseValueToArgument(body.slice(valStart, valueEnd));
    cursor = nextCursor;
    if (!valueClosed) return { name, args, complete: false };
  }
  const tail = body.slice(cursor).trim();
  return { name, args, complete: tail.length === 0 };
}

/** Parse every literal tool-call frame in a text block. */
export function parseLiteralToolCalls(text: string): LiteralToolCallParseResult {
  if (!text) return { remainder: "", calls: [] };
  const calls: ParsedLiteralToolCall[] = [];
  const remainderParts: string[] = [];
  let pos = 0;
  for (;;) {
    const open = text.indexOf(OPEN, pos);
    if (open === -1) {
      remainderParts.push(text.slice(pos));
      break;
    }
    remainderParts.push(text.slice(pos, open));
    const close = text.indexOf(CLOSE, open + OPEN.length);
    if (close === -1) {
      calls.push({ name: "", args: {}, complete: false });
      break;
    }
    calls.push(parseFrameBody(text.slice(open + OPEN.length, close)));
    pos = close + CLOSE.length;
  }
  const remainder = remainderParts
    .map((p) => p.trim())
    .filter((p) => p.length > 0)
    .join("\n");
  return { remainder, calls };
}

/** Strip every literal tool-call frame; returns the input unchanged when none exist. */
export function stripLiteralToolCallFrameworks(text: string): string {
  if (!text) return text;
  return parseLiteralToolCalls(text).remainder;
}

export function hasLiteralToolCallFramework(text: string): boolean {
  return !!text && text.indexOf(OPEN) !== -1;
}

// ── Message helpers (text only; tool calls and thinking untouched) ──────────

function partsOf(msg: Message): ContentPart[] {
  if (typeof msg.content === "string") {
    return msg.content.length > 0 ? [{ type: "text", text: msg.content }] : [];
  }
  return msg.content;
}

export function outputGuardText(msg: Message): string {
  return partsOf(msg)
    .filter((p): p is TextPart => p.type === "text")
    .map((p) => p.text)
    .join("");
}

function reasoningText(msg: Message): string {
  return partsOf(msg)
    .filter((p): p is ThinkingPart => p.type === "thinking")
    .map((p) => p.text)
    .join("");
}

function hasToolCall(msg: Message): boolean {
  return partsOf(msg).some((p) => p.type === "tool_use");
}

function surfacesText(msg: Message): string {
  const text = outputGuardText(msg);
  const reasoning = reasoningText(msg);
  return reasoning ? `${text}\n${reasoning}` : text;
}

// ── Sanitisation ────────────────────────────────────────────────────────────

const TO = `${LT}think${GT}`;
const TC = `${LT}/think${GT}`;

/** Strip orphaned think-closing tags while keeping properly paired ones. */
export function stripOrphanThinkClose(text: string): string {
  let depth = 0;
  let result = "";
  let i = 0;
  while (i < text.length) {
    const open = text.indexOf(TO, i);
    const close = text.indexOf(TC, i);
    if (open === -1 && close === -1) {
      result += text.slice(i);
      break;
    }
    if (open !== -1 && (close === -1 || open < close)) {
      result += text.slice(i, open) + TO;
      depth++;
      i = open + TO.length;
    } else {
      result += text.slice(i, close);
      if (depth > 0) {
        depth--;
        result += TC;
      }
      i = close + TC.length;
    }
  }
  return result;
}

const BAD_CHAR_RE = /\uFFFD|\x00|\u00C3[\s\S]|\u00C2[\s\S]|\u00E2\u20AC|\u00F0[\s\S]|\u00EF\u00BF\u00BD/g;

function stripBadChars(text: string): string {
  return text.replace(BAD_CHAR_RE, "");
}

function countBadChars(text: string): number {
  return (text.match(BAD_CHAR_RE) ?? []).length;
}

/**
 * Sanitise assistant text: strip orphaned think-closing tags and encoding
 * damage, collapse runs of 7+ newlines to one. Runs of 6 or fewer are normal
 * markdown spacing and are left alone.
 */
export function sanitizeOutputText(text: string): string {
  return stripBadChars(stripOrphanThinkClose(text)).replace(/\n{7,}/g, "\n");
}

export function sanitizeOutputMessage(msg: Message): Message {
  if (typeof msg.content === "string") {
    return { ...msg, content: sanitizeOutputText(msg.content) };
  }
  return {
    ...msg,
    content: msg.content.map((part) =>
      part.type === "text" ? { ...part, text: sanitizeOutputText(part.text) } : part,
    ),
  };
}

function withSingleText(msg: Message, text: string): Message {
  const parts = partsOf(msg);
  let placed = false;
  const content: ContentPart[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (!placed) {
        content.push({ ...part, text });
        placed = true;
      }
    } else {
      content.push(part);
    }
  }
  if (!placed && text.length > 0) content.push({ type: "text", text });
  return { ...msg, content };
}

function withNoContentPlaceholder(msg: Message): Message {
  return { ...msg, content: [...partsOf(msg), { type: "text", text: "(no content)" }] };
}

export function stripThinking(msg: Message): Message {
  return { ...msg, content: partsOf(msg).filter((p) => p.type !== "thinking") };
}

export function keepThinkingAssistant(msg: Message): Message {
  const hasContent = partsOf(msg).some(
    (p) =>
      p.type === "tool_use" ||
      (p.type === "text" && p.text.trim().length > 0) ||
      (p.type === "thinking" && p.text.trim().length > 0),
  );
  return hasContent
    ? msg
    : { ...msg, content: [{ type: "text", text: "[response truncated at the output token limit]" }] };
}

/** Prepend the visible text of discarded truncated attempts to the continuation. */
export function mergeResumedAssistant(discarded: Message[], base: Message): Message {
  if (discarded.length === 0) return base;
  const heads: ContentPart[] = [];
  for (const attempt of discarded) {
    for (const part of partsOf(attempt)) {
      if (part.type === "text" && part.text.trim().length > 0) heads.push(part);
    }
  }
  return heads.length > 0 ? { ...base, content: [...heads, ...partsOf(base)] } : base;
}

// ── Repetition and degeneration detection ───────────────────────────────────

function maxLineRepetition(text: string): number {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  return Math.max(...counts.values());
}

/**
 * Largest share of the text occupied by any repeated line (line length ×
 * count / text length). Uses the largest ratio rather than the most frequent
 * line so a short slogan cannot mask a long repeated paragraph.
 */
function repeatedLineRatio(text: string): number {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0 || text.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const line of lines) counts.set(line, (counts.get(line) ?? 0) + 1);
  let maxRatio = 0;
  for (const [line, count] of counts) {
    if (count < 2) continue;
    const ratio = (line.length * count) / text.length;
    if (ratio > maxRatio) maxRatio = ratio;
  }
  return maxRatio;
}

const TOOLLIKE_BRACKET_RE = /\[Tool call:\s*[a-zA-Z]/i;
const TOOLLIKE_XML_RE = new RegExp(`${LT}\\/?tool_call\\b`, "i");
const JSON_COMMANDS_RE = /["'](?:commands?|keystrokes)["']\s*:\s*["'[{]/i;
const JSON_PLAN_OPEN_RE = /^\s*[{[]/;

function detectToolCallLike(text: string, thinking?: string): boolean {
  const surface = thinking ? `${text}\n${thinking}` : text;
  if (!surface) return false;
  if (TOOLLIKE_BRACKET_RE.test(surface) || TOOLLIKE_XML_RE.test(surface)) return true;
  return JSON_COMMANDS_RE.test(text) && JSON_PLAN_OPEN_RE.test(text);
}

const PREMATURE_MIN_LEN = 240;
const ACTION_INTENT_RE =
  /(?:^|\n|[.!?]\s+)[ \t]*(?:now\s+)?(?:(?:let me|i need to|i should|i(?:'ll| will)|next,? i(?:'ll| will)?)\s+(?:also\s+|now\s+|first\s+)?(?:check|inspect|read|look|run|test|build|implement|modify|edit|write|create|fix|try|verify|investigate|remove)|(?:让我|我来|我需要|我应该|接下来我|我先|我会|我将)[ \t]*(?:先|现在|也)?[ \t]*(?:检查|查看|运行|测试|编辑|修改|写入|创建|修复|尝试|验证|查找|看看|删除))/i;
const INTENT_TAIL_RE =
  /(?:let me|i need to|i should|i(?:'ll| will)|让我|我来|我需要|我应该|我会|我将)[^.!?\n。]{0,180}[.:。：]?\s*$/i;

function detectPrematureStop(text: string): boolean {
  if (!text) return false;
  if (!ACTION_INTENT_RE.test(text)) return false;
  return (
    text.endsWith(":") ||
    text.endsWith("：") ||
    text.endsWith("...") ||
    text.endsWith("…") ||
    INTENT_TAIL_RE.test(text) ||
    text.length < PREMATURE_MIN_LEN
  );
}

const REPEATED_CHAR_RUN_RE = /([^\s\w])\1{49,}/g;

function detectRepeatedCharRun(text: string): boolean {
  if (!text) return false;
  for (const match of text.matchAll(REPEATED_CHAR_RUN_RE)) {
    if (!"-=/".includes(match[1] ?? "")) return true;
  }
  return false;
}

function detectEncodingHeavy(badCount: number, sanitizedLength: number): boolean {
  return badCount > 0 && (badCount >= 5 || sanitizedLength < 40);
}

const UNIT_RUN_RE = /(.{1,3})\1{49,}/g;

function detectUnitRun(text: string): boolean {
  if (!text) return false;
  for (const match of text.matchAll(UNIT_RUN_RE)) {
    if (match[0].length >= 100) return true;
  }
  return false;
}

function detectMassiveRepetition(text: string): boolean {
  if (!text || text.length < 10000) return false;
  const tokens = text.match(/[A-Za-z0-9_]+/g);
  if (!tokens || tokens.length < 2000) return false;
  const counts = new Map<string, number>();
  let totalChars = 0;
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
    totalChars += token.length;
  }
  let maxChars = 0;
  for (const [token, count] of counts) maxChars = Math.max(maxChars, token.length * count);
  const uniqueRatio = counts.size / tokens.length;
  return uniqueRatio < 0.2 && maxChars / totalChars > 0.15;
}

function textFingerprint(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++) hash = ((hash << 5) + hash + text.charCodeAt(i)) | 0;
  return `${text.length}:${(hash >>> 0).toString(16)}`;
}

// ── Retry hints ─────────────────────────────────────────────────────────────

function buildToolLikeHint(): string {
  return "The previous response set its finish reason to tool_calls (or wrote tool-call syntax as plain text — shell commands, fenced tool blocks, or a tool_call XML tag) but emitted no structured tool call. Regenerate: keep plain text for natural-language remarks to the user only, and re-issue every executable action (shell commands, file reads/writes, searches) as a proper structured tool call. Never inline commands, tool-call syntax, or tool tags as text.";
}

function buildPrematureStopHint(): string {
  return "The previous response announced an action you were about to take (e.g. let me check ... / 我来检查 ...) but then stopped without executing it. Regenerate: either issue that action through a standard tool call, or drop the announcement and give a complete, finished reply.";
}

function buildThinkingOnlyHint(): string {
  return "[Your previous response had no visible output. Please continue and produce a user-visible response.]";
}

function buildLengthResumeHint(): string {
  return "Output token limit hit. Resume directly — no apology, no recap of what you were doing. Pick up mid-thought if that is where the cut happened. Break remaining work into smaller pieces.";
}

function buildThinkingOnlyLengthHint(attempt: number): string {
  return attempt <= 1
    ? "[Your previous response hit the output token limit while thinking and produced no visible output. Stop reasoning and produce the user-visible result now — a short answer or a single tool call.]"
    : "[No visible output again: the output budget was consumed by reasoning. Do not keep thinking — emit the smallest useful visible result now (one short sentence or one tool call).]";
}

function buildEncodingHint(): string {
  return "The previous response contains corrupted characters — replacement characters or invalid byte sequences (mojibake). Regenerate using only valid, readable characters; do not output garbled or corrupted byte sequences.";
}

function buildRepetitionHint(): string {
  return "The previous response repeats the same phrase over and over and adds no new information. Regenerate: give one clear, non-repeating reply; if an action is needed, issue it through a standard tool call. Do not loop the same sentence or word.";
}

// ── Rebuild ─────────────────────────────────────────────────────────────────

function buildRebuiltMessage(
  msg: Message,
  remainder: string,
  calls: Array<{ name: string; args: Record<string, unknown> }>,
  idPrefix: string,
): Message {
  const toolParts: ToolUsePart[] = calls.map((call, index) => ({
    type: "tool_use",
    id: `${idPrefix}-${index}`,
    name: call.name,
    input: call.args,
  }));
  const baseParts = partsOf(msg);
  const thinking = baseParts.filter((p): p is ThinkingPart => p.type === "thinking");
  const textParts: ContentPart[] = remainder.length > 0 ? [{ type: "text", text: remainder }] : [];
  return { ...msg, content: [...thinking, ...textParts, ...toolParts] };
}

// ── Handler factory ─────────────────────────────────────────────────────────

interface GuardTurnState {
  lastLen: number;
  silentUsed: number;
  toollikeUsed: number;
  prematureUsed: number;
  repetitionUsed: number;
  lengthUsed: number;
  thinkingOnlyUsed: number;
  lengthThinkingOffUsed: number;
  lastToollikeFingerprint: string | undefined;
}

function freshState(lastLen: number): GuardTurnState {
  return {
    lastLen,
    silentUsed: 0,
    toollikeUsed: 0,
    prematureUsed: 0,
    repetitionUsed: 0,
    lengthUsed: 0,
    thinkingOnlyUsed: 0,
    lengthThinkingOffUsed: 0,
    lastToollikeFingerprint: undefined,
  };
}

function guardStopReason(reason: StopReason): "stop" | "tool_use" | "length" | "error" | "aborted" {
  switch (reason) {
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "length";
    case "error":
      return "error";
    case "aborted":
      return "aborted";
    default:
      return "stop";
  }
}

/**
 * Create a stateful guard handler. Per-turn retry counters reset when the
 * durable history length changes (a new turn); retries within one turn keep
 * the same history length because the discarded attempt is never committed.
 */
export function createOutputGuardHandler(options: OutputGuardOptions = {}): OutputGuardHandler {
  const budgets: OutputGuardBudgets = {
    silent: options.budgets?.silent ?? 1,
    toollike: options.budgets?.toollike ?? 2,
    premature: options.budgets?.premature ?? 1,
    repetition: options.budgets?.repetition ?? 1,
    length: options.budgets?.length ?? 2,
    thinkingOnly: options.budgets?.thinkingOnly ?? 1,
    lengthThinkingOff: options.budgets?.lengthThinkingOff ?? 1,
  };
  const observe = options.observe === true || process.env.DIRGHA_OUTPUT_GUARD_OBSERVE === "1";
  let state = freshState(-1);
  let rebuiltCounter = 0;

  return (message, ctx) => {
    const msg = message;
    if (!msg || msg.role !== "assistant") {
      return { retry: false, tag: "accept", sanitized: false };
    }
    const sr = guardStopReason(ctx.stopReason);
    if (sr === "error" || sr === "aborted") {
      return { retry: false, tag: "accept", sanitized: false };
    }

    const len = ctx.messageLength ?? 0;
    if (len !== state.lastLen) state = freshState(len);

    const originalText = outputGuardText(msg);
    const sanitized = sanitizeOutputMessage(msg);
    const sanitizedText = outputGuardText(sanitized);
    const sanitizedChanged = sanitizedText !== originalText;

    const isTool = hasToolCall(sanitized);
    const surfaces = surfacesText(msg);
    const badCount = countBadChars(surfaces);

    let decision: OutputGuardDecision | undefined;
    let tag: OutputGuardTag = "accept";
    let fingerprint: string | undefined;

    if (!isTool) {
      if (sr === "tool_use" || detectToolCallLike(sanitizedText, reasoningText(sanitized))) {
        const parsed = parseLiteralToolCalls(sanitizedText);
        const completeCalls = parsed.calls.filter((c) => c.complete && c.name);
        if (completeCalls.length > 0) {
          tag = "toollike-rebuild";
          rebuiltCounter++;
          const rebuilt = buildRebuiltMessage(
            sanitized,
            parsed.remainder,
            completeCalls,
            `guard-${ctx.turnIndex ?? 0}-${rebuiltCounter}`,
          );
          decision = { retry: false, message: rebuilt, tag, sanitized: sanitizedChanged };
        } else {
          const fp = textFingerprint(sanitizedText);
          fingerprint = fp;
          const similarToLast =
            state.lastToollikeFingerprint !== undefined && state.lastToollikeFingerprint === fp;
          if (similarToLast || state.toollikeUsed >= budgets.toollike) {
            tag = similarToLast ? "toollike-similar-stripped" : "toollike-stripped";
            const stripped = stripLiteralToolCallFrameworks(sanitizedText);
            if (stripped !== sanitizedText) {
              decision = {
                retry: false,
                message: withSingleText(sanitized, stripped),
                tag,
                sanitized: sanitizedChanged,
                fingerprint: fp,
              };
            }
          } else {
            state.toollikeUsed++;
            state.lastToollikeFingerprint = fp;
            tag = "toollike-guided";
            decision = {
              retry: true,
              message: sanitized,
              retryHint: buildToolLikeHint(),
              tag,
              sanitized: sanitizedChanged,
              fingerprint: fp,
            };
          }
        }
      } else if (sr === "stop" && sanitizedText.trim().length === 0) {
        if (state.thinkingOnlyUsed < budgets.thinkingOnly) {
          state.thinkingOnlyUsed++;
          tag = "think-only-guided";
          decision = {
            retry: true,
            message: sanitized,
            retryHint: buildThinkingOnlyHint(),
            tag,
            sanitized: sanitizedChanged,
          };
        } else if (state.silentUsed < budgets.silent) {
          state.silentUsed++;
          tag = "think-only-silent";
          decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
        } else {
          tag = "think-only-placeholder";
          decision = {
            retry: false,
            message: withNoContentPlaceholder(sanitized),
            tag,
            sanitized: sanitizedChanged,
          };
        }
      } else if (sr === "stop" && detectPrematureStop(sanitizedText)) {
        if (state.prematureUsed < budgets.premature) {
          state.prematureUsed++;
          tag = "premature-guided";
          decision = {
            retry: true,
            message: sanitized,
            retryHint: buildPrematureStopHint(),
            tag,
            sanitized: sanitizedChanged,
          };
        } else {
          tag = "premature-exhausted";
        }
      } else if (sr === "stop") {
        if (detectEncodingHeavy(badCount, sanitizedText.length)) {
          if (state.repetitionUsed < budgets.repetition) {
            state.repetitionUsed++;
            tag = "encoding-heavy-guided";
            decision = {
              retry: true,
              message: sanitized,
              retryHint: buildEncodingHint(),
              tag,
              sanitized: sanitizedChanged,
            };
          } else {
            tag = "encoding-heavy-exhausted";
          }
        } else if (detectUnitRun(surfaces)) {
          if (state.silentUsed < budgets.silent) {
            state.silentUsed++;
            tag = "unit-run-silent";
            decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
          } else {
            tag = "unit-run-exhausted";
          }
        } else {
          const rep = maxLineRepetition(sanitizedText);
          const ratio = repeatedLineRatio(sanitizedText);
          if (rep > 10 && ratio > 0.2) {
            if (state.silentUsed < budgets.silent) {
              state.silentUsed++;
              tag = "line-r2-silent";
              decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
            } else {
              tag = "line-r2-exhausted";
            }
          } else {
            const reasoning = reasoningText(sanitized);
            if (reasoning) {
              const rRep = maxLineRepetition(reasoning);
              const rRatio = repeatedLineRatio(reasoning);
              if (rRep > 10 && rRatio > 0.2) {
                if (state.silentUsed < budgets.silent) {
                  state.silentUsed++;
                  tag = "reason-r2-silent";
                  decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
                } else {
                  tag = "reason-r2-exhausted";
                }
              }
            }
          }
        }
      } else if (sr === "length") {
        const thinkingOnlyLength =
          sanitizedText.trim().length === 0 && reasoningText(sanitized).trim().length > 0;
        if (state.lengthUsed < budgets.length) {
          state.lengthUsed++;
          if (thinkingOnlyLength) {
            tag = "length-thinking-only";
            decision = {
              retry: true,
              message: sanitized,
              retryHint: buildThinkingOnlyLengthHint(state.lengthUsed),
              tag,
              sanitized: sanitizedChanged,
            };
          } else {
            tag = "length-resume";
            decision = {
              retry: true,
              message: sanitized,
              retryHint: buildLengthResumeHint(),
              keepThinking: true,
              tag,
              sanitized: sanitizedChanged,
            };
          }
        } else if (
          sanitizedText.trim().length === 0 &&
          state.lengthThinkingOffUsed < budgets.lengthThinkingOff
        ) {
          state.lengthThinkingOffUsed++;
          tag = "length-thinking-off";
          decision = {
            retry: true,
            message: sanitized,
            retryHint:
              "[Reasoning is disabled for this one response: earlier attempts hit the output token limit without producing a visible result. Respond with the result directly now — a short final answer, or a single tool call if more input is needed.]",
            thinkingOff: true,
            tag,
            sanitized: sanitizedChanged,
          };
        } else {
          tag = "length-exhausted";
          if (sanitizedText.trim().length === 0) {
            tag = "length-exhausted-placeholder";
            decision = {
              retry: false,
              message: withNoContentPlaceholder(sanitized),
              tag,
              sanitized: sanitizedChanged,
            };
          }
        }
      }
    } else {
      if (detectRepeatedCharRun(sanitizedText)) {
        if (state.repetitionUsed < budgets.repetition) {
          state.repetitionUsed++;
          tag = "repeat-char-guided";
          decision = {
            retry: true,
            message: sanitized,
            retryHint: buildRepetitionHint(),
            tag,
            sanitized: sanitizedChanged,
          };
        } else {
          tag = "repeat-char-exhausted";
        }
      } else if (detectEncodingHeavy(badCount, sanitizedText.length)) {
        if (state.repetitionUsed < budgets.repetition) {
          state.repetitionUsed++;
          tag = "encoding-heavy-guided";
          decision = {
            retry: true,
            message: sanitized,
            retryHint: buildEncodingHint(),
            tag,
            sanitized: sanitizedChanged,
          };
        } else {
          tag = "encoding-heavy-exhausted";
        }
      } else if (detectMassiveRepetition(sanitizedText) && state.repetitionUsed < budgets.repetition) {
        state.repetitionUsed++;
        tag = "massive-rep-guided";
        decision = {
          retry: true,
          message: sanitized,
          retryHint: buildRepetitionHint(),
          tag,
          sanitized: sanitizedChanged,
        };
      } else if (detectUnitRun(surfaces)) {
        if (state.silentUsed < budgets.silent) {
          state.silentUsed++;
          tag = "unit-run-silent";
          decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
        } else {
          tag = "unit-run-exhausted";
        }
      } else {
        const rep = maxLineRepetition(sanitizedText);
        const ratio = repeatedLineRatio(sanitizedText);
        if (rep > 10 && ratio > 0.2 && state.silentUsed < budgets.silent) {
          state.silentUsed++;
          tag = "line-r2-silent";
          decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
        } else {
          const reasoning = reasoningText(sanitized);
          if (reasoning) {
            const rRep = maxLineRepetition(reasoning);
            const rRatio = repeatedLineRatio(reasoning);
            if (rRep > 10 && rRatio > 0.2) {
              if (state.silentUsed < budgets.silent) {
                state.silentUsed++;
                tag = "reason-r2-silent";
                decision = { retry: true, message: sanitized, tag, sanitized: sanitizedChanged };
              } else {
                tag = "reason-r2-exhausted";
              }
            }
          }
        }
      }
    }

    if (observe) {
      if (tag !== "accept" || sanitizedChanged) {
        return {
          retry: false,
          tag,
          sanitized: false,
          ...(fingerprint ? { fingerprint } : {}),
        };
      }
      return { retry: false, tag: "accept", sanitized: false };
    }

    if (decision) {
      return { ...decision, tag, sanitized: decision.sanitized || sanitizedChanged };
    }

    if (tag !== "accept") {
      // A retry was exhausted and the sanitised message is accepted as-is.
      return {
        retry: false,
        ...(sanitizedChanged ? { message: sanitized } : {}),
        tag,
        sanitized: sanitizedChanged,
        ...(fingerprint ? { fingerprint } : {}),
      };
    }

    return {
      retry: false,
      ...(sanitizedChanged ? { message: sanitized } : {}),
      tag: "accept",
      sanitized: sanitizedChanged,
    };
  };
}

/** Strip thinking parts from a message (used for a thinking-off re-sample). */
export function stripThinkingForRequest(msg: Message): Message {
  return stripThinking(msg);
}

const RESUME_HEADROOM_SAFETY_TOKENS = 8192;

/**
 * Whether a length-resume request (base history + truncated assistant +
 * resume hint) still fits the context window with safety headroom. When it
 * does not, the loop accepts the truncated message and lets compaction take
 * over instead of sending a request that would overflow.
 */
export function hasResumeHeadroom(
  contextWindow: number,
  baseMessages: Message[],
  discarded: Message,
  hint: string,
): boolean {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return true;
  const estimate = (m: Message): number => Math.ceil(JSON.stringify(m.content).length / 4);
  const projected =
    baseMessages.reduce((acc, m) => acc + estimate(m), 0) +
    estimate(discarded) +
    Math.ceil(hint.length / 4);
  return projected + RESUME_HEADROOM_SAFETY_TOKENS <= contextWindow;
}
