/**
 * Enterprise Server-Sent Events (SSE) Streaming Interceptor.
 * Enables zero-latency streaming for agent text and thinking blocks while
 * providing fail-closed buffering and real-time Lokahi evaluation of tool calls.
 */

import type * as http from "node:http";
import { StringDecoder } from "node:string_decoder";
import { evaluateInterceptedToolCall } from "./interceptor.js";
import { redactSecrets } from "./redaction.js";
import {
  createResponseInjectionErrorEvent,
  extractStreamEventTexts,
  ResponseInjectionBlockedError,
} from "./hardening/response-injection.js";

const MAX_BUFFERED_SSE_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_ARGUMENT_BYTES = 1024 * 1024;
const MAX_QUEUED_STREAM_EVENTS = 1024;

interface ActiveAnthropicToolBlock {
  index: number;
  id: string;
  name: string;
  jsonAccumulator: string;
  argumentBytes: number;
  rawStart: string;
  bufferedBytes: number;
}

interface ActiveOpenAIToolCall {
  index: number;
  id: string;
  name: string;
  argumentsAccumulator: string;
  argumentBytes: number;
  bufferedBytes: number;
}

interface OpenAIChunkMetadata {
  id?: string;
  created?: number;
  model?: string;
}

type ToolCheck = { allowed: boolean; reason: string; target: string };
type ToolEvaluation = { args: Record<string, unknown>; check: ToolCheck };

/** Honest notification when `block` stops a response stream. */
export interface ResponseInjectionStreamBlockInfo {
  ruleIds: readonly string[];
  /** True when at least one earlier model-content event was already forwarded. */
  partialDelivered: boolean;
}

/** Optional observer for parsed SSE data events (used for usage and response scanning). */
export interface StreamObserver {
  onParsedEvent?(parsed: unknown): void;
  /** Called at message_stop / [DONE] / end-of-stream to flush pending scans. */
  onStreamFinish?(): void;
  /** Called when a response-side `block` decision terminates the stream. */
  onResponseInjectionBlocked?(info: ResponseInjectionStreamBlockInfo): void;
}

