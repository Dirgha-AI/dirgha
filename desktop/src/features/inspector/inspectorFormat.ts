export function languageFor(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase();
  return (
    {
      py: "python",
      ts: "typescript",
      tsx: "typescript",
      js: "javascript",
      jsx: "javascript",
      rs: "rust",
      json: "json",
      md: "markdown",
      css: "css",
      html: "html",
      yaml: "yaml",
      yml: "yaml",
      toml: "ini",
    }[extension ?? ""] ?? "plaintext"
  );
}

export function formatBytes(value: number | null): string {
  if (value === null) return "directory";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
}

/** Breadcrumb labels for a file path, root-first. */
export function pathBreadcrumbs(path: string): string[] {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.length > 0 ? parts : [path];
}

/** The last segment of a file path ("src/main.ts" → "main.ts"). */
export function baseNameOfPath(path: string): string {
  const parts = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) ?? path;
}
