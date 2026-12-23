/**
 * Shared Ed25519 signing helpers for Dirgha Lab signed artifacts.
 *
 * Accepts PEM strings or Web Crypto CryptoKey objects and uses Node's
 * synchronous Ed25519 primitives. Only node:crypto is used.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { KeyObject } from "node:crypto";
import type { Ed25519Key } from "./crypto.js";
export type { Ed25519Key };
export declare function parsePrivateEd25519Key(key: Ed25519Key | undefined): KeyObject | null;
export declare function parsePublicEd25519Key(key: Ed25519Key | undefined): KeyObject | null;
/** Canonical base64 encoding for a 64-byte Ed25519 signature. */
export declare function isCanonicalEd25519Signature(value: unknown): value is string;
/** Sign a UTF-8 message and return canonical base64, or null for an invalid key. */
export declare function signEd25519Message(message: string, key: Ed25519Key | undefined): string | null;
/** Verify a canonical base64 Ed25519 signature over a UTF-8 message. */
export declare function verifyEd25519Message(message: string, signature: string, key: Ed25519Key | undefined): boolean;