function serializeAnthropicEvent(eventType: string, data: unknown): string {
  return `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
}

interface SplitSseEvent {
  raw: string;
  bytes: number;
}

function splitSseEvents(buffer: string): { events: SplitSseEvent[]; remainder: string } {
  const events: SplitSseEvent[] = [];
  const delimiter = /\r\n\r\n|\n\n|\r\r/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = delimiter.exec(buffer)) !== null) {
    const raw = buffer.slice(start, match.index);
    events.push({ raw, bytes: Buffer.byteLength(raw) + Buffer.byteLength(match[0]) });
    start = match.index + match[0].length;
  }
  return { events, remainder: buffer.slice(start) };
}

class BufferedStreamBudget {
  private used = 0;

  add(bytes: number): void {
    if (bytes < 0) {
      this.release(-bytes);
      return;
    }
    if (this.used + bytes > MAX_BUFFERED_SSE_BYTES) {
      throw new Error(`Buffered SSE data exceeds the ${MAX_BUFFERED_SSE_BYTES} byte limit.`);
    }
    this.used += bytes;
  }

  release(bytes: number): void {
    if (bytes <= 0) return;
    this.used = Math.max(0, this.used - bytes);
  }
}

interface OrderedStreamWriter {
  write(chunk: string): void;
  end(): void;
  abort(): void;
}

/** Serializes downstream writes and stops upstream reads until the socket drains. */
function createOrderedStreamWriter(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  budget: BufferedStreamBudget,
  onFailure: (context: string, error: unknown) => void,
): OrderedStreamWriter {
  const queue: Array<{ chunk: string; bytes: number }> = [];
  let queueHead = 0;
  let queuedEvents = 0;
  let current: { chunk: string; bytes: number } | undefined;
  let writing = false;
  let endRequested = false;
  let aborted = false;
  let pausedForBackpressure = false;

  function pauseUpstream(): void {
    if (pausedForBackpressure) return;
    pausedForBackpressure = true;
    upstreamRes.pause();
  }

  function resumeUpstream(): void {
    if (!pausedForBackpressure || aborted || endRequested || upstreamRes.destroyed || upstreamRes.readableEnded) return;
    pausedForBackpressure = false;
    upstreamRes.resume();
  }

  function abort(): void {
    if (aborted) return;
    aborted = true;
    queue.length = 0;
    queueHead = 0;
    queuedEvents = 0;
    current = undefined;
  }

  function endClient(): void {
    if (aborted || clientRes.destroyed || clientRes.writableEnded) return;
    try {
      clientRes.end();
    } catch (error) {
      onFailure("Downstream client end", error);
      abort();
    }
  }

  function pump(): void {
    while (!aborted && !writing) {
      if (clientRes.destroyed || clientRes.writableEnded) {
        onFailure("Downstream client closed", new Error("The client response is no longer writable."));
        abort();
        return;
      }

      if (queueHead >= queue.length) {
        queue.length = 0;
        queueHead = 0;
        if (endRequested) endClient();
        else resumeUpstream();
        return;
      }
      const next = queue[queueHead++];
      queuedEvents--;
      if (queueHead >= MAX_QUEUED_STREAM_EVENTS && queueHead * 2 >= queue.length) {
        queue.splice(0, queueHead);
        queueHead = 0;
      }

      current = next;
      writing = true;
      let blocked: boolean;
      try {
        blocked = clientRes.write(next.chunk) === false;
      } catch (error) {
        current = undefined;
        writing = false;
        onFailure("Downstream client write", error);
        abort();
        return;
      }

      if (blocked) {
        pauseUpstream();
        return;
      }

      current = undefined;
      writing = false;
      budget.release(next.bytes);
    }
  }

  clientRes.on("drain", () => {
    if (aborted) return;
    if (current) budget.release(current.bytes);
    current = undefined;
    writing = false;
    pump();
  });

  clientRes.on("error", (error) => {
    if (aborted) return;
    onFailure("Downstream client error", error);
    abort();
  });

  clientRes.on("close", () => {
    if (aborted || clientRes.writableEnded) return;
    onFailure("Downstream client closed", new Error("The client disconnected before the stream completed."));
    abort();
  });

  return {
    write(chunk: string): void {
      if (aborted || endRequested) return;
      if (clientRes.destroyed || clientRes.writableEnded) {
        onFailure("Downstream client closed", new Error("The client response is no longer writable."));
        abort();
        return;
      }
      if (queuedEvents >= MAX_QUEUED_STREAM_EVENTS) {
        onFailure("Downstream buffering limit", new Error(`Queued SSE events exceed the ${MAX_QUEUED_STREAM_EVENTS} event limit.`));
        abort();
        return;
      }
      const bytes = Buffer.byteLength(chunk);
      try {
        budget.add(bytes);
      } catch (error) {
        onFailure("Downstream buffering limit", error);
        abort();
        return;
      }
      queue.push({ chunk, bytes });
      queuedEvents++;
      pump();
    },
    end(): void {
      if (aborted) return;
      endRequested = true;
      pump();
    },
    abort,
  };
}

function failClosedStream(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  context: string,
  error: unknown,
): void {
  const detail = redactSecrets(error instanceof Error ? error.message : String(error));
  console.error(`[GATEWAY STREAM REFUSED] ${redactSecrets(context)}: ${detail}`);
  if (!upstreamRes.destroyed) upstreamRes.destroy();
  if (!clientRes.destroyed && !clientRes.writableEnded) clientRes.destroy();
}

function evaluateToolArguments(
  toolName: string,
  argumentsJson: string,
  cwd: string,
): ToolEvaluation {
  let args: unknown;
  try {
    args = JSON.parse(argumentsJson || "{}");
  } catch {
    return {
      args: {},
      check: {
        allowed: false,
        reason: "Malformed JSON payload in tool arguments.",
        target: toolName,
      },
    };
  }

  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      args: {},
      check: {
        allowed: false,
        reason: "Tool arguments must be a JSON object.",
        target: toolName,
      },
    };
  }

  const record = args as Record<string, unknown>;
  try {
    const result = evaluateInterceptedToolCall(toolName, record, cwd);
    return {
      args: record,
      check: {
        allowed: result.allowed && !result.requiresApproval,
        reason: result.requiresApproval
          ? `${result.reason} Human approval is not available in the stateless gateway; call withheld.`
          : result.reason,
        target: result.target,
      },
    };
  } catch {
    return {
      args: record,
      check: {
        allowed: false,
        reason: "Policy evaluation failed closed.",
        target: toolName,
      },
    };
  }
}

function emitAnthropicToolDecision(
  tool: ActiveAnthropicToolBlock,
  stopEvent: string,
  writer: OrderedStreamWriter,
  failClosed: (context: string, error: unknown) => void,
  cwd: string,
  allowEvaluation = true,
  evaluation?: ToolEvaluation,
): void {
  const { args, check } = evaluation ?? (allowEvaluation
    ? evaluateToolArguments(tool.name, tool.jsonAccumulator, cwd)
    : {
        args: {},
        check: {
          allowed: false,
          reason: "Incomplete tool stream: the content block did not terminate.",
          target: tool.name,
        },
      });
  if (!check.allowed) {
    console.warn(`🛑 [GATE STREAM BLOCKED] Refused tool '${redactSecrets(tool.name)}': ${redactSecrets(check.reason)}`);
    failClosed(`Blocked Anthropic tool '${tool.name}'`, check.reason);
    return;
  }

  console.info(`✓ [GATE STREAM ALLOWED] Tool '${redactSecrets(tool.name)}' verified safe.`);
  const finalArguments = JSON.stringify(args);
  writer.write(tool.rawStart + "\n\n");
  writer.write(
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: tool.index,
      delta: { type: "input_json_delta", partial_json: finalArguments },
    })}\n\n`,
  );
  writer.write(stopEvent + "\n\n");
}

