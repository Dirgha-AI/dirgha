/**
 * Model picker state machine — shared by the Ink TUI picker and the plain
 * readline picker so both surfaces behave identically.
 *
 * Keys:
 *   printable char   extend the filter query (live, ranked fuzzy match)
 *   ↑ / ↓            move the cursor
 *   j / k            move the cursor while the query is empty; once the query
 *                    is non-empty they are ordinary filter characters. At the
 *                    top, `k` starts a query with "k" (so typing "kimi" works
 *                    from the initial state); at the bottom, `j` does the same.
 *   Ctrl-P / Ctrl-N / Ctrl-K   move the cursor at any time
 *   PgUp / PgDn / Home / End   jump
 *   Enter            pick the highlighted model
 *   Esc              clear a non-empty query, otherwise cancel
 *   Ctrl-C           cancel
 *   Backspace        delete the last query character
 *   Ctrl-U           clear the query
 *   Tab              complete the query to the highlighted model id
 *   1-9              pick by position while the query is empty
 */

import {
  filterModels,
  type FilterOptions,
  type ModelChoice,
  type ModelMatch,
} from "../intelligence/model-search.js";

export interface PickerKeyFlags {
  up?: boolean;
  down?: boolean;
  left?: boolean;
  right?: boolean;
  enter?: boolean;
  escape?: boolean;
  backspace?: boolean;
  delete?: boolean;
  tab?: boolean;
  pageUp?: boolean;
  pageDown?: boolean;
  home?: boolean;
  end?: boolean;
  ctrl?: boolean;
  meta?: boolean;
}

export interface PickerInput {
  ch: string;
  key: PickerKeyFlags;
}

export interface PickerState {
  query: string;
  cursor: number;
  scrollOffset: number;
  pageSize: number;
  rows: ModelMatch[];
  done: boolean;
  cancelled: boolean;
  selectedId: string | null;
}

export interface PickerControllerOptions extends FilterOptions {
  pageSize?: number;
}

const PRINTABLE = /^[\w@\-./:+ ]$/;

function isPrintable(ch: string): boolean {
  return ch.length === 1 && PRINTABLE.test(ch);
}

/** Normalise Ink's `useInput(ch, key)` into the shared PickerInput shape. */
export function pickerInputFromInk(
  ch: string,
  key: Record<string, unknown>,
): PickerInput {
  const k = key as {
    upArrow?: boolean;
    downArrow?: boolean;
    leftArrow?: boolean;
    rightArrow?: boolean;
    return?: boolean;
    escape?: boolean;
    backspace?: boolean;
    delete?: boolean;
    tab?: boolean;
    pageUp?: boolean;
    pageDown?: boolean;
    home?: boolean;
    end?: boolean;
    ctrl?: boolean;
    meta?: boolean;
  };
  const isEnter =
    k.return === true ||
    ch === "\n" ||
    ch === "\r" ||
    (ch === "" &&
      !k.escape &&
      !k.upArrow &&
      !k.downArrow &&
      !k.leftArrow &&
      !k.rightArrow &&
      !k.tab &&
      !k.backspace &&
      !k.delete &&
      !k.ctrl &&
      !k.meta &&
      !k.pageUp &&
      !k.pageDown &&
      !k.home &&
      !k.end);
  return {
    ch: ch === "\n" || ch === "\r" ? "" : ch,
    key: {
      up: k.upArrow === true,
      down: k.downArrow === true,
      left: k.leftArrow === true,
      right: k.rightArrow === true,
      enter: isEnter,
      escape: k.escape === true,
      backspace: k.backspace === true,
      delete: k.delete === true,
      tab: k.tab === true,
      pageUp: k.pageUp === true,
      pageDown: k.pageDown === true,
      home: k.home === true,
      end: k.end === true,
      ctrl: k.ctrl === true,
      meta: k.meta === true,
    },
  };
}

const READLINE_KEY_MAP: Record<string, keyof PickerKeyFlags> = {
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  return: "enter",
  enter: "enter",
  escape: "escape",
  backspace: "backspace",
  delete: "delete",
  tab: "tab",
  pageup: "pageUp",
  pagedown: "pageDown",
  home: "home",
  end: "end",
};

/** Normalise Node readline's `keypress(str, key)` into PickerInput. */
export function pickerInputFromReadline(
  str: string | undefined,
  key: Record<string, unknown> | undefined,
): PickerInput {
  const k = key ?? {};
  const name = typeof k.name === "string" ? k.name : "";
  const ctrl = k.ctrl === true;
  const meta = k.meta === true;
  const flags: PickerKeyFlags = { ctrl, meta };
  const mapped = READLINE_KEY_MAP[name];
  if (mapped) flags[mapped] = true;
  let ch = "";
  if (ctrl) {
    if (name === "u" || str === "\x15") ch = "u";
    else if (name === "j" || str === "\n") ch = "j";
    else if (name === "k" || str === "\x0b") ch = "k";
    else if (name === "n" || str === "\x0e") ch = "n";
    else if (name === "p" || str === "\x10") ch = "p";
    else if (name === "c" || str === "\x03") ch = "c";
  } else if (!meta && !mapped && typeof str === "string" && str.length === 1) {
    ch = str;
  }
  return { ch, key: flags };
}

