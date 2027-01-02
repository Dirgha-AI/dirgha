export interface DroppedFileLike {
  readonly name?: string | null;
  readonly path?: string | null;
  readonly type?: string | null;
}

export interface DroppedTransferItemLike {
  readonly kind?: string | null;
  readonly type?: string | null;
  getAsFile?(): DroppedFileLike | null;
}

export interface DroppedTransferLike {
  readonly files?: ArrayLike<DroppedFileLike> | null;
  readonly items?: ArrayLike<DroppedTransferItemLike> | null;
}

export interface DroppedAttachments {
  /** Paths that join the composer's existing attachment list. */
  accepted: string[];
  /** File entries that were refused: outside the workspace, parent traversal, nameless files. */
  rejected: string[];
  /** Non-file payload types (text, links) that are not attachments and are left to the browser. */
  ignored: string[];
}

export function normalizedPath(path: string): string {
  return path.replaceAll("\\", "/").replace(/\/+$/, "");
}

export function isInsideWorkspace(path: string, workspace: string): boolean {
  const candidate = normalizedPath(path);
  const root = normalizedPath(workspace);
  if (candidate.split("/").includes("..")) return false;
  return candidate === root || candidate.startsWith(`${root}/`);
}

export function fileName(path: string): string {
  return normalizedPath(path).split("/").at(-1) ?? path;
}

export function withContextFiles(
  prompt: string,
  paths: string[],
  workspace: string | undefined,
): string {
  if (!paths.length) return prompt;
  const root = workspace ? normalizedPath(workspace) : "";
  const references = paths.map((path) => {
    const normalized = normalizedPath(path);
    return normalized.startsWith(`${root}/`)
      ? normalized.slice(root.length + 1)
      : normalized;
  });
  return [
    prompt,
    "",
    "Attached workspace context:",
    ...references.map((path) => `- ${path}`),
  ].join("\n");
}

/** True when a drag carries files, so the composer should claim the drop. */
export function transferHasFiles(
  transfer: DroppedTransferLike | null | undefined,
): boolean {
  if (!transfer) return false;
  if (transfer.files && transfer.files.length > 0) return true;
  if (!transfer.items) return false;
  for (const item of Array.from(transfer.items)) {
    if (item.kind === "file") return true;
  }
  return false;
}

function createDropCollector(workspace: string | undefined) {
  const accepted: string[] = [];
  const rejected: string[] = [];
  const ignored: string[] = [];
  const seen = new Set<string>();
  const takePath = (raw: string) => {
    const path = typeof raw === "string" ? raw.trim() : "";
    if (!path) {
      rejected.push("(empty path)");
      return;
    }
    if (workspace && !isInsideWorkspace(path, workspace)) {
      rejected.push(path);
      return;
    }
    const key = normalizedPath(path);
    if (seen.has(key)) return;
    seen.add(key);
    accepted.push(path);
  };
  const takeFile = (file: DroppedFileLike) => {
    const hostPath = typeof file.path === "string" ? file.path.trim() : "";
    if (hostPath) {
      takePath(hostPath);
      return;
    }
    // Browsers never expose the host path of a dropped File, so its name is
    // the workspace-relative reference the attachment pipeline carries.
    const name = typeof file.name === "string" ? file.name.trim() : "";
    if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
      rejected.push(name || "(unnamed file)");
      return;
    }
    takePath(workspace ? `${normalizedPath(workspace)}/${name}` : name);
  };
  return { accepted, rejected, ignored, takePath, takeFile };
}

/** Maps filesystem paths from a native drag-drop payload onto the attachment list. */
export function attachmentsFromDroppedPaths(
  paths: readonly string[],
  workspace: string | undefined,
): DroppedAttachments {
  const collector = createDropCollector(workspace);
  for (const raw of paths) collector.takePath(raw);
  return {
    accepted: collector.accepted,
    rejected: collector.rejected,
    ignored: collector.ignored,
  };
}

/** Maps DOM `DataTransfer` files onto the attachment list. */
export function attachmentsFromDroppedFiles(
  files: readonly DroppedFileLike[],
  workspace: string | undefined,
): DroppedAttachments {
  const collector = createDropCollector(workspace);
  for (const file of files) collector.takeFile(file);
  return {
    accepted: collector.accepted,
    rejected: collector.rejected,
    ignored: collector.ignored,
  };
}

/** Maps a DOM drop's `dataTransfer` onto the attachment list, ignoring non-file payloads. */
export function attachmentsFromDropTransfer(
  transfer: DroppedTransferLike | null | undefined,
  workspace: string | undefined,
): DroppedAttachments {
  const collector = createDropCollector(workspace);
  const items = transfer?.items ? Array.from(transfer.items) : [];
  for (const item of items) {
    if (item.kind === "file") {
      const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      if (file) collector.takeFile(file);
      else collector.rejected.push(item.type || "file");
      continue;
    }
    // Text, links and other non-file payloads are not workspace attachments.
    collector.ignored.push(item.type || item.kind || "item");
  }
  if (items.length === 0 && transfer?.files) {
    for (const file of Array.from(transfer.files)) collector.takeFile(file);
  }
  return {
    accepted: collector.accepted,
    rejected: collector.rejected,
    ignored: collector.ignored,
  };
}
