/**
 * In-process event bus for `GET /api/v1/events` (SSE).
 *
 * Events are also persisted by the route that emits them; the bus only fans
 * them out to connected UI clients and keeps a small ring buffer so a client
 * that reconnects with `Last-Event-ID` does not lose the last minute of work.
 */

export interface BusEvent {
  id: string;
  workspaceId: string;
  type: string;
  payload: unknown;
  createdAt: string;
}

export type BusListener = (event: BusEvent) => void;

const RING_SIZE = 200;

export class EventBus {
  private readonly listeners = new Map<string, Set<BusListener>>();
  private readonly ring: BusEvent[] = [];

  publish(event: BusEvent): void {
    this.ring.push(event);
    if (this.ring.length > RING_SIZE) this.ring.shift();
    for (const listener of this.listeners.get(event.workspaceId) ?? []) {
      try {
        listener(event);
      } catch {
        // A broken SSE client must never take down an ingest request.
      }
    }
  }

  subscribe(workspaceId: string, listener: BusListener): () => void {
    const set = this.listeners.get(workspaceId) ?? new Set<BusListener>();
    set.add(listener);
    this.listeners.set(workspaceId, set);
    return () => {
      set.delete(listener);
      if (set.size === 0) this.listeners.delete(workspaceId);
    };
  }

  replay(workspaceId: string, sinceId?: string): BusEvent[] {
    const scoped = this.ring.filter((event) => event.workspaceId === workspaceId);
    if (!sinceId) return scoped.slice(-20);
    const index = scoped.findIndex((event) => event.id === sinceId);
    return index === -1 ? scoped.slice(-20) : scoped.slice(index + 1);
  }

  listenerCount(): number {
    let total = 0;
    for (const set of this.listeners.values()) total += set.size;
    return total;
  }
}
