/**
 * Minimal YAML subset for Dirgha stack manifests and module registries:
 * nested mappings, sequences, scalar values, inline arrays and comments.
 * Anchors, tags, flow mappings, block scalars, multi-line values, duplicate keys
 * and complex keys are deliberately rejected.
 *
 * Licensed under the Apache License, Version 2.0.
 */

function stripComment(line: string): string {
  let quote: string | null = null;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote) {
      if (char === quote) {
        if (quote === "'" && line[index + 1] === "'") {
          index += 1;
          continue;
        }
        quote = null;
      } else if (char === "\\" && quote === '"') {
        index += 1;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "#" && (index === 0 || /\s/.test(line[index - 1]!))) {
      return line.slice(0, index);
    }
  }
  return line;
}

function splitInlineArray(value: string): string[] {
  const items: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]!;
    if (quote) {
      if (char === quote) {
        if (quote === "'" && value[index + 1] === "'") {
          index += 1;
          continue;
        }
        quote = null;
      } else if (char === "\\" && quote === '"') {
        index += 1;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth < 0) throw new Error("unexpected closing bracket in inline array");
    } else if (char === "," && depth === 0) {
      items.push(value.slice(start, index).trim());
      start = index + 1;
    }
  }
  if (quote !== null || depth !== 0) throw new Error("unterminated inline array");
  const tail = value.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function parseScalar(raw: string): unknown {
  const value = raw.trim();
  if (value === "") return null;
  if (value.startsWith('"')) {
    if (!value.endsWith('"') || value.length < 2) throw new Error("unterminated double-quoted scalar");
    return JSON.parse(value) as unknown;
  }
  if (value.startsWith("'")) {
    if (!value.endsWith("'") || value.length < 2) throw new Error("unterminated single-quoted scalar");
    return value.slice(1, -1).replace(/''/g, "'");
  }
  if (value === "true") return true;
  if (value === "false") return false;
  if (value === "null" || value === "~") return null;
  if (/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return Number(value);
  if (value.startsWith("[")) {
    if (!value.endsWith("]")) throw new Error("unterminated inline array");
    return splitInlineArray(value.slice(1, -1)).map(parseScalar);
  }
  if (/[{}&*!|>]/.test(value) || /^[@`%]/.test(value)) {
    throw new Error(`unsupported YAML scalar or construct: ${value}`);
  }
  return value;
}

function splitKeyValue(line: string): [string, string] {
  let quote: string | null = null;
  let depth = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote) {
      if (char === quote) {
        if (quote === "'" && line[index + 1] === "'") {
          index += 1;
          continue;
        }
        quote = null;
      } else if (char === "\\" && quote === '"') {
        index += 1;
      }
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
    } else if (char === ":" && depth === 0 && (index + 1 === line.length || /\s/.test(line[index + 1]!))) {
      return [line.slice(0, index).trim(), line.slice(index + 1).trim()];
    }
  }
  throw new Error(`expected key: value mapping: ${line}`);
}

function trySplitKeyValue(line: string): [string, string] | null {
  try {
    return splitKeyValue(line);
  } catch {
    return null;
  }
}

function isSequence(content: string): boolean {
  return content === "-" || content.startsWith("- ");
}

interface YamlLine {
  indent: number;
  content: string;
  line: number;
}

export function parseStackYaml(text: string): unknown {
  if (typeof text !== "string") throw new Error("YAML input must be a string");
  const lines: YamlLine[] = [];
  for (const [index, raw] of text.split(/\r?\n/).entries()) {
    if (raw.includes("\t")) throw new Error(`YAML line ${index + 1} contains a tab`);
    const withoutComment = stripComment(raw).replace(/\s+$/, "");
    if (!withoutComment.trim()) continue;
    if (withoutComment.trim() === "---" || withoutComment.trim() === "...") {
      throw new Error("multiple YAML documents are not supported");
    }
    const indent = withoutComment.length - withoutComment.trimStart().length;
    lines.push({ indent, content: withoutComment.trimStart(), line: index + 1 });
  }
  if (lines.length === 0) return null;

  function parseBlock(start: number, indent: number): { value: unknown; next: number } {
    const sequence = isSequence(lines[start]!.content);
    const container: Record<string, unknown> | unknown[] = sequence ? [] : {};
    let index = start;
    while (index < lines.length && lines[index]!.indent >= indent) {
      const current = lines[index]!;
      if (current.indent !== indent) throw new Error(`YAML line ${current.line} has unexpected indentation`);
      if (sequence) {
        if (!isSequence(current.content)) throw new Error(`YAML line ${current.line} mixes array and mapping syntax`);
        const item = current.content === "-" ? "" : current.content.slice(2).trimStart();
        if (item === "") {
          index += 1;
          if (index < lines.length && lines[index]!.indent > indent) {
            const nested = parseBlock(index, lines[index]!.indent);
            (container as unknown[]).push(nested.value);
            index = nested.next;
          } else {
            (container as unknown[]).push(null);
          }
          continue;
        }
        if (trySplitKeyValue(item) !== null) {
          lines[index] = { indent: indent + 2, content: item, line: current.line };
          const nested = parseBlock(index, indent + 2);
          (container as unknown[]).push(nested.value);
          index = nested.next;
          continue;
        }
        (container as unknown[]).push(parseScalar(item));
        index += 1;
        continue;
      }
      if (isSequence(current.content)) throw new Error(`YAML line ${current.line} mixes mapping and array syntax`);
      const mapping = container as Record<string, unknown>;
      const [rawKey, rawValue] = splitKeyValue(current.content);
      const key = parseScalar(rawKey);
      if (typeof key !== "string" || key.length === 0) throw new Error(`YAML line ${current.line} has an invalid key`);
      if (Object.hasOwn(mapping, key)) throw new Error(`YAML line ${current.line} has duplicate key: ${key}`);
      if (rawValue === "") {
        if (index + 1 < lines.length && lines[index + 1]!.indent > indent) {
          const nested = parseBlock(index + 1, lines[index + 1]!.indent);
          mapping[key] = nested.value;
          index = nested.next;
        } else {
          mapping[key] = null;
          index += 1;
        }
      } else {
        mapping[key] = parseScalar(rawValue);
        index += 1;
      }
    }
    return { value: container, next: index };
  }

  const result = parseBlock(0, lines[0]!.indent);
  if (result.next !== lines.length) throw new Error("YAML document has trailing content");
  return result.value;
}
