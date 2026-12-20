/**
 * Ed25519 key handling and signature helpers shared across Lab packages.
 *
 * Licensed under the Apache License, Version 2.0.
 */
import { KeyObject, type webcrypto } from "node:crypto";
export type Ed25519Key = string | webcrypto.CryptoKey | KeyObject;
/** Parse a private Ed25519 key from PKCS#8 PEM, a Web Crypto CryptoKey or a KeyObject. */
export declare function privateEd25519Key(key: Ed25519Key | undefined): KeyObject | null;
/** Parse a public Ed25519 key from SPKI PEM, a Web Crypto CryptoKey or a KeyObject. */
export declare function publicEd25519Key(key: Ed25519Key | undefined): KeyObject | null;
/** Derive the SPKI public key PEM from a private Ed25519 key, or null. */
export declare function publicKeyPemFromPrivate(key: Ed25519Key | undefined): string | null;
/** Strict canonical base64 for exactly 64 Ed25519 signature bytes. */
export declare function isCanonicalEd25519Signature(raw: unknown): raw is string;
export declare function signEd25519Base64(input: string, key: Ed25519Key): string;
export declare function verifyEd25519Base64(input: string, signature: string, key: Ed25519Key): boolean;