function emitOpenAIToolDecision(
  tool: ActiveOpenAIToolCall,
  metadata: OpenAIChunkMetadata,
  writer: OrderedStreamWriter,
  failClosed: (context: string, error: unknown) => void,
  cwd: string,
  allowEvaluation = true,
  evaluation?: ToolEvaluation,
): void {
  const { args, check } = evaluation ?? (allowEvaluation
    ? evaluateToolArguments(tool.name, tool.argumentsAccumulator, cwd)
    : {
        args: {},
        check: {
          allowed: false,
          reason: "Incomplete tool stream: the tool call did not terminate.",
          target: tool.name,
        },
      });
  if (!check.allowed) {
    console.warn(`🛑 [GATE STREAM BLOCKED] Refused tool '${redactSecrets(tool.name)}': ${redactSecrets(check.reason)}`);
    failClosed(`Blocked OpenAI tool '${tool.name}'`, check.reason);
    return;
  }

  console.info(`✓ [GATE STREAM ALLOWED] Tool '${redactSecrets(tool.name)}' verified safe.`);
  const finalArguments = JSON.stringify(args);
  writer.write(
    `data: ${JSON.stringify({
      id: metadata.id,
      object: "chat.completion.chunk",
      created: metadata.created,
      model: metadata.model,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: tool.index,
                id: tool.id,
                type: "function",
                function: { name: tool.name, arguments: finalArguments },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
}

function parseAnthropicEvent(rawEvent: string): { eventType: string; data: unknown; hasData: boolean } {
  let eventType = "";
  let eventData = "";
  for (const line of rawEvent.split(/\r\n|\n|\r/)) {
    if (line.startsWith("event:")) eventType = line.slice(6).trim();
    else if (line.startsWith("data:")) eventData += line.slice(5).trim();
  }
  if (!eventData) return { eventType, data: null, hasData: false };
  const data: unknown = JSON.parse(eventData);
  const dataType = data && typeof data === "object" && !Array.isArray(data)
    ? (data as Record<string, unknown>).type
    : undefined;
  if (typeof dataType !== "string" || !dataType) {
    throw new Error("Anthropic SSE data is missing its event type");
  }
  if (eventType && eventType !== dataType) {
    throw new Error(`Anthropic SSE event name '${eventType}' does not match data type '${dataType}'`);
  }
  return { eventType: dataType, data, hasData: true };
}

/**
 * Delivers one parsed event to the observer. A response-side `block` decision
 * arrives as `ResponseInjectionBlockedError`; that terminates the stream
 * through the wire's honest block handler (a documented SSE error event and
 * `partial_delivered` record) rather than being mislabelled as malformed SSE.
 * Any other observer error keeps its existing handling.
 */
function notifyObserver(
  observer: StreamObserver | undefined,
  parsed: unknown,
  onResponseInjectionBlocked: (error: ResponseInjectionBlockedError) => void,
): boolean {
  if (!observer?.onParsedEvent) return true;
  try {
    observer.onParsedEvent(parsed);
    return true;
  } catch (error) {
    if (error instanceof ResponseInjectionBlockedError) {
      onResponseInjectionBlocked(error);
      return false;
    }
    throw error;
  }
}

/**
 * Flushes pending scans at a terminal point (message_stop, [DONE], EOF). A
 * response-side `block` decision here refuses the stream the same way a
 * mid-stream detection does.
 */
function notifyStreamFinish(
  observer: StreamObserver | undefined,
  onResponseInjectionBlocked: (error: ResponseInjectionBlockedError) => void,
): boolean {
  if (!observer?.onStreamFinish) return true;
  try {
    observer.onStreamFinish();
    return true;
  } catch (error) {
    if (error instanceof ResponseInjectionBlockedError) {
      onResponseInjectionBlocked(error);
      return false;
    }
    throw error;
  }
}

/** Intercepts Anthropic `/v1/messages` SSE streams. */
export function handleAnthropicSSEStream(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  cwd: string,
  observer?: StreamObserver,
): void {
  const budget = new BufferedStreamBudget();
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let leadingBomPending = true;
  let failed = false;
  let upstreamEnded = false;
  let modelContentForwarded = false;
  let writer: OrderedStreamWriter;
  const anthropicToolsMap = new Map<number, ActiveAnthropicToolBlock>();
  const completedTools = new Set<number>();
  let pendingMessageDelta: { raw: string; bytes: number } | undefined;
  let terminalPhaseStarted = false;
  let messageDeltaSeen = false;
  let messageStopSeen = false;

  function appendDecoded(decoded: string): void {
    if (!decoded) return;
    if (leadingBomPending) {
      leadingBomPending = false;
      if (decoded.startsWith("\uFEFF")) decoded = decoded.slice(1);
    }
    buffer += decoded;
  }

  function failClosed(context: string, error: unknown): void {
    if (failed) return;
    failed = true;
    writer.abort();
    failClosedStream(upstreamRes, clientRes, context, error);
  }

  function blockResponse(error: ResponseInjectionBlockedError): void {
    if (failed) return;
    const partialDelivered = modelContentForwarded;
    failed = true;
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    console.warn(
      `[DIRGHA GATEWAY] Response-side injection blocked anthropic stream (rules: ${error.ruleIds.join(", ")}; partial content delivered: ${partialDelivered ? "yes" : "no"}).`,
    );
    try {
      observer?.onResponseInjectionBlocked?.({ ruleIds: error.ruleIds, partialDelivered });
    } catch (callbackError) {
      const detail = redactSecrets(callbackError instanceof Error ? callbackError.message : String(callbackError));
      console.error(`[GATEWAY STREAM REFUSED] Response-side injection callback failed: ${detail}`);
    }
    // The flagged event was never written; emit a documented error event and
    // end the stream cleanly so the client learns the remainder was refused
    // and whether earlier model content had already been delivered.
    writer.write(createResponseInjectionErrorEvent("anthropic", error.ruleIds, partialDelivered));
    writer.end();
  }

  writer = createOrderedStreamWriter(upstreamRes, clientRes, budget, failClosed);

  try {
    if (upstreamRes.destroyed || clientRes.destroyed || clientRes.writableEnded) {
      throw new Error("The stream is no longer active.");
    }
    clientRes.writeHead(upstreamRes.statusCode || 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
  } catch (error) {
    failClosed("Anthropic stream initialization", error);
    return;
  }

  function flushTools(): void {
    if (failed || clientRes.destroyed || clientRes.writableEnded) return;
    for (const tool of anthropicToolsMap.values()) {
      if (!completedTools.has(tool.index)) {
        emitAnthropicToolDecision(
          tool,
          serializeAnthropicEvent("content_block_stop", { type: "content_block_stop", index: tool.index }),
          writer,
          failClosed,
          cwd,
          false,
        );
        return;
      }
    }
    const evaluations = [...anthropicToolsMap.values()].map((tool) => ({
      tool,
      evaluation: evaluateToolArguments(tool.name, tool.jsonAccumulator, cwd),
    }));
    for (const { tool, evaluation } of evaluations) {
      if (!evaluation.check.allowed) {
        emitAnthropicToolDecision(
          tool,
          serializeAnthropicEvent("content_block_stop", { type: "content_block_stop", index: tool.index }),
          writer,
          failClosed,
          cwd,
          true,
          evaluation,
        );
        return;
      }
    }
    for (const { tool, evaluation } of evaluations) {
      budget.release(tool.bufferedBytes);
      tool.bufferedBytes = 0;
      modelContentForwarded = true;
      emitAnthropicToolDecision(
        tool,
        serializeAnthropicEvent("content_block_stop", { type: "content_block_stop", index: tool.index }),
        writer,
        failClosed,
        cwd,
        true,
        evaluation,
      );
      if (failed) return;
    }
    anthropicToolsMap.clear();
    completedTools.clear();
    if (pendingMessageDelta) {
      const pending = pendingMessageDelta;
      pendingMessageDelta = undefined;
      budget.release(pending.bytes);
      writer.write(pending.raw);
    }
  }

  upstreamRes.on("data", (chunk: Buffer) => {
    if (failed || upstreamEnded) return;
    try {
      budget.add(chunk.length);
      appendDecoded(decoder.write(chunk));
      const { events, remainder } = splitSseEvents(buffer);
      buffer = remainder;
      for (const event of events) {
        budget.release(event.bytes);
        if (failed) return;
        if (event.raw.trim()) processAnthropicEvent(event.raw);
      }
    } catch (error) {
      failClosed("Anthropic upstream buffering limit", error);
    }
  });

  upstreamRes.on("end", () => {
    upstreamEnded = true;
    if (failed) return;
    try {
      appendDecoded(decoder.end());
      if (buffer.trim()) {
        const trailing = buffer;
        buffer = "";
        budget.release(Buffer.byteLength(trailing));
        processAnthropicEvent(trailing);
      }
      flushTools();
      if (!notifyStreamFinish(observer, blockResponse)) return;
      if (!failed) writer.end();
    } catch (error) {
      failClosed("Anthropic stream completion", error);
    }
  });

  upstreamRes.on("aborted", () => {
    if (!upstreamEnded) failClosed("Anthropic upstream aborted", new Error("The upstream response aborted."));
  });
  upstreamRes.on("close", () => {
    if (!upstreamEnded) failClosed("Anthropic upstream closed early", new Error("The upstream response closed before end."));
  });
  upstreamRes.on("error", (error) => {
    if (!upstreamEnded) failClosed("Anthropic upstream error", error);
  });

  function processAnthropicEvent(rawEvent: string): void {
    if (failed || clientRes.destroyed || clientRes.writableEnded) return;
    let eventType: string;
    let parsed: any;
    let hasData: boolean;
    try {
      ({ eventType, data: parsed, hasData } = parseAnthropicEvent(rawEvent));
    } catch (error) {
      failClosed("Malformed Anthropic SSE event", error);
      return;
    }
    if (!hasData) {
      writer.write(rawEvent + "\n\n");
      return;
    }
    if (!notifyObserver(observer, parsed, blockResponse)) return;

    try {
      if (terminalPhaseStarted && ["content_block_start", "content_block_delta", "content_block_stop"].includes(eventType)) {
        throw new Error("Anthropic content block event arrived after the terminal message phase.");
      }
      if (eventType === "content_block_start") {
        if (parsed?.content_block?.type === "tool_use") {
          const index = parsed.index;
          const id = parsed.content_block.id;
          const name = parsed.content_block.name;
          if (!Number.isInteger(index) || index < 0 || typeof id !== "string" || typeof name !== "string" || !name) {
            throw new Error("Tool block is missing a valid index, id, or name.");
          }
          if (anthropicToolsMap.has(index)) throw new Error("A duplicate Anthropic tool block index was received.");
          const sanitized = JSON.parse(JSON.stringify(parsed));
          sanitized.content_block.input = {};
          const rawStart = `event: content_block_start\ndata: ${JSON.stringify(sanitized)}`;
          const bufferedBytes = Buffer.byteLength(rawStart);
          budget.add(bufferedBytes);
          anthropicToolsMap.set(index, {
            index,
            id,
            name,
            jsonAccumulator: "",
            argumentBytes: 0,
            rawStart,
            bufferedBytes,
          });
          return;
        }
      }

      if (eventType === "content_block_delta" && parsed?.delta?.type === "input_json_delta") {
        const activeTool = anthropicToolsMap.get(parsed.index);
        if (!activeTool) throw new Error("Tool input delta arrived without a buffered tool block.");
        if (typeof parsed.delta.partial_json !== "string") throw new Error("Tool input delta is not a string.");
        const addedBytes = Buffer.byteLength(parsed.delta.partial_json);
        const argumentBytes = activeTool.argumentBytes + addedBytes;
        if (argumentBytes > MAX_TOOL_ARGUMENT_BYTES) {
          throw new Error(`Anthropic tool arguments exceed the ${MAX_TOOL_ARGUMENT_BYTES} byte limit.`);
        }
        budget.add(addedBytes);
        activeTool.argumentBytes = argumentBytes;
        activeTool.bufferedBytes += addedBytes;
        activeTool.jsonAccumulator += parsed.delta.partial_json;
        return;
      }

      if (eventType === "content_block_stop") {
        const activeTool = anthropicToolsMap.get(parsed?.index);
        if (activeTool) {
          completedTools.add(activeTool.index);
          return;
        }
      }

      if (eventType === "message_delta") {
        if (messageDeltaSeen || messageStopSeen) throw new Error("Duplicate Anthropic terminal message event.");
        messageDeltaSeen = true;
        terminalPhaseStarted = true;
        const raw = serializeAnthropicEvent(eventType, parsed);
        const bytes = Buffer.byteLength(raw);
        budget.add(bytes);
        pendingMessageDelta = { raw, bytes };
        return;
      }

      if (eventType === "message_stop") {
        if (messageStopSeen) throw new Error("Duplicate Anthropic message_stop event.");
        messageStopSeen = true;
        terminalPhaseStarted = true;
        flushTools();
        if (!notifyStreamFinish(observer, blockResponse)) return;
        if (failed || clientRes.destroyed || clientRes.writableEnded) return;
        writer.write(serializeAnthropicEvent(eventType, parsed));
        return;
      }

      if (failed || clientRes.destroyed || clientRes.writableEnded) return;
      if (extractStreamEventTexts("anthropic", parsed).some((text) => text.length > 0)) modelContentForwarded = true;
      writer.write(serializeAnthropicEvent(eventType, parsed));
    } catch (error) {
      failClosed("Invalid Anthropic tool stream", error);
    }
  }
}

/** Intercepts OpenAI `/v1/chat/completions` SSE streams. */
export function handleOpenAISSEStream(
  upstreamRes: http.IncomingMessage,
  clientRes: http.ServerResponse,
  cwd: string,
  observer?: StreamObserver,
): void {
  const budget = new BufferedStreamBudget();
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let leadingBomPending = true;
  let failed = false;
  let upstreamEnded = false;
  let modelContentForwarded = false;
  let writer: OrderedStreamWriter;
  const toolCallsMap = new Map<number, ActiveOpenAIToolCall>();
  let metadata: OpenAIChunkMetadata = {};
  let metadataBytes = 0;

  function appendDecoded(decoded: string): void {
    if (!decoded) return;
    if (leadingBomPending) {
      leadingBomPending = false;
      if (decoded.startsWith("\uFEFF")) decoded = decoded.slice(1);
    }
    buffer += decoded;
  }

  function failClosed(context: string, error: unknown): void {
    if (failed) return;
    failed = true;
    writer.abort();
    failClosedStream(upstreamRes, clientRes, context, error);
  }

  function blockResponse(error: ResponseInjectionBlockedError): void {
    if (failed) return;
    const partialDelivered = modelContentForwarded;
    failed = true;
    if (!upstreamRes.destroyed) upstreamRes.destroy();
    console.warn(
      `[DIRGHA GATEWAY] Response-side injection blocked openai stream (rules: ${error.ruleIds.join(", ")}; partial content delivered: ${partialDelivered ? "yes" : "no"}).`,
    );
    try {
      observer?.onResponseInjectionBlocked?.({ ruleIds: error.ruleIds, partialDelivered });
    } catch (callbackError) {
      const detail = redactSecrets(callbackError instanceof Error ? callbackError.message : String(callbackError));
      console.error(`[GATEWAY STREAM REFUSED] Response-side injection callback failed: ${detail}`);
    }
    writer.write(createResponseInjectionErrorEvent("openai", error.ruleIds, partialDelivered));
    writer.end();
  }

  writer = createOrderedStreamWriter(upstreamRes, clientRes, budget, failClosed);

  try {
    if (upstreamRes.destroyed || clientRes.destroyed || clientRes.writableEnded) {
      throw new Error("The stream is no longer active.");
    }
    clientRes.writeHead(upstreamRes.statusCode || 200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
  } catch (error) {
    failClosed("OpenAI stream initialization", error);
    return;
  }

  function flushIncompleteTools(): void {
    if (failed || clientRes.destroyed || clientRes.writableEnded) return;
    for (const tool of toolCallsMap.values()) {
      emitOpenAIToolDecision(tool, metadata, writer, failClosed, cwd, false);
      if (failed || clientRes.destroyed || clientRes.writableEnded) return;
    }
    toolCallsMap.clear();
  }

  upstreamRes.on("data", (chunk: Buffer) => {
    if (failed || upstreamEnded) return;
    try {
      budget.add(chunk.length);
      appendDecoded(decoder.write(chunk));
      const { events, remainder } = splitSseEvents(buffer);
      buffer = remainder;
      for (const event of events) {
        budget.release(event.bytes);
        if (failed) return;
        if (event.raw.trim()) processOpenAIEvent(event.raw);
      }
    } catch (error) {
      failClosed("OpenAI upstream buffering limit", error);
    }
  });

  upstreamRes.on("end", () => {
    upstreamEnded = true;
    if (failed) return;
    try {
      appendDecoded(decoder.end());
      if (buffer.trim()) {
        const trailing = buffer;
        buffer = "";
        budget.release(Buffer.byteLength(trailing));
        processOpenAIEvent(trailing);
      }
      flushIncompleteTools();
      if (!notifyStreamFinish(observer, blockResponse)) return;
      if (!failed) writer.end();
    } catch (error) {
      failClosed("OpenAI stream completion", error);
    }
  });

  upstreamRes.on("aborted", () => {
    if (!upstreamEnded) failClosed("OpenAI upstream aborted", new Error("The upstream response aborted."));
  });
  upstreamRes.on("close", () => {
    if (!upstreamEnded) failClosed("OpenAI upstream closed early", new Error("The upstream response closed before end."));
  });
  upstreamRes.on("error", (error) => {
    if (!upstreamEnded) failClosed("OpenAI upstream error", error);
  });

  function processOpenAIEvent(rawEvent: string): void {
    if (failed || clientRes.destroyed || clientRes.writableEnded) return;
    if (rawEvent.trim() === "data: [DONE]") {
      flushIncompleteTools();
      if (!notifyStreamFinish(observer, blockResponse)) return;
      if (!failed && !clientRes.destroyed && !clientRes.writableEnded) writer.write("data: [DONE]\n\n");
      return;
    }

    let jsonStr = "";
    for (const line of rawEvent.split(/\r\n|\n|\r/)) {
      if (line.startsWith("data:")) jsonStr += line.slice(5).trim();
    }
    if (!jsonStr) {
      writer.write(rawEvent + "\n\n");
      return;
    }

    let parsed: any;
    try {
      parsed = JSON.parse(jsonStr);
      if (parsed.id !== undefined && typeof parsed.id !== "string") {
        throw new Error("OpenAI chunk id is not a string.");
      }
      if (parsed.model !== undefined && typeof parsed.model !== "string") {
        throw new Error("OpenAI chunk model is not a string.");
      }
      if (parsed.created !== undefined && typeof parsed.created !== "number") {
        throw new Error("OpenAI chunk creation time is not a number.");
      }
      const nextMetadata: OpenAIChunkMetadata = {
        id: parsed.id ?? metadata.id,
        created: parsed.created ?? metadata.created,
        model: parsed.model ?? metadata.model,
      };
      const nextMetadataBytes =
        Buffer.byteLength(nextMetadata.id || "") + Buffer.byteLength(nextMetadata.model || "");
      budget.add(nextMetadataBytes - metadataBytes);
      metadataBytes = nextMetadataBytes;
      metadata = nextMetadata;
      if (!notifyObserver(observer, parsed, blockResponse)) return;
      if (parsed.choices !== undefined && !Array.isArray(parsed.choices)) {
        throw new Error("OpenAI choices must be an array.");
      }
      if (parsed.choices?.length > 1) {
        throw new Error("Multiple OpenAI choices are not supported by the streaming gate.");
      }
      const choice = parsed.choices?.[0];
      const delta = choice?.delta;
      if (
        (delta && Object.prototype.hasOwnProperty.call(delta, "function_call")) ||
        (choice && Object.prototype.hasOwnProperty.call(choice, "function_call")) ||
        (choice?.message && Object.prototype.hasOwnProperty.call(choice.message, "function_call")) ||
        (choice?.message && Object.prototype.hasOwnProperty.call(choice.message, "tool_calls")) ||
        choice?.finish_reason === "function_call"
      ) {
        throw new Error("Legacy or message-level OpenAI tool calls are not supported by the streaming gate.");
      }
      if (delta && Object.prototype.hasOwnProperty.call(delta, "tool_calls") && !Array.isArray(delta.tool_calls)) {
        throw new Error("OpenAI tool_calls must be an array.");
      }

      if (Array.isArray(delta?.tool_calls)) {
        for (const toolCall of delta.tool_calls) {
          const index = toolCall.index ?? 0;
          if (!Number.isInteger(index) || index < 0) throw new Error("Tool call index is invalid.");
          if (toolCall.id !== undefined && typeof toolCall.id !== "string") {
            throw new Error("Tool call id is not a string.");
          }
          if (toolCall.function?.name !== undefined && typeof toolCall.function.name !== "string") {
            throw new Error("Tool call name is not a string.");
          }
          if (!toolCallsMap.has(index)) {
            const id = toolCall.id || `call_${index}`;
            const name = toolCall.function?.name || "";
            const bufferedBytes = Buffer.byteLength(id) + Buffer.byteLength(name);
            budget.add(bufferedBytes);
            toolCallsMap.set(index, {
              index,
              id,
              name,
              argumentsAccumulator: "",
              argumentBytes: 0,
              bufferedBytes,
            });
          }
          const active = toolCallsMap.get(index)!;
          if (toolCall.id) {
            const previousBytes = Buffer.byteLength(active.id);
            const nextBytes = Buffer.byteLength(toolCall.id);
            budget.add(nextBytes - previousBytes);
            active.bufferedBytes += nextBytes - previousBytes;
            active.id = toolCall.id;
          }
          if (toolCall.function?.name) {
            const previousBytes = Buffer.byteLength(active.name);
            const nextBytes = Buffer.byteLength(toolCall.function.name);
            budget.add(nextBytes - previousBytes);
            active.bufferedBytes += nextBytes - previousBytes;
            active.name = toolCall.function.name;
          }
          if (toolCall.function?.arguments !== undefined) {
            if (typeof toolCall.function.arguments !== "string") throw new Error("Tool arguments delta is not a string.");
            const addedBytes = Buffer.byteLength(toolCall.function.arguments);
            const argumentBytes = active.argumentBytes + addedBytes;
            if (argumentBytes > MAX_TOOL_ARGUMENT_BYTES) {
              throw new Error(`OpenAI tool arguments exceed the ${MAX_TOOL_ARGUMENT_BYTES} byte limit.`);
            }
            budget.add(addedBytes);
            active.argumentBytes = argumentBytes;
            active.bufferedBytes += addedBytes;
            active.argumentsAccumulator += toolCall.function.arguments;
          }
        }
        if (choice?.finish_reason && choice.finish_reason !== "tool_calls") {
          throw new Error("OpenAI tool calls ended with an unexpected finish reason.");
        }
        if (choice?.finish_reason !== "tool_calls") return;
      }

      if (choice?.finish_reason === "tool_calls") {
        if (toolCallsMap.size === 0) throw new Error("Tool finish reason arrived without a tool call.");
        const evaluations = [...toolCallsMap.values()].map((tool) => ({
          tool,
          evaluation: evaluateToolArguments(tool.name, tool.argumentsAccumulator, cwd),
        }));
        for (const { tool, evaluation } of evaluations) {
          if (!evaluation.check.allowed) {
            emitOpenAIToolDecision(tool, metadata, writer, failClosed, cwd, true, evaluation);
            return;
          }
        }
        for (const { tool, evaluation } of evaluations) {
          budget.release(tool.bufferedBytes);
          tool.bufferedBytes = 0;
          modelContentForwarded = true;
          emitOpenAIToolDecision(tool, metadata, writer, failClosed, cwd, true, evaluation);
          if (failed) return;
        }
        toolCallsMap.clear();
        if (Array.isArray(delta?.tool_calls)) delete delta.tool_calls;
        writer.write(`data: ${JSON.stringify(parsed)}\n\n`);
        return;
      }

      if (toolCallsMap.size > 0 && choice?.finish_reason) flushIncompleteTools();
      if (choice?.finish_reason && !notifyStreamFinish(observer, blockResponse)) return;
      if (failed || clientRes.destroyed || clientRes.writableEnded) return;
      if (extractStreamEventTexts("openai", parsed).some((text) => text.length > 0)) modelContentForwarded = true;
      writer.write(`data: ${JSON.stringify(parsed)}\n\n`);
    } catch (error) {
      failClosed("Malformed OpenAI SSE event", error);
    }
  }
}
