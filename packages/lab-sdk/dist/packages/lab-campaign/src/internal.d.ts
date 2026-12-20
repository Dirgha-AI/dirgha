/** Shared canonical JSON, digest and validation helpers for campaign code. */
export declare function canonicalJson(value: unknown): string;
export declare function digest(value: unknown): string;
export declare function isRecord(value: unknown): value is Record<string, unknown>;
export declare function sameParameters(left: Readonly<Record<string, number>>, right: Readonly<Record<string, number>>): boolean;
