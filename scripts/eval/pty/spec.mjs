// Licensed under the Apache License, Version 2.0.
// Minimal YAML subset parser + validator for specs/eval-enterprise-parity.yaml.
import { readFileSync } from "node:fs";
export const SPEC_SCHEMA = "dirgha.eval.enterprise-parity/v1";
function stripComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) { if (ch === quote) quote = null; continue; }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "#" && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i);
  }
  return line;
}
function scalar(raw) {
  const v = raw.trim();
  if (v.startsWith("[") && v.endsWith("]")) { const inner = v.slice(1, -1).trim(); return inner ? inner.split(",").map(scalar) : []; }
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) return v.slice(1, -1);
  if (v === "true") return true;
  if (v === "false") return false;
  if (v === "null" || v === "~") return null;
  return /^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v;
}
export function parseYaml(text) {
  const lines = [];
  for (const raw of String(text).split(/\r?\n/)) {
    const cleaned = stripComment(raw).replace(/\s+$/, "");
    if (cleaned.trim()) lines.push({ indent: cleaned.length - cleaned.trimStart().length, content: cleaned.trim() });
  }
  let i = 0;
  const nested = (indent) => (lines[i] && lines[i].indent > indent ? parseBlock(lines[i].indent) : {});
  const parseMap = (indent, obj = {}) => {
    while (i < lines.length && lines[i].indent === indent && !lines[i].content.startsWith("- ")) {
      const { content } = lines[i++], colon = content.indexOf(":");
      if (colon < 1) throw new Error(`invalid YAML line: ${content}`);
      const key = content.slice(0, colon).trim(), rest = content.slice(colon + 1).trim();
      obj[key] = rest === "" ? nested(indent) : scalar(rest);
    }
    return obj;
  };
  const parseList = (indent) => {
    const arr = [];
    while (i < lines.length && lines[i].indent === indent && lines[i].content.startsWith("- ")) {
      const itemText = lines[i].content.slice(2).trim(), itemIndent = indent + 2, colon = itemText.indexOf(":");
      i++;
      if (colon < 1 || /^[[\]"']/.test(itemText)) { arr.push(scalar(itemText)); continue; }
      const item = {}, key = itemText.slice(0, colon).trim(), rest = itemText.slice(colon + 1).trim();
      item[key] = rest === "" ? nested(itemIndent) : scalar(rest);
      if (lines[i] && lines[i].indent === itemIndent) parseMap(itemIndent, item);
      arr.push(item);
    }
    return arr;
  };
  const parseBlock = (indent) => (lines[i] && lines[i].content.startsWith("- ") ? parseList(indent) : parseMap(indent));
  return parseBlock(lines[0]?.indent ?? 0);
}
export function parseAssertions(value) {
  const list = Array.isArray(value) ? value : typeof value === "string" ? value.trim().replace(/^\[|\]$/g, "").split(",") : [];
  const out = list.map((entry) => String(entry).trim()).filter(Boolean);
  if (out.length === 0 || out.some((entry) => !/^[a-z][a-z0-9_]*$/i.test(entry))) throw new Error(`invalid assertions: ${JSON.stringify(value)}`);
  return out;
}
export function loadSpec(path) {
  const raw = parseYaml(readFileSync(path, "utf8"));
  if (raw.schema !== SPEC_SCHEMA) throw new Error(`unsupported spec schema: ${String(raw.schema)}`);
  const cli = raw.capture?.cli ?? {}, geo = /^(\d+)x(\d+)$/.exec(String(cli.pty_geometry ?? ""));
  if (!geo) throw new Error(`invalid pty_geometry: ${String(cli.pty_geometry)}`);
  if (!Array.isArray(raw.tasks) || raw.tasks.length === 0) throw new Error("spec has no tasks");
  const seen = new Set();
  const tasks = raw.tasks.map((task) => {
    if (!task || typeof task.id !== "string" || typeof task.name !== "string" || seen.has(task.id)) throw new Error(`invalid task: ${JSON.stringify(task)}`);
    seen.add(task.id);
    return { id: task.id, name: task.name, assertions: parseAssertions(task.assertions) };
  });
  const arms = (raw.arms ?? []).map((arm) => ({ id: String(arm.id), binary: String(arm.binary), profile: arm.profile === undefined ? undefined : String(arm.profile), public_export: arm.public_export === true }));
  return {
    schema: raw.schema,
    capture: { cli: { pty_geometry: String(cli.pty_geometry), geometry: { cols: Number(geo[1]), rows: Number(geo[2]) }, recorder: String(cli.recorder ?? "asciinema"), jitter_fps: Number(cli.jitter_fps ?? 5), max_redraw_spikes_per_min: Number(cli.max_redraw_spikes_per_min ?? 2), forbid_raw_escape_leaks: cli.forbid_raw_escape_leaks !== false }, desktop: raw.capture?.desktop ?? {} },
    arms,
    tasks,
  };
}
