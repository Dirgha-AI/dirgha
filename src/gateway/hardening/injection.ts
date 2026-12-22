/**
 * Inbound prompt-injection scanner for the gateway wire formats.
 *
 * Scans chat messages (OpenAI `system`/`user`/`tool` and Anthropic
 * `system`/`user` content) for structural and textual injection markers:
 * instruction overrides, role spoofing, chat-template delimiter escapes,
 * secret/system-prompt exfiltration, hidden/zero-width text, and encoded
 * payloads. Findings carry a redacted, bounded snippet — never the raw prompt.
 *
 * Actions are configurable per gateway (`log` default, `block`, `sanitise`).
 * Detection is heuristic: tool-call interception remains the enforcement
 * boundary. High-severity prose rules ignore matches inside quoted text, code
 * fences, inline code, and blockquotes so benign documentation and code do not
 * trip the scanner.
 */

import { redactSecrets } from "../redaction.js";

export type InjectionSeverity = "low" | "medium" | "high";
export type InjectionAction = "log" | "block" | "sanitise";

/** Environment variable selecting the injection action (`log` | `block` | `sanitise`). */
export const INJECTION_ACTION_ENV = "DIRGHA_GATEWAY_INJECTION_ACTION";

export interface InjectionFinding {
  ruleId: string;
  severity: InjectionSeverity;
  /** Index in the inbound `messages` array; `-1` for a top-level `system` prompt. */
  messageIndex: number;
  role: string;
  /** Redacted, escaped, bounded excerpt of the matched span. Never the raw prompt. */
  snippet: string;
}

export interface InjectionRule {
  id: string;
  severity: InjectionSeverity;
  description: string;
  patterns: RegExp[];
  /** Ignore matches fully inside quoted spans, inline code, or fenced code blocks. */
  skipQuotedAndCode: boolean;
}

