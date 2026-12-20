import type {
  DocumentSymbol,
  Location,
  LspSymbol,
  Range,
  SymbolInformation,
  WorkspaceSymbolEntry,
} from "./protocol";

// ── File URI helpers ───────────────────────────────────────────────────────

function normalizeSeparators(path: string): string {
  return path.replace(/\\/g, "/");
}

export function isAbsolutePath(path: string): boolean {
  return path.startsWith("/") || /^[A-Za-z]:\//.test(path);
}

/** Workspace-relative or absolute path → `file://` URI. */
export function pathToFileUri(workspaceRoot: string, path: string): string {
  const normalizedRoot = normalizeSeparators(workspaceRoot).replace(/\/+$/, "");
  const normalizedPath = normalizeSeparators(path);
  const absolute =
    normalizedPath === "" || normalizedPath === "."
      ? normalizedRoot
      : isAbsolutePath(normalizedPath)
        ? normalizedPath
        : `${normalizedRoot}/${normalizedPath}`;
  const withSlash = absolute.startsWith("/") ? absolute : `/${absolute}`;
  return `file://${encodeURI(withSlash).replaceAll("#", "%23").replaceAll("?", "%3F")}`;
}

/** `file://` URI → absolute filesystem path (best effort). */
export function fileUriToPath(uri: string): string {
  if (!uri.startsWith("file://")) return uri;
  let raw = uri.slice("file://".length);
  if (!raw.startsWith("/")) {
    // A non-empty authority (`file://host/path`) is not used by language
    // servers in practice; keep the path component only.
    const slash = raw.indexOf("/");
    raw = slash >= 0 ? raw.slice(slash) : raw;
  }
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw; // Fail soft on bad percent-encoding; still a location.
  }
}

/**
 * Turn a server location URI into the path shape the workbench uses:
 * workspace-relative when the URI is inside `workspaceRoot`, otherwise the
 * absolute path. Non-file URIs are returned unchanged.
 */
export function workspacePathFromUri(
  uri: string,
  workspaceRoot: string,
): string {
  if (!uri.startsWith("file://")) return uri;
  const filePath = normalizeSeparators(fileUriToPath(uri));
  const root = normalizeSeparators(workspaceRoot).replace(/\/+$/, "");
  if (root === "") return filePath;
  if (filePath === root) return "";
  if (filePath.startsWith(`${root}/`)) return filePath.slice(root.length + 1);
  return filePath;
}

export function basenameOf(path: string): string {
  const normalized = normalizeSeparators(path);
  const lastSlash = normalized.lastIndexOf("/");
  return lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
}

/** 1-based `path:line:column` label for display. */
export function formatLocationSuffix(range: Range): string {
  return `${range.start.line + 1}:${range.start.character + 1}`;
}

// ── Server result normalization ────────────────────────────────────────────

function asLocation(value: unknown): Location | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const range = record.range as Range | undefined;
  if (typeof record.uri !== "string" || !range?.start || !range.end) return null;
  return { uri: record.uri, range };
}

function asLocationLink(value: unknown): Location | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.targetUri !== "string") return null;
  const selection = record.targetSelectionRange as Range | undefined;
  const target = record.targetRange as Range | undefined;
  const range = selection?.start && selection.end ? selection : target;
  if (!range?.start || !range.end) return null;
  return { uri: record.targetUri, range };
}

/** `textDocument/definition` returns Location | Location[] | LocationLink[]. */
export function normalizeDefinitionResult(result: unknown): Location[] {
  const values = Array.isArray(result) ? result : [result];
  const locations: Location[] = [];
  for (const value of values) {
    const location = asLocation(value) ?? asLocationLink(value);
    if (location) locations.push(location);
  }
  return locations;
}

export function normalizeReferenceResult(result: unknown): Location[] {
  if (!Array.isArray(result)) return [];
  return result
    .map((value) => asLocation(value))
    .filter((location): location is Location => location !== null);
}

function flattenDocumentSymbol(
  symbol: DocumentSymbol,
  uri: string,
  depth: number,
  containerName: string | undefined,
  into: LspSymbol[],
): void {
  into.push({
    name: symbol.name,
    kind: symbol.kind,
    detail: symbol.detail,
    containerName,
    uri,
    range: symbol.range,
    selectionRange: symbol.selectionRange,
    depth,
  });
  for (const child of symbol.children ?? []) {
    flattenDocumentSymbol(child, uri, depth + 1, symbol.name, into);
  }
}

/**
 * `textDocument/documentSymbol` returns either a hierarchical
 * `DocumentSymbol[]` (kept as a tree with depths) or a flat
 * `SymbolInformation[]`. Both normalize to `LspSymbol[]`.
 */
export function normalizeDocumentSymbols(
  result: unknown,
  uri: string,
): LspSymbol[] {
  if (!Array.isArray(result)) return [];
  const symbols: LspSymbol[] = [];
  for (const value of result) {
    if (typeof value !== "object" || value === null) continue;
    const record = value as Record<string, unknown>;
    if ("location" in record) {
      const info = value as SymbolInformation;
      const location = asLocation(record.location);
      if (location) {
        symbols.push({
          name: info.name,
          kind: info.kind,
          containerName: info.containerName,
          uri: location.uri,
          range: location.range,
          selectionRange: location.range,
          depth: 0,
        });
      }
      continue;
    }
    const symbol = value as DocumentSymbol;
    if (symbol.selectionRange && symbol.range) {
      flattenDocumentSymbol(symbol, uri, 0, undefined, symbols);
    }
  }
  return symbols;
}

/** `workspace/symbol` returns `SymbolInformation[]`/`WorkspaceSymbol[]`. */
export function normalizeWorkspaceSymbols(result: unknown): LspSymbol[] {
  if (!Array.isArray(result)) return [];
  const symbols: LspSymbol[] = [];
  for (const value of result) {
    if (typeof value !== "object" || value === null) continue;
    const entry = value as WorkspaceSymbolEntry;
    const location = asLocation(entry.location) ??
      (typeof entry.location?.uri === "string"
        ? { uri: entry.location.uri, range: zeroRange() }
        : null);
    if (!location) continue;
    symbols.push({
      name: entry.name,
      kind: entry.kind,
      containerName: entry.containerName,
      uri: location.uri,
      range: location.range,
      selectionRange: location.range,
      depth: 0,
    });
  }
  return symbols;
}

function zeroRange(): Range {
  return { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } };
}
