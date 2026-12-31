/**
 * `--input-format stream-json` reader for headless runs.
 *
 * Each stdin line is one JSON object carrying a user prompt:
 *   {"type":"user","message":{"role":"user","content":"..."}}
 *   {"role":"user","content":"..."}
 *   {"text":"..."}  /  {"prompt":"..."}
 * An `end` / `end_session` record (or EOF) ends the input.
 */

export type StreamJsonInputEvent =
  | { kind: "prompt"; text: string }
  | { kind: "end" }
  | { kind: "invalid"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function blockText(block: unknown): string {
  if (typeof block === "string") return block;
  if (!isRecord(block)) return "";
  return typeof block.text === "string" ? block.text : "";
}

export function parseStreamJsonInputLine(line: string): StreamJsonInputEvent | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let record: unknown;
  try {
    record = JSON.parse(trimmed);
  } catch {
    return { kind: "invalid", message: "line is not valid JSON" };
  }
  if (!isRecord(record)) return { kind: "invalid", message: "line must be a JSON object" };
  const type = typeof record.type === "string" ? record.type : "";
  if (type === "end" || type === "end_session" || type === "end-session") {
    return { kind: "end" };
  }
  let text: string | undefined;
  if (typeof record.text === "string") text = record.text;
  else if (typeof record.prompt === "string") text = record.prompt;
  else if (typeof record.content === "string") text = record.content;
  else if (record.message !== undefined) {
    if (typeof record.message === "string") text = record.message;
    else if (isRecord(record.message)) {
      const content = record.message.content;
      if (typeof content === "string") text = content;
      else if (Array.isArray(content)) text = content.map(blockText).join("");
    }
  }
  if (text === undefined || text.trim().length === 0) {
    return { kind: "invalid", message: "no user prompt text in record" };
  }
  return { kind: "prompt", text };
}

export interface StreamJsonInputParse {
  prompts: string[];
  errors: string[];
  ended: boolean;
}

export function parseStreamJsonInput(raw: string): StreamJsonInputParse {
  const prompts: string[] = [];
  const errors: string[] = [];
  let ended = false;
  for (const line of raw.split(/\r?\n/)) {
    const event = parseStreamJsonInputLine(line);
    if (!event) continue;
    if (event.kind === "end") {
      ended = true;
      break;
    }
    if (event.kind === "invalid") {
      errors.push(event.message);
      continue;
    }
    prompts.push(event.text);
  }
  return { prompts, errors, ended };
}

export async function readStreamText(stream: NodeJS.ReadableStream): Promise<string> {
  let text = "";
  for await (const chunk of stream) {
    text += typeof chunk === "string" ? chunk : Buffer.from(chunk as Uint8Array).toString("utf8");
  }
  return text;
}
