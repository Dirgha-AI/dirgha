// SPDX-License-Identifier: Apache-2.0
import type { HunkData } from "react-diff-view";
import type { GitPullRequestDiffFile, GitReviewDiffLine } from "../../generated/app-server";

/** Build native renderer data directly; never interpolate a path into a patch. */
export function renderHunks(file: Pick<GitPullRequestDiffFile, "path" | "hunks">) {
  const hunks: HunkData[] = [];
  const noNewline: string[][] = [];
  for (const hunk of file.hunks) {
    const notes: string[] = [];
    const changes: HunkData["changes"] = [];
    for (const line of hunk.lines) {
      if (line.kind === "no-newline") notes.push(line.text);
      else changes.push(toChange(line));
    }
    hunks.push({
      content: `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${hunk.heading ? ` ${hunk.heading}` : ""}`,
      oldStart: hunk.oldStart, oldLines: hunk.oldLines,
      newStart: hunk.newStart, newLines: hunk.newLines,
      changes,
    });
    noNewline.push(notes);
  }
  return { hunks, noNewline };
}

function toChange(line: Exclude<GitReviewDiffLine, { kind: "no-newline" }>): HunkData["changes"][number] {
  if (line.kind === "add") return { type: "insert", content: line.text, isInsert: true, lineNumber: line.newLine! };
  if (line.kind === "delete") return { type: "delete", content: line.text, isDelete: true, lineNumber: line.oldLine! };
  return {
    type: "normal", content: line.text, isNormal: true,
    oldLineNumber: line.oldLine!, newLineNumber: line.newLine!,
  };
}
