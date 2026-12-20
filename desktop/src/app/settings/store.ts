/**
 * Desktop settings store — the only code that reads or writes the desktop
 * preference blob.
 *
 * `schema.ts` says what a preference is; this module says where it lives and
 * how an older install reaches it. One localStorage key holds an envelope of
 * explicitly-set values (`{ version, values }`), so a preference is written
 * exactly once, unknown keys from a future/older build are dropped, and both
 * the Settings UI and the feature modules that consume a value read the same
 * validated number/string/boolean.
 *
 * Reads are total and fail closed: a corrupt envelope, an unavailable storage
 * (private mode, quota) or a value of the wrong type resolves to the schema
 * default. Nothing here throws at a call site.
 *
 * Migration runs on the first read of a storage that has no envelope yet:
 * each declaration's `legacy` sources are read, validated by the same rule as
 * a current write, kept when they differ from the default, and written into
 * the envelope. The old keys are deliberately left in place — a stale copy is
 * harmless and it keeps an older build usable if the user goes back.
 */
import {
  DESKTOP_SETTINGS,
  isDesktopSettingKey,
  settingDeclaration,
  type DesktopSettingDeclaration,
} from "./schema";

/** The single key this shell owns. Exported for tests and diagnostics. */
export const DESKTOP_SETTINGS_KEY = "dirgha.desktop.settings.v1";
export const DESKTOP_SETTINGS_VERSION = 1;

export interface SettingsStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export type DesktopSettings = Readonly<Record<string, unknown>>;

interface Envelope {
  version?: number;
  values?: Record<string, unknown>;
}

interface ReadState {
  /** Values exactly as persisted (post-migration), before validation. */
  stored: Record<string, unknown>;
  /** Validation-applied values, one per declared setting. */
  values: DesktopSettings;
  /** The raw envelope, or null when the envelope had to be created. */
  raw: string | null;
}

const cache = new WeakMap<object, { raw: string; state: ReadState }>();

/** The window's localStorage, or null where there is none / it is blocked. */
export function browserSettingsStorage(): SettingsStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseEnvelope(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return null;
    if (isRecord(parsed.values)) return parsed.values;
    // A flat object is accepted: an early build wrote `{ key: value }`.
    return parsed;
  } catch {
    return null;
  }
}