export class ModelPickerController {
  readonly models: readonly ModelChoice[];
  readonly opts: PickerControllerOptions;
  state: PickerState;

  constructor(models: readonly ModelChoice[], opts: PickerControllerOptions = {}) {
    this.models = models;
    this.opts = opts;
    this.state = this.freshState("");
  }

  private freshState(query: string): PickerState {
    const rows = filterModels(this.models, query, this.opts);
    const pageSize = Math.max(1, Math.floor(this.opts.pageSize ?? 10));
    return {
      query,
      cursor: 0,
      scrollOffset: 0,
      pageSize,
      rows,
      done: false,
      cancelled: false,
      selectedId: null,
    };
  }

  get selected(): ModelMatch | undefined {
    return this.state.rows[this.state.cursor];
  }

  get visibleRows(): ModelMatch[] {
    const { rows, scrollOffset, pageSize } = this.state;
    return rows.slice(scrollOffset, scrollOffset + pageSize);
  }

  setPageSize(size: number): PickerState {
    const pageSize = Math.max(1, Math.floor(size));
    const state = { ...this.state, pageSize };
    this.state = this.withScroll(state, state.cursor);
    return this.state;
  }

  private withScroll(state: PickerState, cursor: number): PickerState {
    const maxCursor = Math.max(0, state.rows.length - 1);
    const clamped = Math.min(Math.max(0, cursor), maxCursor);
    let scrollOffset = state.scrollOffset;
    if (clamped < scrollOffset) scrollOffset = clamped;
    if (clamped >= scrollOffset + state.pageSize) {
      scrollOffset = clamped - state.pageSize + 1;
    }
    const maxOffset = Math.max(0, state.rows.length - state.pageSize);
    scrollOffset = Math.min(Math.max(0, scrollOffset), maxOffset);
    return { ...state, cursor: clamped, scrollOffset };
  }

  private setQuery(query: string): PickerState {
    const rows = filterModels(this.models, query, this.opts);
    this.state = {
      ...this.state,
      query,
      rows,
      cursor: 0,
      scrollOffset: 0,
    };
    return this.state;
  }

  private moveCursor(next: number): PickerState {
    this.state = this.withScroll(this.state, next);
    return this.state;
  }

  private pick(match: ModelMatch | undefined): PickerState {
    if (!match) return this.state;
    this.state = {
      ...this.state,
      done: true,
      cancelled: false,
      selectedId: match.model.id,
    };
    return this.state;
  }

  handle(input: PickerInput): PickerState {
    if (this.state.done) return this.state;
    const { ch, key } = input;
    const { query, rows, cursor, pageSize } = this.state;

    if (key.ctrl && ch === "c") {
      this.state = { ...this.state, done: true, cancelled: true, selectedId: null };
      return this.state;
    }
    if (key.escape) {
      if (query.length > 0) return this.setQuery("");
      this.state = { ...this.state, done: true, cancelled: true, selectedId: null };
      return this.state;
    }
    if (key.enter) {
      return this.pick(rows[cursor]);
    }
    if (key.up || (key.ctrl && (ch === "p" || ch === "k"))) {
      return this.moveCursor(cursor - 1);
    }
    if (key.down || (key.ctrl && (ch === "n" || ch === "j"))) {
      return this.moveCursor(cursor + 1);
    }
    if (key.pageUp) return this.moveCursor(cursor - pageSize);
    if (key.pageDown) return this.moveCursor(cursor + pageSize);
    if (key.home) return this.moveCursor(0);
    if (key.end) return this.moveCursor(rows.length - 1);
    if (key.backspace || key.delete) {
      if (query.length > 0) return this.setQuery(query.slice(0, -1));
      return this.state;
    }
    if (key.ctrl && ch === "u") {
      if (query.length > 0) return this.setQuery("");
      return this.state;
    }
    if (key.tab) {
      const selected = rows[cursor];
      if (selected && query !== selected.model.id) {
        return this.setQuery(selected.model.id);
      }
      return this.state;
    }
    if (ch && /^[1-9]$/.test(ch) && query.length === 0) {
      const index = Number(ch) - 1;
      if (index < rows.length) return this.pick(rows[index]);
      return this.state;
    }
    if (ch === "j" || ch === "k") {
      if (query.length === 0) {
        if (ch === "j" && cursor < rows.length - 1) {
          return this.moveCursor(cursor + 1);
        }
        if (ch === "k" && cursor > 0) {
          return this.moveCursor(cursor - 1);
        }
      }
      return this.setQuery(query + ch);
    }
    if (isPrintable(ch) && !key.ctrl && !key.meta) {
      return this.setQuery(query + ch);
    }
    return this.state;
  }
}
