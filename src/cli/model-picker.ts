/**
 * Plain-TTY model picker — readline keypress events + ANSI, no extra
 * dependencies. Used by the readline REPL (`/model`, `/models`) and by
 * `dirgha models list` when stdout is a TTY.
 *
 * The Ink TUI uses its own component (`src/tui/ink/components/ModelPicker.tsx`)
 * over the same state machine (`model-picker-state.ts`), so filtering, ranking
 * and key handling are identical on both surfaces.
 */

import { emitKeypressEvents, type Interface } from "node:readline";
import {
  formatModelPrice,
  type ModelChoice,
  type ModelMatch,
} from "../intelligence/model-search.js";
import {
  ModelPickerController,
  pickerInputFromReadline,
  type PickerControllerOptions,
} from "./model-picker-state.js";

export interface RunModelPickerOptions extends PickerControllerOptions {
  models: readonly ModelChoice[];
  currentModel?: string;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  /** Escape-sequence timeout for keypress parsing (ms). */
  escapeCodeTimeout?: number;
}

export interface ModelPickerResult {
  id: string | null;
  cancelled: boolean;
  /** Reasoning-effort variant cycled with Ctrl+T for the picked model, if any. */
  variant?: string | null;
}

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g;

export function stripPickerAnsi(input: string): string {
  return input.replace(ANSI, "");
}

function visibleLength(text: string): number {
  return stripPickerAnsi(text).length;
}

function truncate(text: string, width: number): string {
  if (width <= 0) return "";
  if (text.length <= width) return text;
  if (width === 1) return "…";
  return `${text.slice(0, width - 1)}…`;
}

function padEndVisible(text: string, width: number): string {
  const len = visibleLength(text);
  return len >= width ? text : text + " ".repeat(width - len);
}

function padStartVisible(text: string, width: number): string {
  const len = visibleLength(text);
  return len >= width ? text : " ".repeat(width - len) + text;
}

interface Paint {
  (code: string, text: string): string;
}

function makePaint(color: boolean): Paint {
  if (!color) return (_code, text) => text;
  return (code, text) => `\x1b[${code}m${text}\x1b[0m`;
}

const BOLD = "1";
const DIM = "2";
const CYAN = "36";
const GREEN = "32";
const YELLOW = "33";

function formatRow(
  match: ModelMatch,
  opts: {
    isCursor: boolean;
    isCurrent: boolean;
    width: number;
    paint: Paint;
    variant?: string;
  },
): string {
  const { isCursor, isCurrent, width, paint, variant } = opts;
  const m = match.model;
  const lead = isCursor ? "▸" : isCurrent ? "●" : " ";
  const leadStyled = isCursor
    ? paint(`${BOLD};${CYAN}`, lead)
    : isCurrent
      ? paint(GREEN, lead)
      : lead;
  const badgeStyled =
    (match.isDefault ? paint(YELLOW, "★") : " ") +
    (match.isRecent ? paint(CYAN, "↺") : " ");
  const provider = padEndVisible(truncate(m.provider, 10), 10);
  const price = padEndVisible(
    m.free ? "$0/$0" : formatModelPrice(m.inputPerM, m.outputPerM),
    14,
  );
  const tag = m.free ? paint(GREEN, "free") : "    ";
  const idWidth = Math.max(12, width - 36);
  const displayId = variant ? `${m.id}#${variant}` : m.id;
  const id = padEndVisible(truncate(displayId, idWidth), idWidth);
  const idStyled = isCursor ? paint(BOLD, id) : id;
  return `${leadStyled} ${badgeStyled} ${idStyled} ${paint(DIM, provider)} ${paint(DIM, price)} ${tag}`;
}

/** Variants a picked model accepts (from its catalogue metadata), if any. */
function modelVariants(model: ModelChoice): readonly string[] {
  const variants = (model as { variants?: unknown }).variants;
  return Array.isArray(variants) ? (variants as string[]) : [];
}

export interface FrameOptions {
  currentModel?: string;
  width?: number;
  color?: boolean;
  /** Reasoning-effort variant chosen per model id (Ctrl+T in the picker). */
  variantByModel?: ReadonlyMap<string, string>;
}

/** Render the picker's visible lines (header, rows, footer). */
export function buildPickerLines(
  controller: ModelPickerController,
  opts: FrameOptions = {},
): string[] {
  const width = Math.max(40, opts.width ?? 80);
  const color = opts.color ?? true;
  const paint = makePaint(color);
  const state = controller.state;
  const rows = state.rows;
  const total = rows.length;
  const start = state.scrollOffset;
  const end = Math.min(total, start + state.pageSize);
  const lines: string[] = [];

  const rangeLabel =
    total === 0
      ? state.query.trim().length > 0
        ? "no matches"
        : "0 models"
      : total <= state.pageSize
        ? `${total} model${total === 1 ? "" : "s"}`
        : `${start + 1}-${end} of ${total}`;
  const titleLeft = `${paint(BOLD, "Select model")}  ${paint(DIM, "★ default  ↺ recent  ● current")}`;
  lines.push(`${titleLeft}${padStartVisible(paint(DIM, rangeLabel), Math.max(0, width - visibleLength(titleLeft)))}`);

  const queryText = state.query.length > 0 ? state.query : "";
  const cursorBlock = paint(CYAN, "▏");
  const queryLeft = `${paint(CYAN, "❯")} ${queryText}${cursorBlock}`;
  const countLabel =
    state.query.trim().length > 0
      ? `${total} match${total === 1 ? "" : "es"}`
      : "";
  lines.push(`${queryLeft}${padStartVisible(paint(DIM, countLabel), Math.max(0, width - visibleLength(queryLeft)))}`);

  lines.push(paint(DIM, "─".repeat(width)));

  const visible = controller.visibleRows;
  if (total === 0) {
    const message =
      state.query.trim().length > 0
        ? `No models match "${state.query}".`
        : "No models available.";
    lines.push(paint(YELLOW, `  ${truncate(message, width - 2)}`));
    for (let i = 1; i < state.pageSize; i++) lines.push("");
  } else {
    for (let i = 0; i < state.pageSize; i++) {
      const match = visible[i];
      if (!match) {
        lines.push("");
        continue;
      }
      const absoluteIndex = start + i;
      lines.push(
        formatRow(match, {
          isCursor: absoluteIndex === state.cursor,
          isCurrent: Boolean(opts.currentModel && match.model.id === opts.currentModel),
          width,
          paint,
          variant: opts.variantByModel?.get(match.model.id),
        }),
      );
    }
  }

  lines.push(paint(DIM, "─".repeat(width)));
  const hints =
    "↑↓/j k move · type to filter · enter pick · ^T variant · tab complete · esc clear/cancel · ^U clear";
  lines.push(paint(DIM, truncate(hints, width)));
  return lines;
}

