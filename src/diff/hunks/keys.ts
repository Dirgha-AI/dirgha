/**
 * Keyboard input for the hunk review loop.
 *
 * `decodeReviewKey` maps one raw terminal chunk to a review action.
 * `KeyInput` is the injectable stream the loop consumes; tests use
 * `ArrayKeyInput`, the CLI uses `createStdinKeyInput`.
 */

export type ReviewKey =
  | "up"
  | "down"
  | "top"
  | "bottom"
  | "accept"
  | "reject"
  | "reset"
  | "accept-all"
  | "reject-all"
  | "apply"
  | "quit"
  | "help"
  | "unknown";

export function decodeReviewKey(chunk: string): ReviewKey {
  switch (chunk) {
    case "\x1b[A":
    case "k":
      return "up";
    case "\x1b[B":
    case "j":
      return "down";
    case "\x1b[H":
    case "g":
      return "top";
    case "\x1b[F":
    case "G":
      return "bottom";
    case "a":
    case " ":
      return "accept";
    case "r":
      return "reject";
    case "u":
      return "reset";
    case "A":
      return "accept-all";
    case "R":
      return "reject-all";
    case "\r":
    case "\n":
      return "apply";
    case "q":
    case "\x03":
      return "quit";
    case "?":
    case "h":
      return "help";
    case "\x1b":
      return "quit";
    default:
      return "unknown";
  }
}

export const REVIEW_HELP =
  "keys: j/k or arrows move · a accept · r reject · u reset · A accept all · R reject all · enter apply · q quit";

/** One review key name (as used by `--keys`) to a raw chunk. */
export function keyNameToChunk(name: string): string | undefined {
  switch (name.trim().toLowerCase()) {
    case "up":
      return "\x1b[A";
    case "down":
      return "\x1b[B";
    case "top":
      return "g";
    case "bottom":
      return "G";
    case "accept":
      return "a";
    case "reject":
      return "r";
    case "reset":
      return "u";
    case "accept-all":
      return "A";
    case "reject-all":
      return "R";
    case "apply":
    case "enter":
      return "\r";
    case "quit":
      return "q";
    case "help":
      return "?";
    default:
      return undefined;
  }
}

/** Parse a comma-separated `--keys` value into raw chunks. */
export function keysFromNames(value: string): string[] {
  const chunks: string[] = [];
  for (const name of value.split(",")) {
    if (!name.trim()) continue;
    const chunk = keyNameToChunk(name);
    if (chunk === undefined) {
      throw new Error(`unknown key name: ${name.trim()}`);
    }
    chunks.push(chunk);
  }
  return chunks;
}

/** Split a raw stdin chunk into individual key sequences. */
export function splitKeyChunks(raw: string): string[] {
  const chunks: string[] = [];
  let i = 0;
  while (i < raw.length) {
    if (raw[i] === "\x1b" && raw[i + 1] === "[") {
      let j = i + 2;
      while (j < raw.length && !/[A-Za-z~]/.test(raw[j]!)) j++;
      if (j < raw.length) j++;
      chunks.push(raw.slice(i, j));
      i = j;
    } else {
      chunks.push(raw[i]!);
      i++;
    }
  }
  return chunks;
}

export interface KeyInput {
  /** Next raw key chunk, or null at end of input. */
  next(): Promise<string | null>;
  /** Release any resources (raw mode, listeners). Idempotent. */
  close(): void;
}

/** Deterministic in-memory input used by tests and `--keys`. */
export class ArrayKeyInput implements KeyInput {
  private readonly chunks: string[];

  constructor(chunks: string[]) {
    this.chunks = [...chunks];
  }

  async next(): Promise<string | null> {
    return this.chunks.shift() ?? null;
  }

  close(): void {
    this.chunks.length = 0;
  }
}

/**
 * Raw-mode stdin input for the interactive CLI. Restores raw mode and
 * removes listeners on close, EOF or Ctrl-C (Ctrl-C is delivered as a
 * key chunk so the review loop can exit cleanly).
 */
export function createStdinKeyInput(
  stdin: NodeJS.ReadStream = process.stdin,
): KeyInput {
  const queue: string[] = [];
  const waiters: Array<(value: string | null) => void> = [];
  let closed = false;
  let rawMode = false;

  const push = (value: string | null): void => {
    if (closed && value !== null) return;
    const waiter = waiters.shift();
    if (waiter) waiter(value);
    else if (value !== null) queue.push(value);
  };

  const onData = (buf: Buffer | string): void => {
    for (const chunk of splitKeyChunks(buf.toString())) push(chunk);
  };
  const onEnd = (): void => {
    push(null);
    close();
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    stdin.off("data", onData);
    stdin.off("end", onEnd);
    stdin.off("close", onEnd);
    stdin.off("error", onEnd);
    if (rawMode) {
      try {
        stdin.setRawMode(false);
      } catch {
        /* best effort */
      }
    }
    try {
      stdin.pause();
    } catch {
      /* best effort */
    }
    while (waiters.length > 0) waiters.shift()!(null);
  };

  stdin.on("data", onData);
  stdin.once("end", onEnd);
  stdin.once("close", onEnd);
  stdin.once("error", onEnd);
  if (stdin.isTTY) {
    try {
      stdin.setRawMode(true);
      rawMode = true;
    } catch {
      rawMode = false;
    }
  }
  stdin.resume();

  return {
    next(): Promise<string | null> {
      if (queue.length > 0) return Promise.resolve(queue.shift()!);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => waiters.push(resolve));
    },
    close,
  };
}
