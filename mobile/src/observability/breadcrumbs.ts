/**
 * Bounded breadcrumb trail.
 *
 * Breadcrumbs are the small "what happened before the error" trail attached to
 * a crash event. They are kept in a ring buffer so a long-running session can
 * never grow memory without bound, every field is redacted on entry, and each
 * entry's structured data is capped by serialised size.
 */

import { redactString, redactValue } from "./redact.ts";
import type { Redacted, RedactionOptions } from "./redact.ts";

export type BreadcrumbLevel = "debug" | "info" | "warning" | "error";

export interface Breadcrumb {
  category: string;
  message: string;
  level?: BreadcrumbLevel;
  timestamp?: number;
  data?: unknown;
}

export interface BreadcrumbRecord {
  category: string;
  message: string;
  level: BreadcrumbLevel;
  timestamp: number;
  data?: Redacted;
}

export interface BreadcrumbOptions extends RedactionOptions {
  /** Ring-buffer capacity. Oldest entries are dropped first. */
  max?: number;
  /** Maximum serialised characters kept for one entry's `data`. */
  maxDataLength?: number;
  now?: () => number;
}

const DEFAULT_MAX = 50;
const DEFAULT_MAX_DATA = 1_024;

export class BoundedBreadcrumbs {
  private readonly items: BreadcrumbRecord[] = [];
  private readonly max: number;
  private readonly maxDataLength: number;
  private readonly redaction: RedactionOptions;
  private readonly now: () => number;

  constructor(options: BreadcrumbOptions = {}) {
    this.max = Math.max(0, options.max ?? DEFAULT_MAX);
    this.maxDataLength = Math.max(0, options.maxDataLength ?? DEFAULT_MAX_DATA);
    this.redaction = {
      maxDepth: options.maxDepth,
      maxStringLength: options.maxStringLength,
      maxItems: options.maxItems,
    };
    this.now = options.now ?? Date.now;
  }

  add(crumb: Breadcrumb): void {
    if (this.max === 0) return;

    let data: Redacted | undefined;
    if (crumb.data !== undefined) {
      const redacted = redactValue(crumb.data, this.redaction);
      const json = JSON.stringify(redacted) ?? "null";
      data =
        json.length > this.maxDataLength
          ? `${json.slice(0, this.maxDataLength)}…`
          : redacted;
    }

    this.items.push({
      category: redactString(crumb.category, { maxStringLength: 64 }),
      message: redactString(crumb.message, this.redaction),
      level: crumb.level ?? "info",
      timestamp: crumb.timestamp ?? this.now(),
      ...(data !== undefined ? { data } : {}),
    });
    while (this.items.length > this.max) this.items.shift();
  }

  /** Copy of the trail, oldest first. Safe to hand to a crash event. */
  snapshot(): BreadcrumbRecord[] {
    return this.items.map((item) => ({
      ...item,
      ...(item.data !== undefined
        ? { data: JSON.parse(JSON.stringify(item.data)) as Redacted }
        : {}),
    }));
  }

  clear(): void {
    this.items.length = 0;
  }

  get size(): number {
    return this.items.length;
  }
}
