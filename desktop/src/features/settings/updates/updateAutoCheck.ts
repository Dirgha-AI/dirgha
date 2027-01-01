/**
 * Opt-in scheduled update check.
 *
 * Off by default: updates stay request-only until the user turns the switch
 * on. The record is one machine-local JSON value; an absent, unreadable or
 * differently-versioned record means "off", so a corrupt value costs a
 * re-ask rather than an unasked network call.
 */

export const UPDATE_AUTO_CHECK_KEY = "dirgha.desktop.updates.autoCheck.v1";
export const UPDATE_AUTO_CHECK_RECORD_VERSION = 1;

/** One check per day is enough; the feed itself is a static manifest. */
export const UPDATE_AUTO_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface UpdateAutoCheckRecord {
  recordVersion: typeof UPDATE_AUTO_CHECK_RECORD_VERSION;
  enabled: boolean;
  /** ISO-8601 instant of the user's decision. */
  decidedAt: string;
  /** ISO-8601 instant of the last automatic check, or null before the first. */
  lastCheckedAt: string | null;
}

export type UpdateAutoCheckStorage = Pick<Storage, "getItem" | "setItem">;

export function updateAutoCheckKey(): string {
  return UPDATE_AUTO_CHECK_KEY;
}

/** Strict parse: anything not of this exact shape reads as no record. */
export function parseUpdateAutoCheck(raw: string | null): UpdateAutoCheckRecord | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  if (record.recordVersion !== UPDATE_AUTO_CHECK_RECORD_VERSION) return null;
  if (typeof record.enabled !== "boolean") return null;
  if (typeof record.decidedAt !== "string") return null;
  const lastCheckedAt =
    record.lastCheckedAt === null || typeof record.lastCheckedAt === "string"
      ? record.lastCheckedAt
      : null;
  return {
    recordVersion: UPDATE_AUTO_CHECK_RECORD_VERSION,
    enabled: record.enabled,
    decidedAt: record.decidedAt,
    lastCheckedAt,
  };
}

/** The record for a storage that has no answer yet: automatic checks off. */
export function disabledUpdateAutoCheck(): UpdateAutoCheckRecord {
  return {
    recordVersion: UPDATE_AUTO_CHECK_RECORD_VERSION,
    enabled: false,
    decidedAt: new Date(0).toISOString(),
    lastCheckedAt: null,
  };
}

export function readUpdateAutoCheck(storage: UpdateAutoCheckStorage | null): UpdateAutoCheckRecord {
  if (!storage) return disabledUpdateAutoCheck();
  try {
    return parseUpdateAutoCheck(storage.getItem(UPDATE_AUTO_CHECK_KEY)) ?? disabledUpdateAutoCheck();
  } catch {
    return disabledUpdateAutoCheck();
  }
}

export function setUpdateAutoCheck(
  storage: UpdateAutoCheckStorage | null,
  enabled: boolean,
  now: Date = new Date(),
): UpdateAutoCheckRecord {
  const previous = readUpdateAutoCheck(storage);
  const record: UpdateAutoCheckRecord = {
    ...previous,
    enabled,
    decidedAt: now.toISOString(),
  };
  try {
    storage?.setItem(UPDATE_AUTO_CHECK_KEY, JSON.stringify(record));
  } catch {
    /* a storage that refuses the write leaves the switch off on reload */
  }
  return record;
}

/** Record that an automatic check happened, keeping the user's switch. */
export function markUpdateAutoChecked(
  storage: UpdateAutoCheckStorage | null,
  record: UpdateAutoCheckRecord,
  now: Date = new Date(),
): UpdateAutoCheckRecord {
  const next: UpdateAutoCheckRecord = { ...record, lastCheckedAt: now.toISOString() };
  try {
    storage?.setItem(UPDATE_AUTO_CHECK_KEY, JSON.stringify(next));
  } catch {
    /* same as above: the check still ran, only the timestamp is lost */
  }
  return next;
}

/** True when the user opted in and no check ran inside the interval. */
export function shouldAutoCheck(
  record: UpdateAutoCheckRecord,
  now: Date = new Date(),
): boolean {
  if (!record.enabled) return false;
  if (!record.lastCheckedAt) return true;
  const last = Date.parse(record.lastCheckedAt);
  if (Number.isNaN(last)) return true;
  return now.getTime() - last >= UPDATE_AUTO_CHECK_INTERVAL_MS;
}
