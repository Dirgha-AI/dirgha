/**
 * work/tui.ts — keyboard-first terminal board for local work items.
 *
 * The reducer and renderer are pure so tests drive every key without a TTY;
 * `runWorkTui` wires them to raw stdin/stdout when a terminal is attached.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { emitKeypressEvents } from 'node:readline';
import { stdin as defaultInput, stdout as defaultOutput } from 'node:process';
import { buildBoard, formatBoardItem, type BoardColumn } from './board.js';
import { WORK_STATUS_LABELS, WORK_STATUS_ORDER } from './query.js';
import {
  workItemToMarkdown,
  type WorkActivityEntry,
  type WorkItem,
  type WorkItemFilter,
  type WorkItemProvider,
  type WorkItemSort,
  type WorkItemStatus,
} from './types.js';

export type TuiMode = 'board' | 'detail' | 'search' | 'comment' | 'help';

export interface TuiState {
  columns: BoardColumn[];
  columnIndex: number;
  rowIndex: number;
  mode: TuiMode;
  query: string;
  input: string;
  detail?: { item: WorkItem; activity: WorkActivityEntry[] };
  message?: string;
  quit: boolean;
}

export type TuiAction =
  | { type: 'quit' }
  | { type: 'refresh' }
  | { type: 'search'; query: string }
  | { type: 'set_status'; item: WorkItem; status: WorkItemStatus }
  | { type: 'comment'; item: WorkItem; body: string };

export interface TuiKey {
  name?: string;
  sequence?: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
}

export function createTuiState(columns: BoardColumn[], options: { query?: string; message?: string } = {}): TuiState {
  return {
    columns,
    columnIndex: 0,
    rowIndex: 0,
    mode: 'board',
    query: options.query ?? '',
    input: '',
    message: options.message,
    quit: false,
  };
}

export function selectedTuiItem(state: TuiState): WorkItem | undefined {
  const column = state.columns[state.columnIndex];
  if (!column) return undefined;
  return column.items[state.rowIndex];
}

export function updateTuiColumns(state: TuiState, columns: BoardColumn[], message?: string): TuiState {
  const columnIndex = Math.min(state.columnIndex, Math.max(0, columns.length - 1));
  const rowCount = columns[columnIndex]?.items.length ?? 0;
  const rowIndex = Math.min(state.rowIndex, Math.max(0, rowCount - 1));
  let detail = state.detail;
  if (detail) {
    const fresh = columns.flatMap((column) => column.items).find((item) => item.id === detail!.item.id);
    if (fresh) detail = { ...detail, item: fresh };
  }
  return { ...state, columns, columnIndex, rowIndex, detail, message: message ?? state.message };
}

function nextStatus(status: WorkItemStatus): WorkItemStatus {
  const index = WORK_STATUS_ORDER.indexOf(status);
  return WORK_STATUS_ORDER[(index + 1) % WORK_STATUS_ORDER.length]!;
}

function moveColumn(state: TuiState, delta: number): TuiState {
  const columnIndex = Math.max(0, Math.min(state.columns.length - 1, state.columnIndex + delta));
  return { ...state, columnIndex, rowIndex: 0 };
}

function moveRow(state: TuiState, delta: number): TuiState {
  const column = state.columns[state.columnIndex];
  const count = column?.items.length ?? 0;
  if (count === 0) return { ...state, rowIndex: 0 };
  const rowIndex = Math.max(0, Math.min(count - 1, state.rowIndex + delta));
  return { ...state, rowIndex };
}

function printable(key: TuiKey): string | undefined {
  if (key.ctrl || key.meta) return undefined;
  if (key.name === 'space') return ' ';
  if (typeof key.sequence === 'string' && key.sequence.length === 1 && key.sequence >= ' ') return key.sequence;
  return undefined;
}

/** Pure key reducer: returns the next state and an optional side-effect action. */
export function reduceTuiKey(state: TuiState, key: TuiKey): { state: TuiState; action?: TuiAction } {
  const name = key.name ?? '';
  if (key.ctrl && name === 'c') {
    return { state: { ...state, quit: true }, action: { type: 'quit' } };
  }

  if (state.mode === 'search' || state.mode === 'comment') {
    const returnMode: TuiMode = state.detail ? 'detail' : 'board';
    if (name === 'escape') {
      return { state: { ...state, mode: returnMode, input: '' } };
    }
    if (name === 'return' || name === 'enter') {
      const value = state.input.trim();
      if (state.mode === 'search') {
        return {
          state: { ...state, mode: 'board', query: value, input: '' },
          action: { type: 'search', query: value },
        };
      }
      const item = state.detail?.item ?? selectedTuiItem(state);
      if (!item || !value) return { state: { ...state, mode: returnMode, input: '' } };
      return {
        state: { ...state, mode: returnMode, input: '', message: `Comment added to ${item.id}.` },
        action: { type: 'comment', item, body: value },
      };
    }
    if (name === 'backspace') {
      return { state: { ...state, input: state.input.slice(0, -1) } };
    }
    const char = printable(key);
    if (char) return { state: { ...state, input: state.input + char } };
    return { state };
  }

  if (state.mode === 'help') {
    return { state: { ...state, mode: 'board' } };
  }

  if (state.mode === 'detail') {
    if (name === 'q' || name === 'escape' || name === 'return' || name === 'enter') {
      return { state: { ...state, mode: 'board', detail: undefined } };
    }
    if (name === 's') {
      const item = state.detail?.item;
      if (!item) return { state: { ...state, mode: 'board', detail: undefined } };
      const status = nextStatus(item.status);
      return {
        state: {
          ...state,
          detail: { ...state.detail!, item: { ...item, status } },
          message: `Moving ${item.id} to ${status}.`,
        },
        action: { type: 'set_status', item, status },
      };
    }
    if (name === 'c') {
      return { state: { ...state, mode: 'comment', input: '' } };
    }
    return { state };
  }

  // Board mode.
  if (name === 'q') return { state: { ...state, quit: true }, action: { type: 'quit' } };
  if (name === 'j' || name === 'down') return { state: moveRow(state, 1) };
  if (name === 'k' || name === 'up') return { state: moveRow(state, -1) };
  if (name === 'l' || name === 'right') return { state: moveColumn(state, 1) };
  if (name === 'h' || name === 'left') return { state: moveColumn(state, -1) };
  if (name === 'g') return { state: { ...state, rowIndex: 0 } };
  if (name === 'G') {
    const count = state.columns[state.columnIndex]?.items.length ?? 0;
    return { state: { ...state, rowIndex: Math.max(0, count - 1) } };
  }
  if (name === 'return' || name === 'enter' || name === 'o') {
    const item = selectedTuiItem(state);
    if (!item) return { state };
    return { state: { ...state, mode: 'detail', detail: { item, activity: [] } } };
  }
  if (name === 's') {
    const item = selectedTuiItem(state);
    if (!item) return { state };
    const status = nextStatus(item.status);
    return {
      state: { ...state, message: `Moving ${item.id} to ${status}.` },
      action: { type: 'set_status', item, status },
    };
  }
  if (/^[1-7]$/.test(name)) {
    const item = selectedTuiItem(state);
    const status = WORK_STATUS_ORDER[Number(name) - 1];
    if (!item || !status) return { state };
    return {
      state: { ...state, message: `Moving ${item.id} to ${status}.` },
      action: { type: 'set_status', item, status },
    };
  }
  if (name === 'c') {
    const item = selectedTuiItem(state);
    if (!item) return { state };
    return { state: { ...state, mode: 'comment', input: '' } };
  }
  if (name === '/' || name === 'slash') {
    return { state: { ...state, mode: 'search', input: state.query } };
  }
  if (name === '?') return { state: { ...state, mode: 'help' } };
  if (name === 'r') return { state: { ...state, message: 'Refreshing…' }, action: { type: 'refresh' } };
  return { state };
}

