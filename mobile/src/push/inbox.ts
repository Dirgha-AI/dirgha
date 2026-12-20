/**
 * In-app notification inbox.
 *
 * Every push delivery is mirrored here, and it is the fallback surface when
 * the user denies permission or push is unavailable: the app still shows
 * approvals and run updates, without requesting or sending a push token.
 */

import type { PushInboxItem } from "./types.ts";

export interface PushInboxAddInput {
  kind: PushInboxItem["kind"];
  title: string;
  body: string;
  deepLink: string;
  source: PushInboxItem["source"];
  deliveryState?: PushInboxItem["deliveryState"];
  id?: string;
  createdAt?: string;
}

export interface PushInbox {
  add(input: PushInboxAddInput): PushInboxItem;
  list(): PushInboxItem[];
  markRead(id: string): boolean;
  unreadCount(): number;
}

export interface PushInboxOptions {
  now?: () => Date;
  idFactory?: () => string;
}

export function createMemoryPushInbox(options: PushInboxOptions = {}): PushInbox {
  const now = options.now ?? (() => new Date());
  let sequence = 0;
  const idFactory = options.idFactory ?? (() => `inbox_${++sequence}`);
  const items: PushInboxItem[] = [];

  return {
    add(input) {
      const item: PushInboxItem = {
        id: input.id ?? idFactory(),
        kind: input.kind,
        title: input.title,
        body: input.body,
        deepLink: input.deepLink,
        source: input.source,
        ...(input.deliveryState ? { deliveryState: input.deliveryState } : {}),
        createdAt: input.createdAt ?? now().toISOString(),
        read: false,
      };
      items.unshift(item);
      return item;
    },
    list() {
      return items.map((item) => ({ ...item }));
    },
    markRead(id) {
      const item = items.find((candidate) => candidate.id === id);
      if (!item) return false;
      item.read = true;
      return true;
    },
    unreadCount() {
      return items.filter((item) => !item.read).length;
    },
  };
}