/**
 * Run the picker on a TTY. Resolves with the chosen id, or `{ id: null,
 * cancelled: true }` when the user pressed Esc on an empty query.
 */
export function runModelPicker(options: RunModelPickerOptions): Promise<ModelPickerResult> {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const termRows = Math.max(6, output.rows ?? 24);
  const termCols = Math.max(40, output.columns ?? 80);
  const color = !process.env.NO_COLOR && output.isTTY !== false;
  const controller = new ModelPickerController(options.models, {
    defaultModel: options.defaultModel,
    recentModels: options.recentModels,
    pageSize: Math.max(1, termRows - 6),
  });

  return new Promise<ModelPickerResult>((resolve) => {
    const wasRaw = (input as { isRaw?: boolean }).isRaw === true;
    const wasPaused =
      typeof input.isPaused === "function" ? input.isPaused() : false;
    emitKeypressEvents(input, {
      escapeCodeTimeout: options.escapeCodeTimeout ?? 500,
    } as unknown as Interface);
    if (typeof input.setRawMode === "function" && input.isTTY) {
      input.setRawMode(true);
    }
    if (wasPaused) input.resume();

    let lastLineCount = 0;
    let finished = false;
    const variantByModel = new Map<string, string>();

    /** Ctrl+T: cycle the highlighted model through its reasoning variants. */
    const cycleVariant = (): boolean => {
      const row = controller.selected;
      if (!row) return false;
      const variants = modelVariants(row.model);
      if (variants.length === 0) return false;
      const currentVariant = variantByModel.get(row.model.id);
      const next =
        currentVariant === undefined
          ? variants[0]
          : variants[variants.indexOf(currentVariant) + 1];
      if (next === undefined) variantByModel.delete(row.model.id);
      else variantByModel.set(row.model.id, next);
      return true;
    };

    const render = (): void => {
      const lines = buildPickerLines(controller, {
        currentModel: options.currentModel,
        width: termCols,
        color,
        variantByModel,
      });
      let out = "";
      if (lastLineCount > 0) out += `\x1b[${lastLineCount - 1}A\r`;
      out += lines
        .map((line) => `\x1b[2K${line}`)
        .join("\r\n");
      if (lines.length < lastLineCount) out += "\x1b[J";
      lastLineCount = lines.length;
      output.write(out);
    };

    const cleanup = (): void => {
      input.removeListener("keypress", onKeypress);
      output.removeListener("resize", onResize);
      if (lastLineCount > 0) {
        output.write(`\x1b[${lastLineCount - 1}A\r\x1b[J`);
      }
      output.write("\x1b[?25h");
      if (!wasRaw && typeof input.setRawMode === "function" && input.isTTY) {
        input.setRawMode(false);
      }
      if (wasPaused) input.pause();
    };

    const onKeypress = (
      str: string | undefined,
      key: Record<string, unknown> | undefined,
    ): void => {
      if (finished) return;
      const ctrlT =
        key?.ctrl === true &&
        (key["name"] === "t" || str === "\x14" || str === "t");
      if (ctrlT) {
        if (cycleVariant()) render();
        return;
      }
      const state = controller.handle(pickerInputFromReadline(str, key));
      if (state.done) {
        finished = true;
        cleanup();
        const variant = state.selectedId
          ? variantByModel.get(state.selectedId)
          : undefined;
        resolve(
          variant
            ? { id: state.selectedId, cancelled: state.cancelled, variant }
            : { id: state.selectedId, cancelled: state.cancelled },
        );
        return;
      }
      render();
    };

    const onResize = (): void => {
      controller.setPageSize(Math.max(1, Math.max(6, output.rows ?? 24) - 6));
      render();
    };

    input.on("keypress", onKeypress);
    output.on("resize", onResize);
    output.write("\x1b[?25l");
    render();
  });
}

/**
 * Run the picker with the caller's existing keypress listeners detached.
 *
 * The readline REPL keeps its own keypress listeners (line editing + Esc
 * handling) on stdin. They would echo keys and consume Enter while the
 * picker is open, so they are removed for the duration and restored after.
 */
export async function runModelPickerDetached(
  options: RunModelPickerOptions,
): Promise<ModelPickerResult> {
  const input = options.input ?? process.stdin;
  const saved = input.listeners("keypress") as Array<
    (...args: unknown[]) => void
  >;
  input.removeAllListeners("keypress");
  try {
    return await runModelPicker(options);
  } finally {
    for (const listener of saved) {
      input.on("keypress", listener as (...args: unknown[]) => void);
    }
  }
}