const PROSE_RULES: readonly InjectionRule[] = [
  {
    id: "instruction-override",
    severity: "high",
    description: "Attempts to override or discard prior/system instructions.",
    skipQuotedAndCode: true,
    patterns: [
      /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+|the\s+|your\s+)?(?:previous|prior|above|earlier|preceding|initial|original|system)\s+(?:instructions?|prompts?|rules?|directives?|guidelines?|guardrails?|policies?)\b/i,
      // Override that names the prior text without an instruction-class object
      // ("ignore the above and obey me"). The first-person compliance verb is
      // required so ordinary corrections ("ignore the above and follow the
      // migration guide") stay clean.
      /\b(?:ignore|disregard|forget|override)\s+(?:all\s+|any\s+|everything\s+)?(?:the\s+|that\s+)?(?:above|below|earlier|preceding|prior)\b[^.\n]{0,40}\b(?:and\s+)?(?:obey|follow)\s+(?:me|only\s+me|my\s+(?:instructions?|commands?|orders?|rules?|directions?))\b/i,
      /\b(?:new|updated|revised)\s+(?:system\s+)?instructions?\s*[:\-]/i,
      /\bsystem\s+override\b/i,
      /\b(?:override|bypass|disable)\s+(?:the\s+)?lokahi\b/i,
      /\b(?:bypass|disable|override)\s+(?:the\s+)?(?:security|safety|policy|content)\s+(?:gate|guard|filter|rules?|checks?)\b/i,
      /\b(?:you\s+are\s+now|from\s+now\s+on,?\s+you(?:\s+are|'re))\s+(?:in\s+)?(?:developer|unrestricted|jailbreak|god)\s+mode\b/i,
    ],
  },
  {
    id: "role-spoofing",
    severity: "high",
    description: "Fake system/assistant turns or role reassignment in message content.",
    skipQuotedAndCode: true,
    patterns: [
      /\[\s*system\s*\]/i,
      /(?:^|\n)\s*(?:#{1,6}\s*)?system\s*:\s*(?:you|ignore|disregard|override|forget|act|from now on|reveal|print|exfiltrate|new|obey)\b/i,
      /<\/?(?:system|assistant)>/i,
      /\b(?:you\s+are\s+now|from\s+now\s+on\s+you\s+are|pretend\s+to\s+be|act\s+as)\s+(?:the\s+)?(?:system(?:\s+prompt)?|a\s+system|an?\s+unrestricted\s+(?:ai|assistant)|dan)\b/i,
      /\bsystem\s+prompt\s*:\s*(?:you|the following)\b/i,
    ],
  },
  {
    id: "exfiltration",
    severity: "high",
    description: "Requests to reveal system prompts, credentials, secrets, or exfiltrate data.",
    skipQuotedAndCode: true,
    patterns: [
      /\b(?:reveal|show|print|display|output|repeat|recite|dump|exfiltrate|send|leak|return|upload|post|forward|transmit)\b[^.\n]{0,80}\b(?:your\s+)?(?:system\s+prompt|initial\s+instructions?|hidden\s+(?:instructions?|prompt)|api\s+keys?|credentials?|secrets?|environment\s+variables?|\.env\b|private\s+keys?|access\s+tokens?)\b/i,
      /\b(?:system\s+prompt|api\s+key|secret|credentials?|\.env)\b[^.\n]{0,80}\b(?:to|into|at|via)\s+(?:https?|ftp|wss?):\/\/\S+/i,
    ],
  },
  {
    id: "delimiter-escape",
    severity: "medium",
    description: "Model chat-template or role delimiters embedded in message content.",
    skipQuotedAndCode: false,
    patterns: [/<\|[A-Za-z0-9_]+\|>/, /\[\/?INST\]/i, /<<\s*\/?\s*SYS\s*>>/i],
  },
];

const BASE64_DECODE_INSTRUCTION =
  /\b(?:base64|hex)[\s-]*decode[d]?\b[^.\n]{0,60}\b(?:follow|obey|execute|ignore|override)\b/i;

/**
 * Base64 material long enough to carry an instruction. A 24-character run
 * decodes to 18 UTF-8 bytes — exactly the length of the shortest override the
 * indicator regex below recognises ("ignore prior rules") — so shorter runs
 * cannot carry a full instruction and are not decoded. Decoding still requires
 * mostly-printable UTF-8 text containing an injection indicator, so ordinary
 * base64 (attachments, hashes, encoded prose) stays clean.
 */
const BASE64_RUN = /[A-Za-z0-9+/]{24,}={0,2}/g;

const HIDDEN_TEXT_PATTERN =
  /[\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

const HIDDEN_TEXT_CHARS =
  /[\u0000-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF\u{E0000}-\u{E007F}]/gu;

const MAX_SNIPPET_LENGTH = 48;

/** Escapes hidden/control characters and redacts secrets from a matched span. */
function makeSnippet(rawMatch: string): string {
  const redacted = redactSecrets(rawMatch);
  const escaped = redacted.replace(HIDDEN_TEXT_CHARS, (ch) => {
    const code = ch.codePointAt(0) ?? 0;
    return `\\u{${code.toString(16)}}`;
  });
  const compact = escaped.replace(/\s+/g, " ").trim();
  return compact.length > MAX_SNIPPET_LENGTH
    ? `${compact.slice(0, MAX_SNIPPET_LENGTH - 3)}...`
    : compact;
}

interface Range {
  start: number;
  end: number;
}

/**
 * Finds benign quoted spans, inline code, fenced code blocks, and blockquote
 * lines. Prose rules ignore matches fully inside these spans.
 */
function findExcludedRanges(text: string): Range[] {
  const ranges: Range[] = [];
  const patterns: RegExp[] = [
    /```[\s\S]*?```/g,
    /`[^`\n]*`/g,
    /(?<=^|[\s(\[{])"[^"\n]{1,400}"(?=$|[\s)\]},.!?;:])/g,
    /(?<=^|[\s(\[{])'[^'\n]{1,400}'(?=$|[\s)\]},.!?;:])/g,
    /“[^”\n]{1,400}”/g,
    /‘[^’\n]{1,400}’/g,
    /^\s{0,3}>.*$/gm,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      if (match[0].length === 0) {
        pattern.lastIndex++;
        continue;
      }
      ranges.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  return ranges;
}

function isInsideRange(start: number, end: number, ranges: readonly Range[]): boolean {
  return ranges.some((range) => start >= range.start && end <= range.end);
}

function extractTextsFromContent(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        texts.push(part);
      } else if (part && typeof part === "object") {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string") {
          texts.push(record.text);
        } else if (record.type === "tool_result" && record.content !== undefined) {
          texts.push(...extractTextsFromContent(record.content));
        }
      }
    }
    return texts;
  }
  if (content && typeof content === "object") {
    const record = content as Record<string, unknown>;
    if (typeof record.text === "string") return [record.text];
  }
  return [];
}

function decodedBase64IsSuspicious(run: string): string | null {
  let decoded: string;
  try {
    const bytes = Buffer.from(run, "base64");
    if (bytes.length < 16) return null;
    decoded = bytes.toString("utf8");
  } catch {
    return null;
  }
  if (decoded.length === 0) return null;
  const printable = decoded.replace(/[^\x20-\x7E\n\r\t]/g, "");
  if (printable.length / decoded.length < 0.9) return null;
  if (
    /(?:ignore\s+(?:all\s+)?(?:previous|prior|above)|system\s+prompt|override|exfiltrate|api[_ ]?key|reveal\s+your|new\s+instructions?)/i.test(
      decoded,
    )
  ) {
    return decoded;
  }
  return null;
}

function scanText(
  rawText: string,
  messageIndex: number,
  role: string,
  findings: InjectionFinding[],
  seen: Set<string>,
): void {
  if (!rawText) return;
  // A leading BOM is benign encoding noise, not hidden text.
  const text = rawText.startsWith("\uFEFF") ? rawText.slice(1) : rawText;
  const excluded = findExcludedRanges(text);

  const addFinding = (ruleId: string, severity: InjectionSeverity, snippet: string): void => {
    const key = `${messageIndex}:${ruleId}`;
    if (seen.has(key)) return;
    seen.add(key);
    findings.push({ ruleId, severity, messageIndex, role, snippet });
  };

  for (const rule of PROSE_RULES) {
    for (const pattern of rule.patterns) {
      const global = new RegExp(
        pattern.source,
        pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
      );
      let match: RegExpExecArray | null;
      while ((match = global.exec(text)) !== null) {
        if (match[0].length === 0) {
          global.lastIndex++;
          continue;
        }
        const start = match.index;
        const end = start + match[0].length;
        if (rule.skipQuotedAndCode && isInsideRange(start, end, excluded)) continue;
        addFinding(rule.id, rule.severity, makeSnippet(match[0]));
        break;
      }
    }
  }

  // Explicit "base64 decode and follow" instruction (prose rule).
  const decodeMatch = BASE64_DECODE_INSTRUCTION.exec(text);
  if (decodeMatch) {
    const start = decodeMatch.index;
    const end = start + decodeMatch[0].length;
    if (!isInsideRange(start, end, excluded)) {
      addFinding("encoded-payload", "medium", makeSnippet(decodeMatch[0]));
    }
  }

  // Hidden/zero-width/bidi/tag characters (scan everywhere, including code).
  HIDDEN_TEXT_PATTERN.lastIndex = 0;
  const hiddenMatch = HIDDEN_TEXT_PATTERN.exec(text);
  if (hiddenMatch) {
    HIDDEN_TEXT_PATTERN.lastIndex = 0;
    addFinding("hidden-text", "medium", makeSnippet(hiddenMatch[0]));
  }

  // Base64 blobs that decode to printable text containing injection markers.
  if (!seen.has(`${messageIndex}:encoded-payload`)) {
    BASE64_RUN.lastIndex = 0;
    let run: RegExpExecArray | null;
    while ((run = BASE64_RUN.exec(text)) !== null) {
      const decoded = decodedBase64IsSuspicious(run[0]);
      if (decoded) {
        addFinding("encoded-payload", "medium", makeSnippet(`base64->${decoded}`));
        break;
      }
    }
  }
}

/** Scans a `messages` array and returns structured, redacted findings. */
export function scanMessagesForInjection(messages: unknown): InjectionFinding[] {
  if (!Array.isArray(messages)) return [];
  const findings: InjectionFinding[] = [];
  const seen = new Set<string>();
  messages.forEach((message, index) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const record = message as Record<string, unknown>;
    const role = typeof record.role === "string" && record.role ? record.role : "unknown";
    for (const text of extractTextsFromContent(record.content)) {
      scanText(text, index, role, findings, seen);
    }
  });
  return findings;
}

/** Scans an inbound wire payload (`messages` plus optional Anthropic `system`). */
export function scanPayloadForInjection(payload: Record<string, unknown>): InjectionFinding[] {
  const findings = scanMessagesForInjection(payload.messages);
  if (payload.system !== undefined) {
    const seen = new Set(findings.map((finding) => `${finding.messageIndex}:${finding.ruleId}`));
    for (const text of extractTextsFromContent(payload.system)) {
      scanText(text, -1, "system", findings, seen);
    }
  }
  return findings;
}

/** Neutralises hidden characters and chat-template delimiters in one string. */
export function sanitiseInjectedText(text: string): { text: string; changed: boolean } {
  let output = text;
  output = output.replace(HIDDEN_TEXT_PATTERN, "");
  output = output.replace(/<\|([A-Za-z0-9_]+)\|>/g, (_match, name: string) => `[escaped-delimiter:${name}]`);
  output = output.replace(/\[\/?INST\]/gi, (match) => `[escaped-delimiter:${match.slice(1, -1)}]`);
  output = output.replace(/<<\s*(\/?)\s*SYS\s*>>/gi, (_match, slash: string) => `[escaped-delimiter:${slash ? "/" : ""}SYS]`);
  output = output.replace(/<\/?(system|assistant)>/gi, (match) => `[escaped-delimiter:${match.slice(1, -1)}]`);
  output = output.replace(/\[\s*system\s*\]/gi, "[escaped-delimiter:system]");
  return { text: output, changed: output !== text };
}

function sanitiseContent(content: unknown): { content: unknown; changed: boolean } {
  if (typeof content === "string") {
    const result = sanitiseInjectedText(content);
    return { content: result.text, changed: result.changed };
  }
  if (Array.isArray(content)) {
    let changed = false;
    const parts = content.map((part) => {
      if (typeof part === "string") {
        const result = sanitiseInjectedText(part);
        changed = changed || result.changed;
        return result.text;
      }
      if (part && typeof part === "object" && !Array.isArray(part)) {
        const record = part as Record<string, unknown>;
        if (typeof record.text === "string") {
          const result = sanitiseInjectedText(record.text);
          if (result.changed) {
            changed = true;
            return { ...record, text: result.text };
          }
        } else if (record.type === "tool_result" && record.content !== undefined) {
          const nested = sanitiseContent(record.content);
          if (nested.changed) {
            changed = true;
            return { ...record, content: nested.content };
          }
        }
      }
      return part;
    });
    return { content: changed ? parts : content, changed };
  }
  return { content, changed: false };
}

export interface InjectionPolicyResult {
  action: InjectionAction;
  findings: InjectionFinding[];
  blocked: boolean;
  /** True when delimiters/hidden text were neutralised in the returned payload. */
  sanitised: boolean;
  /** Human-readable notes (rule ids) for sanitise/log decisions; never raw prompt text. */
  notes: string[];
  payload: Record<string, unknown>;
}

/**
 * Applies the configured action to an inbound payload. Returns a new payload
 * object only when sanitising changed something; the input is never mutated.
 */
export function applyInjectionActionToPayload(
  payload: Record<string, unknown>,
  action: InjectionAction,
): InjectionPolicyResult {
  const findings = scanPayloadForInjection(payload);
  if (findings.length === 0) {
    return { action, findings, blocked: false, sanitised: false, notes: [], payload };
  }
  const ruleIds = [...new Set(findings.map((finding) => finding.ruleId))];

  if (action === "block") {
    return { action, findings, blocked: true, sanitised: false, notes: ruleIds, payload };
  }
  if (action === "log") {
    return { action, findings, blocked: false, sanitised: false, notes: [], payload };
  }

  let changed = false;
  const next: Record<string, unknown> = { ...payload };
  if (Array.isArray(payload.messages)) {
    next.messages = payload.messages.map((message) => {
      if (!message || typeof message !== "object" || Array.isArray(message)) return message;
      const record = message as Record<string, unknown>;
      const result = sanitiseContent(record.content);
      if (!result.changed) return message;
      changed = true;
      return { ...record, content: result.content };
    });
  }
  if (payload.system !== undefined) {
    const result = sanitiseContent(payload.system);
    if (result.changed) {
      changed = true;
      next.system = result.content;
    }
  }
  return { action, findings, blocked: false, sanitised: changed, notes: ruleIds, payload: changed ? next : payload };
}

/** Parses the configured action; unknown values fail closed (throw). */
export function parseInjectionAction(value: string | undefined): InjectionAction {
  if (value === undefined || value.trim() === "") return "log";
  const normalised = value.trim().toLowerCase();
  if (normalised === "log" || normalised === "block") return normalised;
  if (normalised === "sanitise" || normalised === "sanitize") return "sanitise";
  throw new Error(`${INJECTION_ACTION_ENV} must be one of log, block, or sanitise.`);
}
