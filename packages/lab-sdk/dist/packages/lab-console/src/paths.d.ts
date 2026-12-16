/**
 * Request path validation for the read-only console APIs.
 *
 * Artifact paths are always relative, POSIX-style, and resolved against the
 * scanned inventory. Anything absolute, drive-qualified, containing a `..`
 * segment (plain or percent-decoded) or a NUL byte is refused before any file
 * system access.
 *
 * Licensed under the Apache License, Version 2.0.
 */
export type PathRejectionReason = "missing" | "forbidden";
export type PathResolution = {
    readonly ok: true;
    readonly path: string;
} | {
    readonly ok: false;
    readonly reason: PathRejectionReason;
    readonly error: string;
    readonly message: string;
};
/** Normalize a requested artifact path or explain why it is refused. */
export declare function resolveArtifactPath(raw: string | null): PathResolution;
