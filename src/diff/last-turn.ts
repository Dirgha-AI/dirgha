/**
 * Last-turn diff tracker.
 *
 * Edit tools attach a unified diff to their `tool_exec_end` metadata.
 * The interactive REPL and Ink TUI feed those diffs into this small
 * in-memory tracker: reset on `agent_start`, record on each successful
 * edit, and publish on `agent_end`. `/diff last-turn` reads the
 * published patch. When nothing was edited, it returns null and the
 * view reports an honest empty state.
 */

export interface ToolDiffMetadata {
  diff?: unknown;
  [key: string]: unknown;
}

export class TurnDiffTracker {
  private pending: string[] = [];
  private last: string | null = null;

  beginTurn(): void {
    this.pending = [];
  }

  record(metadata: ToolDiffMetadata | undefined | null): void {
    if (!metadata) return;
    const diff = metadata.diff;
    if (typeof diff !== 'string') return;
    const trimmed = diff.trim();
    if (trimmed.length === 0) return;
    this.pending.push(trimmed);
  }

  endTurn(): void {
    this.last = this.pending.length > 0 ? this.pending.join('\n') : null;
    this.pending = [];
  }

  getLastTurn(): string | null {
    return this.last;
  }

  reset(): void {
    this.pending = [];
    this.last = null;
  }
}
