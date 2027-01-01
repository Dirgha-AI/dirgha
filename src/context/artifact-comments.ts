/**
 * Anchored comment threads on artifacts (Traycer parity: DE-10 / DE-20).
 *
 * A thread is anchored to a quoted span of the artifact text, carries
 * open/resolved state, and lives on disk beside the artifact as a Markdown
 * file under `<artifact dir>/.comments/<id>.md` so an agent can read it
 * directly. `anchorState` reports when the quoted text is no longer in the
 * artifact; `sendToBotDraft` builds the composer draft a "send to bot"
 * action hands to the agent (quote + whole thread).
 */

import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export type CommentStatus = "open" | "resolved";

export interface CommentMessage {
  author: string;
  body: string;
  createdAt: string;
}

export interface CommentAnchor {
  quote: string;
  /** Offset of the quote in the artifact when the thread was created. */
  start?: number;
}

export interface CommentThread {
  id: string;
  artifact: string;
  status: CommentStatus;
  anchor: CommentAnchor;
  messages: CommentMessage[];
  createdAt: string;
  updatedAt: string;
}

/** `anchored` while the quoted text is still in the artifact. */
export function anchorState(
  thread: CommentThread,
  artifactText: string,
): "anchored" | "missing" {
  return artifactText.includes(thread.anchor.quote) ? "anchored" : "missing";
}

/** The composer draft a "send to bot" action hands to the agent. */
export function sendToBotDraft(thread: CommentThread): string {
  const lines = [
    `Comment on ${thread.artifact} (${thread.id}, ${thread.status})`,
    `> ${thread.anchor.quote}`,
    "",
  ];
  for (const message of thread.messages) {
    lines.push(`${message.author}: ${message.body}`);
  }
  return lines.join("\n");
}

function frontmatter(thread: CommentThread): string {
  return [
    "---",
    `id: ${thread.id}`,
    `artifact: ${JSON.stringify(thread.artifact)}`,
    `status: ${thread.status}`,
    `anchor: ${JSON.stringify(thread.anchor.quote)}`,
    ...(thread.anchor.start !== undefined
      ? [`anchorStart: ${thread.anchor.start}`]
      : []),
    `createdAt: ${thread.createdAt}`,
    `updatedAt: ${thread.updatedAt}`,
    "---",
  ].join("\n");
}

function renderThread(thread: CommentThread): string {
  const body = thread.messages
    .map((message) => `### ${message.author} · ${message.createdAt}\n${message.body}\n`)
    .join("\n");
  return `${frontmatter(thread)}\n\n${body}`;
}

function parseThread(raw: string): CommentThread | undefined {
  if (!raw.startsWith("---\n")) return undefined;
  const end = raw.indexOf("\n---\n", 4);
  if (end === -1) return undefined;
  const fields = new Map<string, string>();
  for (const line of raw.slice(4, end).split("\n")) {
    const at = line.indexOf(": ");
    if (at > 0) fields.set(line.slice(0, at), line.slice(at + 2));
  }
  const id = fields.get("id");
  const artifact = fields.get("artifact");
  const anchor = fields.get("anchor");
  const createdAt = fields.get("createdAt");
  const updatedAt = fields.get("updatedAt");
  const status = fields.get("status");
  if (!id || !artifact || !anchor || !createdAt || !updatedAt) return undefined;
  if (status !== "open" && status !== "resolved") return undefined;
  const startField = fields.get("anchorStart");
  const messages: CommentMessage[] = [];
  for (const block of raw.slice(end + 5).split(/\n### /).slice(1)) {
    const newline = block.indexOf("\n");
    const [author, ts] = block.slice(0, newline).split(" · ");
    if (newline < 0 || !author || !ts) continue;
    messages.push({ author, body: block.slice(newline + 1).trimEnd(), createdAt: ts });
  }
  return {
    id,
    artifact: JSON.parse(artifact) as string,
    status,
    anchor: {
      quote: JSON.parse(anchor) as string,
      ...(startField !== undefined && Number.isFinite(Number(startField))
        ? { start: Number(startField) }
        : {}),
    },
    messages,
    createdAt,
    updatedAt,
  };
}

/** Every thread in a `.comments` directory, oldest first. */
export async function listCommentThreads(
  commentsDir: string,
  status: CommentStatus | "all" = "all",
): Promise<CommentThread[]> {
  const names = (await readdir(commentsDir).catch(() => [] as string[])).filter(
    (name) => name.endsWith(".md"),
  );
  const threads: CommentThread[] = [];
  for (const name of names) {
    const raw = await readFile(join(commentsDir, name), "utf8").catch(
      () => undefined,
    );
    const thread = raw === undefined ? undefined : parseThread(raw);
    if (thread && (status === "all" || thread.status === status)) {
      threads.push(thread);
    }
  }
  return threads.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export interface CreateCommentInput {
  quote: string;
  body: string;
  author?: string;
  start?: number;
  now?: string;
}

/** Comment threads for one artifact, persisted under `<dir>/.comments/`. */
export class CommentStore {
  readonly dir: string;

  constructor(private readonly artifactPath: string) {
    this.dir = join(dirname(artifactPath), ".comments");
  }

  async list(status: CommentStatus | "all" = "all"): Promise<CommentThread[]> {
    return (await listCommentThreads(this.dir, status)).filter(
      (thread) => thread.artifact === basename(this.artifactPath),
    );
  }

  async read(id: string): Promise<CommentThread | undefined> {
    if (!/^[a-zA-Z0-9-]+$/.test(id)) return undefined;
    const raw = await readFile(join(this.dir, `${id}.md`), "utf8").catch(
      () => undefined,
    );
    return raw === undefined ? undefined : parseThread(raw);
  }

  async create(input: CreateCommentInput): Promise<CommentThread> {
    const now = input.now ?? new Date().toISOString();
    const thread: CommentThread = {
      id: `c-${randomUUID().slice(0, 8)}`,
      artifact: basename(this.artifactPath),
      status: "open",
      anchor: {
        quote: input.quote,
        ...(input.start !== undefined ? { start: input.start } : {}),
      },
      messages: [
        { author: input.author ?? "human", body: input.body, createdAt: now },
      ],
      createdAt: now,
      updatedAt: now,
    };
    await this.save(thread);
    return thread;
  }

  async reply(
    id: string,
    body: string,
    author = "agent",
    now = new Date().toISOString(),
  ): Promise<CommentThread> {
    const thread = await this.require(id);
    thread.messages.push({ author, body, createdAt: now });
    thread.updatedAt = now;
    await this.save(thread);
    return thread;
  }

  async setStatus(
    id: string,
    status: CommentStatus,
    now = new Date().toISOString(),
  ): Promise<CommentThread> {
    const thread = await this.require(id);
    thread.status = status;
    thread.updatedAt = now;
    await this.save(thread);
    return thread;
  }

  private async require(id: string): Promise<CommentThread> {
    const thread = await this.read(id);
    if (!thread) throw new Error(`No comment thread "${id}" for ${basename(this.artifactPath)}`);
    return thread;
  }

  private async save(thread: CommentThread): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    await writeFile(join(this.dir, `${thread.id}.md`), renderThread(thread), "utf8");
  }
}
