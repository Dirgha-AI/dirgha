/**
 * External editor integration ($VISUAL / $EDITOR).
 *
 * The editor command is parsed into argv tokens and launched with
 * `shell: false`; shell metacharacters in the configured value are never
 * interpreted. The prompt is written to a private temp file, the editor
 * runs against that file, and the edited contents are returned.
 */

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface EditorCommand {
  command: string;
  args: string[];
}

export class EditorUnavailableError extends Error {
  constructor(message = "No external editor configured ($VISUAL / $EDITOR)") {
    super(message);
    this.name = "EditorUnavailableError";
  }
}

/**
 * Split an editor command string into command + args. Supports single and
 * double quotes plus backslash escapes; performs no shell expansion or
 * command substitution.
 */
export function parseEditorCommand(spec: string): EditorCommand {
  const input = spec.trim();
  if (input === "") throw new EditorUnavailableError();
  const tokens: string[] = [];
  let current = "";
  let hasToken = false;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] as string;
    if (ch === "\u0000") {
      throw new Error("editor command contains a NUL byte");
    }
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i] as string;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 1;
      current += input[i] as string;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (quote !== null) {
    throw new Error("unterminated quote in editor command");
  }
  if (hasToken) tokens.push(current);
  const [command, ...args] = tokens;
  if (!command) throw new EditorUnavailableError();
  return { command, args };
}

export function resolveEditorCommand(opts: {
  editor?: string;
  env?: NodeJS.ProcessEnv;
} = {}): string {
  const env = opts.env ?? process.env;
  const candidate =
    opts.editor?.trim() ||
    env.VISUAL?.trim() ||
    env.EDITOR?.trim() ||
    "";
  if (!candidate) throw new EditorUnavailableError();
  return candidate;
}

export interface ExternalEditorOptions {
  editor?: string;
  env?: NodeJS.ProcessEnv;
  extension?: string;
  cwd?: string;
  timeoutMs?: number;
  /** stdio mode for the child editor (default "inherit"). */
  stdio?: "inherit" | "ignore";
  /** Injected for tests; defaults to spawnSync with shell:false. */
  run?: typeof spawnSync;
}

export interface ExternalEditorResult {
  text: string;
  changed: boolean;
  editor: string;
}

export async function editTextInExternalEditor(
  initial: string,
  opts: ExternalEditorOptions = {},
): Promise<ExternalEditorResult> {
  const spec = resolveEditorCommand(opts);
  const { command, args } = parseEditorCommand(spec);
  const extension = opts.extension ?? ".md";
  const dir = await mkdtemp(join(tmpdir(), "dirgha-editor-"));
  const file = join(dir, `prompt${extension}`);
  try {
    await writeFile(file, initial, { encoding: "utf8", mode: 0o600 });
    const run = opts.run ?? spawnSync;
    const result = run(command, [...args, file], {
      stdio: opts.stdio ?? "inherit",
      shell: false,
      env: opts.env ?? process.env,
      ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...(opts.timeoutMs !== undefined ? { timeout: opts.timeoutMs } : {}),
      encoding: "utf8",
    });
    if (result.error) {
      throw new Error(
        `failed to launch editor "${command}": ${result.error.message}`,
      );
    }
    if (result.status !== 0) {
      throw new Error(
        `editor exited with status ${String(result.status ?? "unknown")}`,
      );
    }
    const text = await readFile(file, "utf8");
    return { text, changed: text !== initial, editor: spec };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
