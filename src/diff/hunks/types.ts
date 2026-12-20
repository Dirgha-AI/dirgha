/**
 * Hunk-level diff review model.
 *
 * Pure data shapes shared by the unified-diff parser, the safe patch
 * applier, the review session state machine and the CLI surfaces.
 * Nothing in this module performs I/O.
 */

export type PatchLineKind = "context" | "add" | "del" | "meta";

/** One line inside a hunk, with the unified-diff prefix removed. */
export interface PatchLine {
  kind: PatchLineKind;
  text: string;
}

/**
 * One hunk, addressed by its 0-based position in the file plus a
 * content hash. `id` is `${index + 1}:${hash}` and is stable for a given
 * patch: it does not depend on where the hunk appears in the overall
 * patch, only on the file path, the hunk index, the header and the body.
 */
export interface PatchHunk {
  /** 0-based position of this hunk within its file. */
  index: number;
  /** Raw `@@ ... @@` header line (no trailing CR). */
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: PatchLine[];
  /** Short content hash (12 hex chars) of path + index + header + body. */
  hash: string;
  /** Stable address: `${index + 1}:${hash}`. */
  id: string;
}

export type PatchFileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "unknown";

export interface PatchFile {
  /** Working-tree path (the `b/` side; the `a/` side for deletions). */
  path: string;
  oldPath?: string;
  status: PatchFileStatus;
  hunks: PatchHunk[];
  binary: boolean;
}

export interface ParsedPatch {
  files: PatchFile[];
  /** Structural problems found while parsing. Non-empty means unsafe to apply. */
  errors: string[];
}

/** A hunk decision expressed against a parsed patch entry. */
export interface HunkDecision {
  /** File path exactly as parsed (without the `a/` / `b/` prefix). */
  path: string;
  /** 0-based hunk index within the file. */
  hunkIndex: number;
  action: "accept" | "reject";
}

export interface HunkRef {
  /** 1-based ordinal across the whole patch, in patch order. */
  ordinal: number;
  fileIndex: number;
  hunkIndex: number;
  path: string;
  header: string;
  id: string;
  additions: number;
  deletions: number;
}

export type HunkErrorCode =
  | "malformed-patch"
  | "conflict"
  | "unknown-hunk"
  | "ambiguous-selection"
  | "unsafe-path"
  | "unsupported"
  | "io";

export class HunkApplyError extends Error {
  readonly code: HunkErrorCode;

  constructor(code: HunkErrorCode, message: string) {
    super(message);
    this.name = "HunkApplyError";
    this.code = code;
  }
}
