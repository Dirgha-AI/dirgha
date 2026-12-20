import { describe, expect, it } from "vitest";
import {
  createSecureStorage,
  InsecureStorageBackendError,
  isSecureStorageKind,
  isSensitiveStorageKey,
  redactSecret,
  SecureStorageError,
  SecureStorageUnavailableError,
  type SecureStorageBackend,
} from "../security/secure-storage";

function memoryBackend(kind: string, secure: boolean): SecureStorageBackend {
  const data = new Map<string, string>();
  return {
    kind,
    secure,
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value);
    },
    remove: async (key) => {
      data.delete(key);
    },
  };
}

describe("secure storage boundary", () => {
  it("stores read and removes values through a platform-encrypted backend", async () => {
    const storage = createSecureStorage(memoryBackend("ios-keychain", true));
    expect(storage.available).toBe(true);
    expect(storage.backendKind).toBe("ios-keychain");
    await storage.set("device-token", "opaque-1");
    expect(await storage.get("device-token")).toBe("opaque-1");
    await storage.remove("device-token");
    expect(await storage.get("device-token")).toBeNull();
  });

  it("rejects plaintext backends even when they claim to be secure", async () => {
    for (const kind of ["local-storage", "preferences", "indexeddb", "cookie", "memory"]) {
      const storage = createSecureStorage(memoryBackend(kind, true));
      expect(storage.available).toBe(false);
      expect(storage.backendKind).toBeNull();
      await expect(storage.set("token", "x")).rejects.toBeInstanceOf(InsecureStorageBackendError);
    }
    const unknown = createSecureStorage(memoryBackend("custom-plaintext", false));
    expect(unknown.available).toBe(false);
  });

  it("fails closed when no backend is installed", async () => {
    for (const backend of [null, undefined]) {
      const storage = createSecureStorage(backend);
      expect(storage.available).toBe(false);
      await expect(storage.get("token")).rejects.toBeInstanceOf(SecureStorageUnavailableError);
      await expect(storage.set("token", "x")).rejects.toMatchObject({
        code: "secure-storage-unavailable",
      });
      await expect(storage.remove("token")).rejects.toThrow("No secure storage backend");
    }
  });

  it("validates storage keys", async () => {
    const storage = createSecureStorage(memoryBackend("android-keystore", true));
    await expect(storage.set("bad key with spaces", "x")).rejects.toMatchObject({
      code: "invalid-storage-key",
    });
    await expect(storage.get("")).rejects.toBeInstanceOf(SecureStorageError);
    await expect(storage.set("refresh_token.v1", "x")).resolves.toBeUndefined();
  });

  it("classifies secure backends and sensitive keys", () => {
    expect(isSecureStorageKind("ios-keychain")).toBe(true);
    expect(isSecureStorageKind("android-keystore")).toBe(true);
    expect(isSecureStorageKind("preferences")).toBe(false);
    expect(isSecureStorageKind(null)).toBe(false);
    expect(isSensitiveStorageKey("dirgha_session")).toBe(true);
    expect(isSensitiveStorageKey("apiKey")).toBe(true);
    expect(isSensitiveStorageKey("theme")).toBe(false);
  });

  it("redacts secrets without leaking a prefix or length", () => {
    expect(redactSecret("super-secret-token")).toBe("[redacted]");
    expect(redactSecret("")).toBe("");
  });
});