function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  return `${text.slice(0, width - 1)}…`;
}

function pad(text: string, width: number): string {
  const clipped = truncate(text, width);
  return clipped + ' '.repeat(Math.max(0, width - clipped.length));
}

function paint(text: string, code: string, enabled: boolean): string {
  return enabled ? `\u001b[${code}m${text}\u001b[0m` : text;
}

const STATUS_ANSI: Record<WorkItemStatus, string> = {
  triage: '35',
  backlog: '90',
  planned: '34',
  in_progress: '33',
  in_review: '36',
  done: '32',
  canceled: '2',
};

export interface TuiRenderOptions {
  width?: number;
  height?: number;
  color?: boolean;
}

/** Render the current TUI state as a full-screen text frame. */
export function renderTui(state: TuiState, options: TuiRenderOptions = {}): string {
  const width = Math.max(40, options.width ?? 100);
  const height = Math.max(12, options.height ?? 30);
  const color = options.color === true;
  const lines: string[] = [];

  const title = `Dirgha Work${state.query ? ` — search: ${state.query}` : ''}`;
  lines.push(paint(truncate(title, width), '1', color));
  if (state.message) lines.push(paint(truncate(state.message, width), '2', color));

  if (state.mode === 'help') {
    lines.push('');
    lines.push('Keys:');
    lines.push('  j/k or ↓/↑    move within a column');
    lines.push('  h/l or ←/→    move between columns');
    lines.push('  g/G           first / last item');
    lines.push('  Enter or o    open item detail');
    lines.push('  s or 1-7      move item to next / chosen status');
    lines.push('  c             comment on the selected item');
    lines.push('  /             search');
    lines.push('  r             refresh');
    lines.push('  ?             this help');
    lines.push('  q             quit');
    return `${lines.join('\n')}\n`;
  }

  if (state.mode === 'detail' && state.detail) {
    lines.push('');
    const markdown = workItemToMarkdown(state.detail.item, { activity: state.detail.activity });
    for (const line of markdown.split('\n')) lines.push(truncate(line, width));
    lines.push('');
    lines.push(paint('s status  c comment  q/Esc back', '2', color));
    return `${lines.join('\n')}\n`;
  }

  if (state.mode === 'search') {
    lines.push('');
    lines.push(`Search: ${state.input}_`);
    lines.push(paint('Enter apply  Esc cancel', '2', color));
    return `${lines.join('\n')}\n`;
  }

  if (state.mode === 'comment') {
    const item = selectedTuiItem(state);
    lines.push('');
    lines.push(`Comment on ${item?.id ?? '(none)'}: ${state.input}_`);
    lines.push(paint('Enter post  Esc cancel', '2', color));
    return `${lines.join('\n')}\n`;
  }

  const columns = state.columns;
  const gap = 2;
  const columnWidth = Math.max(18, Math.floor((width - gap * Math.max(0, columns.length - 1)) / Math.max(1, columns.length)));
  const visibleRows = Math.max(1, height - 4);
  const rendered: string[][] = columns.map((column, columnIndex) => {
    const header = `${column.title} (${column.items.length})`;
    const headerText = paint(pad(header, columnWidth), STATUS_ANSI[column.status], color);
    const out = [columnIndex === state.columnIndex ? paint(headerText, '1', color) : headerText];
    if (column.items.length === 0) {
      out.push(paint(pad('  (empty)', columnWidth), '2', color));
      return out;
    }
    const selected = columnIndex === state.columnIndex ? state.rowIndex : -1;
    const start = Math.max(0, Math.min(selected - Math.floor(visibleRows / 2), column.items.length - visibleRows));
    const end = Math.min(column.items.length, start + visibleRows);
    for (let index = start; index < end; index += 1) {
      const item = column.items[index]!;
      const marker = index === selected ? '> ' : '  ';
      const text = pad(`${marker}${formatBoardItem(item)}`, columnWidth);
      out.push(index === selected ? paint(text, '7', color) : text);
    }
    return out;
  });
  const rowCount = Math.max(...rendered.map((column) => column.length), 0);
  for (let row = 0; row < rowCount; row += 1) {
    const line = rendered
      .map((column) => column[row] ?? ' '.repeat(columnWidth))
      .join(' '.repeat(gap));
    lines.push(line.trimEnd());
  }
  lines.push('');
  lines.push(paint('j/k move  h/l column  Enter open  s status  c comment  / search  ? help  q quit', '2', color));
  return `${lines.join('\n')}\n`;
}

