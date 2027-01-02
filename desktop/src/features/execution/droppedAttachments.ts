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
  /** Drop entries that were not attached: outside the workspace, non-file payloads, nameless files. */
  rejected: string[];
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

/** Maps filesystem paths from a native drag-drop payload onto the attachment list. */
export function attachmentsFromDroppedPaths(
  paths: readonly string[],
  workspace: string | undefined,
): DroppedAttachments {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const raw of paths) {
    const path = typeof raw === "string" ? raw.trim() : "";
    if (!path) {
      rejected.push("(empty path)");
      continue;
    }
    if (workspace && !isInsideWorkspace(path, workspace)) {
      rejected.push(path);
      continue;
    }
    const key = normalizedPath(path);
    if (!accepted.some((candidate) => normalizedPath(candidate) === key)) {
      accepted.push(path);
    }
  }
  return { accepted, rejected };
}

/** Maps DOM `DataTransfer` files onto the attachment list. */
export function attachmentsFromDroppedFiles(
  files: readonly DroppedFileLike[],
  workspace: string | undefined,
): DroppedAttachments {
  const accepted: string[] = [];
  const rejected: string[] = [];
  for (const file of files) {
    const hostPath = typeof file.path === "string" ? file.path.trim() : "";
    if (hostPath) {
      const mapped = attachmentsFromDroppedPaths([hostPath], workspace);
      accepted.push(...mapped.accepted);
      rejected.push(...mapped.rejected);
      continue;
    }
    // Browsers never expose the host path of a dropped File, so its name is
    // the workspace-relative reference the attachment pipeline carries.
    const name = typeof file.name === "string" ? file.name.trim() : "";
    if (!name || name === "." || name === ".." || /[\\/]/.test(name)) {
      rejected.push(name || "(unnamed file)");
      continue;
    }
    const reference = workspace ? `${normalizedPath(workspace)}/${name}` : name;
    const key = normalizedPath(reference);
    if (!accepted.some((candidate) => normalizedPath(candidate) === key)) {
      accepted.push(reference);
    }
  }
  return { accepted, rejected };
}

/** Maps a DOM drop's `dataTransfer` onto the attachment list, rejecting non-file payloads. */
export function attachmentsFromDropTransfer(
  transfer: DroppedTransferLike | null | undefined,
  workspace: string | undefined,
): DroppedAttachments {
  const items = transfer?.items ? Array.from(transfer.items) : [];
  const files: DroppedFileLike[] = [];
  const rejected: string[] = [];
  for (const item of items) {
    if (item.kind === "file") {
      const file = typeof item.getAsFile === "function" ? item.getAsFile() : null;
      if (file) files.push(file);
      else rejected.push(item.type || "file");
      continue;
    }
    // Text, links and other non-file payloads are not workspace attachments.
    rejected.push(item.type || item.kind || "item");
  }
  if (items.length === 0 && transfer?.files) {
    files.push(...Array.from(transfer.files));
  }
  const mapped = attachmentsFromDroppedFiles(files, workspace);
  return {
    accepted: mapped.accepted,
    rejected: [...rejected, ...mapped.rejected],
  };
}