/** The old payload: JSON where it was JSON, the bare string otherwise. */
function legacyPayload(storage: SettingsStorage, key: string): unknown | undefined {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch {
    return undefined;
  }
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function defaults(): Record<string, unknown> {
  return Object.fromEntries(
    DESKTOP_SETTINGS.map((setting) => [setting.key, setting.validate(setting.default)]),
  );
}

function resolve(stored: Record<string, unknown>): DesktopSettings {
  const values: Record<string, unknown> = {};
  for (const setting of DESKTOP_SETTINGS) {
    values[setting.key] =
      setting.key in stored
        ? setting.validate(stored[setting.key])
        : setting.validate(setting.default);
  }
  return values;
}

/** Fold the pre-schema keys into an envelope. */
function migrateLegacySettings(
  storage: SettingsStorage,
): Record<string, unknown> {
  const stored: Record<string, unknown> = {};
  for (const setting of DESKTOP_SETTINGS) {
    for (const source of setting.legacy ?? []) {
      const payload = legacyPayload(storage, source.key);
      if (payload === undefined) continue;
      const validated = setting.validate(source.pick(payload));
      // Only carry a value that the user actually chose; a default is
      // indistinguishable from "never set" and would just be noise.
      if (!sameValue(setting, validated)) stored[setting.key] = validated;
    }
  }
  return stored;
}

function sameValue(setting: DesktopSettingDeclaration, value: unknown): boolean {
  return JSON.stringify(value) === JSON.stringify(setting.validate(setting.default));
}

function persist(storage: SettingsStorage, stored: Record<string, unknown>): string | null {
  const raw = JSON.stringify({
    version: DESKTOP_SETTINGS_VERSION,
    values: stored,
  });
  try {
    storage.setItem(DESKTOP_SETTINGS_KEY, raw);
    return raw;
  } catch {
    // Quota or private mode: the caller still gets the in-memory answer.
    return null;
  }
}

function readState(storage: SettingsStorage | null): ReadState {
  if (!storage) {
    const stored = {};
    return { stored, values: resolve(stored), raw: null };
  }
  let raw: string | null = null;
  try {
    raw = storage.getItem(DESKTOP_SETTINGS_KEY);
  } catch {
    raw = null;
  }

  if (raw !== null) {
    const cached = cache.get(storage);
    if (cached && cached.raw === raw) return cached.state;
    const parsed = parseEnvelope(raw);
    if (parsed) {
      const state = { stored: parsed, values: resolve(parsed), raw };
      cache.set(storage, { raw, state });
      return state;
    }
    // A corrupt envelope is repaired from the legacy keys when they exist,
    // and otherwise from the defaults.
  }

  const stored = migrateLegacySettings(storage);
  const written = persist(storage, stored);
  const state: ReadState = { stored, values: resolve(stored), raw: written };
  if (written !== null) cache.set(storage, { raw: written, state });
  return state;
}

/** Every declared preference, fully validated. Never throws. */
export function readDesktopSettings(
  storage: SettingsStorage | null = browserSettingsStorage(),
): DesktopSettings {
  return readState(storage).values;
}

/** Only the values explicitly chosen by the user (validated). */
export function readStoredDesktopSettings(
  storage: SettingsStorage | null = browserSettingsStorage(),
): DesktopSettings {
  return resolve(readState(storage).stored);
}

/** One validated preference. */
export function readSetting<T = unknown>(
  key: string,
  storage: SettingsStorage | null = browserSettingsStorage(),
): T {
  return readState(storage).values[settingDeclaration(key).key] as T;
}

/**
 * One preference as persisted, or `undefined` when the user never chose it.
 * Used where "unset" and "set to the default" mean different things (locale
 * follows the OS language until the user picks one).
 */
export function readStoredSetting<T = unknown>(
  key: string,
  storage: SettingsStorage | null = browserSettingsStorage(),
): T | undefined {
  const declaration = settingDeclaration(key);
  const stored = readState(storage).stored;
  return key in stored
    ? (declaration.validate(stored[key]) as T)
    : undefined;
}

/**
 * Validate and persist one preference. Returns the validated value the UI
 * should show (equal to the input when the input was already valid).
 */
export function writeSetting<T = unknown>(
  key: string,
  value: unknown,
  storage: SettingsStorage | null = browserSettingsStorage(),
): T {
  const declaration = settingDeclaration(key);
  const validated = declaration.validate(value);
  if (!storage) return validated as T;
  const state = readState(storage);
  const stored = { ...state.stored };
  if (sameValue(declaration, validated)) delete stored[declaration.key];
  else stored[declaration.key] = validated;
  const raw = persist(storage, stored);
  cache.delete(storage);
  if (raw !== null) {
    cache.set(storage, { raw, state: { stored, values: resolve(stored), raw } });
  }
  emit();
  return validated as T;
}

/** Validate and persist several preferences in one write. */
export function writeSettings(
  patch: Record<string, unknown>,
  storage: SettingsStorage | null = browserSettingsStorage(),
): DesktopSettings {
  if (!storage) {
    const stored: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(patch)) {
      stored[settingDeclaration(key).key] = settingDeclaration(key).validate(value);
    }
    return resolve(stored);
  }
  const state = readState(storage);
  const stored = { ...state.stored };
  for (const [key, value] of Object.entries(patch)) {
    if (!isDesktopSettingKey(key)) continue;
    const declaration = settingDeclaration(key);
    const validated = declaration.validate(value);
    if (sameValue(declaration, validated)) delete stored[key];
    else stored[key] = validated;
  }
  const raw = persist(storage, stored);
  cache.delete(storage);
  if (raw !== null) {
    cache.set(storage, { raw, state: { stored, values: resolve(stored), raw } });
  }
  emit();
  return resolve(stored);
}

/** Forget one choice; the next read answers with the declared default. */
export function resetSetting(
  key: string,
  storage: SettingsStorage | null = browserSettingsStorage(),
): void {
  const declaration = settingDeclaration(key);
  if (!storage) return;
  const state = readState(storage);
  const stored = { ...state.stored };
  delete stored[declaration.key];
  cache.delete(storage);
  persist(storage, stored);
  emit();
}

/**
 * Every preference under one dotted prefix, keyed by its suffix
 * (`appearance.theme` → `theme`). The shape the appearance/composer modules
 * already use internally, now read from one validated snapshot.
 */
export function readSettingGroup(
  prefix: string,
  storage: SettingsStorage | null = browserSettingsStorage(),
): Record<string, unknown> {
  const values = readDesktopSettings(storage);
  const group: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values)) {
    if (key.startsWith(`${prefix}.`)) group[key.slice(prefix.length + 1)] = value;
  }
  return group;
}

/** Write one prefix's worth of preferences in a single envelope update. */
export function writeSettingGroup(
  prefix: string,
  values: Record<string, unknown>,
  storage: SettingsStorage | null = browserSettingsStorage(),
): DesktopSettings {
  const patch: Record<string, unknown> = {};
  for (const [suffix, value] of Object.entries(values)) {
    patch[`${prefix}.${suffix}`] = value;
  }
  return writeSettings(patch, storage);
}

/** Declarations plus their values for one Settings section. */export function settingsSnapshotForSection(
  section: DesktopSettingDeclaration["section"],
  storage: SettingsStorage | null = browserSettingsStorage(),
): readonly { declaration: DesktopSettingDeclaration; value: unknown }[] {
  const values = readDesktopSettings(storage);
  return DESKTOP_SETTINGS.filter((setting) => setting.section === section).map(
    (declaration) => ({ declaration, value: values[declaration.key] }),
  );
}

const listeners = new Set<() => void>();

/** Subscribe to writes made in this window (localStorage has no events here). */
export function subscribeToDesktopSettings(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  for (const listener of [...listeners]) listener();
}

/** Drop cached and subscribed state between tests. */
export function __resetSettingsStoreForTests(): void {
  listeners.clear();
}