export interface RunWorkTuiOptions {
  provider: WorkItemProvider;
  filter?: WorkItemFilter;
  sort?: WorkItemSort;
  input?: NodeJS.ReadStream;
  output?: NodeJS.WriteStream;
  color?: boolean;
}

async function loadColumns(provider: WorkItemProvider, filter: WorkItemFilter, sort?: WorkItemSort): Promise<BoardColumn[]> {
  const items = await provider.list({ ...filter, ...(sort ? { sort: sort.field, order: sort.order } : {}) });
  return buildBoard(items, { sort: sort ?? { field: 'priority', order: 'asc' } });
}

/** Run the interactive keyboard-first board; non-TTY callers get one rendered frame. */
export async function runWorkTui(options: RunWorkTuiOptions): Promise<number> {
  const input = options.input ?? defaultInput;
  const output = options.output ?? defaultOutput;
  const filter = options.filter ?? {};
  const color = options.color ?? Boolean(output.isTTY && !process.env.NO_COLOR);
  let state = createTuiState(await loadColumns(options.provider, filter, options.sort), { query: filter.query ?? '' });

  const draw = () => {
    const width = typeof output.columns === 'number' && output.columns > 0 ? output.columns : 100;
    const height = typeof output.rows === 'number' && output.rows > 0 ? output.rows : 30;
    output.write(`\u001b[2J\u001b[H${renderTui(state, { width, height, color })}`);
  };

  if (!input.isTTY || typeof input.setRawMode !== 'function') {
    output.write(renderTui(state, { width: 100, height: 30, color: false }));
    return 0;
  }

  return new Promise<number>((resolve) => {
    let busy = false;
    const finish = () => {
      input.removeListener('keypress', onKeypress);
      if (typeof input.setRawMode === 'function') input.setRawMode(false);
      input.pause();
      output.write('\u001b[2J\u001b[H');
      resolve(0);
    };
    const refresh = async (nextFilter: WorkItemFilter, message?: string) => {
      const columns = await loadColumns(options.provider, nextFilter, options.sort);
      state = updateTuiColumns(state, columns, message);
    };
    const onKeypress = (sequence: string, key: TuiKey) => {
      if (busy) return;
      const reduced = reduceTuiKey(state, { ...key, sequence });
      state = reduced.state;
      const action = reduced.action;
      if (!action || action.type === 'quit') {
        if (state.quit) {
          finish();
          return;
        }
        draw();
        return;
      }
      busy = true;
      void (async () => {
        try {
          if (action.type === 'search') {
            await refresh({ ...filter, query: action.query || undefined }, action.query ? `Search: ${action.query}` : undefined);
          } else if (action.type === 'refresh') {
            await refresh({ ...filter, query: state.query || undefined }, 'Refreshed.');
          } else if (action.type === 'set_status') {
            await options.provider.update(action.item.id, { status: action.status });
            await refresh({ ...filter, query: state.query || undefined }, `${action.item.id} → ${WORK_STATUS_LABELS[action.status]}.`);
          } else if (action.type === 'comment') {
            await options.provider.comment(action.item.id, action.body);
            await refresh({ ...filter, query: state.query || undefined }, `Comment added to ${action.item.id}.`);
          }
        } catch (error) {
          state = { ...state, message: `Error: ${error instanceof Error ? error.message : String(error)}` };
        } finally {
          busy = false;
          draw();
        }
      })();
    };

    emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    input.on('keypress', onKeypress);
    draw();
  });
}
