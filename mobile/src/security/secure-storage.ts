/**
 * Secure-storage boundary for mobile credentials.
 *
 * Tokens and device credentials belong in the iOS Keychain or the Android
 * Keystore-backed store. Web storage (localStorage, IndexedDB, cookies) and
 * Capacitor Preferences are plaintext on disk and are rejected here even if a
 * caller labels them secure. When no secure backend is installed the boundary
 * reports unavailable and every operation rejects; it never silently downgrades.
 */

export type StorageBackendKind =
  | "ios-keychain"
  | "android-keystore"
  | "local-storage"
  | "preferences"
  | "indexeddb"
  | "cookie"
  | "memory"
  | (string & {});

export interface SecureStorageBackend {
  readonly kind: StorageBackendKind;
  /** Backends must attest that they are encrypted at rest. */
  readonly secure: boolean;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
  keys?(): Promise<string[]>;
}

export type SecureStorageErrorCode =
  | "secure-storage-unavailable"
  | "insecure-storage-backend"
  | "invalid-storage-key";

export class SecureStorageError extends Error {
  readonly code: SecureStorageErrorCode;

  constructor(code: SecureStorageErrorCode, message: string) {
    super(message);
    this.name = "SecureStorageError";
    this.code = code;
  }
}

export class SecureStorageUnavailableError extends SecureStorageError {
  constructor(message = "No secure storage backend is installed") {
    super("secure-storage-unavailable", message);
    this.name = "SecureStorageUnavailableError";
  }
}

export class InsecureStorageBackendError extends SecureStorageError {
  constructor(kind: string) {
    super(
      "insecure-storage-backend",
      `Refusing plaintext storage backend: ${kind}`,
    );
    this.name = "InsecureStorageBackendError";
  }
}

export interface SecureStorage {
  readonly available: boolean;
  readonly backendKind: string | null;
  get(key: string): Promise<string | null>;
  set(key: string, value: string): Promise<void>;
  remove(key: string): Promise<void>;
}

const PLAINTEXT_BACKENDS = new Set<string>([
  "local-storage",
  "preferences",
  "indexeddb",
  "cookie",
  "memory",
]);

const SECURE_BACKENDS = new Set<string>(["ios-keychain", "android-keystore"]);

/** True only for platform-encrypted backends; unknown kinds count as insecure. */
export function isSecureStorageKind(
  kind: string | null | undefined,
): boolean {
  return kind !== null && kind !== undefined && SECURE_BACKENDS.has(kind);
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const SENSITIVE_STORAGE_KEY_PATTERN =
  /(?:token|secret|password|passwd|credential|session|auth|api[-_]?key|private[-_]?key|refresh|cookie)/i;

export function isSensitiveStorageKey(key: string): boolean {
  return SENSITIVE_STORAGE_KEY_PATTERN.test(key);
}

export function assertStorageKey(key: string): void {
  if (!KEY_PATTERN.test(key)) {
    throw new SecureStorageError(
      "invalid-storage-key",
      "Storage keys must be 1-128 characters of letters, digits, dot, underscore, colon or dash",
    );
  }
}

/** Redacts a value for logs without keeping a guessable prefix. */
export function redactSecret(value: string): string {
  return value.length === 0 ? "" : "[redacted]";
}

function unusableStorage(
  error: SecureStorageError,
): SecureStorage {
  const reject = async (): Promise<never> => {
    throw error;
  };
  return Object.freeze({
    available: false,
    backendKind: null,
    get: reject,
    set: reject,
    remove: reject,
  });
}

export function createSecureStorage(
  backend: SecureStorageBackend | null | undefined,
): SecureStorage {
  if (backend === null || backend === undefined) {
    return unusableStorage(new SecureStorageUnavailableError());
  }
  if (!backend.secure || PLAINTEXT_BACKENDS.has(backend.kind)) {
    return unusableStorage(new InsecureStorageBackendError(backend.kind));
  }

  return Object.freeze({
    available: true,
    backendKind: backend.kind,
    get: async (key: string) => {
      assertStorageKey(key);
      return backend.get(key);
    },
    set: async (key: string, value: string) => {
      assertStorageKey(key);
      await backend.set(key, value);
    },
    remove: async (key: string) => {
      assertStorageKey(key);
      await backend.remove(key);
    },
  });
}
