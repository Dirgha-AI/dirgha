/**
 * Deterministic Kubernetes / Terraform audit and right-sizing drafts.
 *
 * Fixture YAML/Terraform files are scanned for missing resource limits,
 * mutable `:latest` image tags, open `0.0.0.0/0` CIDRs, missing replicas or
 * PodDisruptionBudgets, public storage, unencrypted storage, and oversized
 * instance classes. Findings carry a deterministic unified-diff draft that is
 * pending approval and never applied automatically.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { readdir, readFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { parseStackYaml } from "../stack/yaml.js";
import {
  createOptimizationDraft,
  sha256Hex,
  type OptimizationDraft,
} from "./approval.js";
import { createUnifiedDiff } from "./diff.js";

export interface InfraSource {
  path: string;
  content: string;
}

export type InfraRule =
  | "k8s_missing_resource_limits"
  | "k8s_latest_image_tag"
  | "k8s_open_cidr"
  | "k8s_missing_replicas"
  | "k8s_missing_pdb"
  | "tf_open_ingress"
  | "tf_public_storage"
  | "tf_unencrypted_storage"
  | "tf_instance_right_sizing";

export interface InfraFinding {
  id: string;
  rule: InfraRule;
  severity: "high" | "medium" | "low";
  path: string;
  line?: number;
  resource?: string;
  message: string;
  evidence: string;
  suggestedFix: string;
}

export interface InfraAuditResult {
  findings: InfraFinding[];
  riskFlags: string[];
  draft: OptimizationDraft;
  summary: string;
}

interface LineEdit {
  line: number;
  kind: "replace" | "insertAfter";
  lines: string[];
}

interface YamlDocEntry {
  path: string;
  start: number;
  end: number;
  doc: Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeLines(content: string): string[] {
  const lines = content.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function parseYamlDocs(path: string, content: string): {
  lines: string[];
  docs: YamlDocEntry[];
} {
  const lines = normalizeLines(content);
  const ranges: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index]!.trim() === "---") {
      if (index > start) ranges.push({ start, end: index });
      start = index + 1;
    }
  }
  if (start < lines.length) ranges.push({ start, end: lines.length });
  const docs: YamlDocEntry[] = [];
  for (const range of ranges) {
    const text = lines.slice(range.start, range.end).join("\n");
    if (text.trim().length === 0) continue;
    try {
      const parsed = parseStackYaml(text);
      if (isRecord(parsed)) {
        docs.push({ path, start: range.start, end: range.end, doc: parsed });
      }
    } catch {
      // Fixture files are expected to be valid; ignore unparseable docs.
    }
  }
  return { lines, docs };
}

function metadataName(doc: Record<string, unknown>): string {
  const metadata = doc.metadata;
  return isRecord(metadata) && typeof metadata.name === "string" ? metadata.name : "unnamed";
}

function metadataLabels(doc: Record<string, unknown>): Record<string, unknown> {
  const metadata = doc.metadata;
  return isRecord(metadata) && isRecord(metadata.labels) ? metadata.labels : {};
}

function containersOf(doc: Record<string, unknown>): Array<Record<string, unknown>> {
  const kind = typeof doc.kind === "string" ? doc.kind : "";
  const spec = isRecord(doc.spec) ? doc.spec : {};
  let podSpec: unknown;
  if (kind === "CronJob") {
    const jobTemplate = isRecord(spec.jobTemplate) ? spec.jobTemplate : {};
    const jobSpec = isRecord(jobTemplate.spec) ? jobTemplate.spec : {};
    const template = isRecord(jobSpec.template) ? jobSpec.template : {};
    podSpec = template.spec;
  } else {
    const template = isRecord(spec.template) ? spec.template : {};
    podSpec = template.spec;
  }
  if (!isRecord(podSpec)) return [];
  const containers: Array<Record<string, unknown>> = [];
  if (Array.isArray(podSpec.containers)) {
    for (const item of podSpec.containers) if (isRecord(item)) containers.push(item);
  }
  return containers;
}

function imageHasMutableTag(image: string): boolean {
  if (image.includes("@")) return false;
  const lastSegment = image.split("/").pop() ?? image;
  if (!lastSegment.includes(":")) return true;
  return lastSegment.endsWith(":latest");
}

function pinImage(image: string): string {
  if (image.endsWith(":latest")) return `${image.slice(0, -":latest".length)}:pinned`;
  if (image.includes("@")) return image;
  const lastSegment = image.split("/").pop() ?? image;
  return lastSegment.includes(":") ? image : `${image}:pinned`;
}

const RESOURCE_BLOCK = [
  "resources:",
  "  requests:",
  "    cpu: 100m",
  "    memory: 128Mi",
  "  limits:",
  "    cpu: 500m",
  "    memory: 512Mi",
];

function findImageLine(lines: string[], start: number, end: number, image?: string): number | null {
  for (let index = start; index < end; index += 1) {
    const line = lines[index]!;
    if (!/^\s*image:\s*/.test(line)) continue;
    if (image === undefined || line.includes(image)) return index;
  }
  return null;
}

function findSpecLine(lines: string[], start: number, end: number): number | null {
  for (let index = start; index < end; index += 1) {
    if (/^\s*spec:\s*$/.test(lines[index]!)) return index;
  }
  return null;
}

function nearestTerraformResource(lines: string[], lineIndex: number): string | undefined {
  for (let index = lineIndex; index >= 0; index -= 1) {
    const match = /^\s*resource\s+"([^"]+)"\s+"([^"]+)"/.exec(lines[index]!);
    if (match) return `${match[1]}.${match[2]}`;
  }
  return undefined;
}

function downsizedInstanceType(value: string): string | null {
  const match = /^(.*?)(\d*)xlarge(.*)$/.exec(value);
  if (!match) return null;
  const sizeText = match[2] ?? "";
  const size = sizeText === "" ? 4 : Number(sizeText);
  if (!Number.isFinite(size) || size < 4) return null;
  const map: Record<number, number> = { 4: 2, 8: 4, 12: 6, 16: 8, 24: 12, 32: 16, 48: 24 };
  const next = map[size];
  if (next === undefined) return null;
  return `${match[1] ?? ""}${next}xlarge${match[3] ?? ""}`;
}

/** Audit fixture Kubernetes YAML and Terraform files deterministically. */
export function auditInfraFiles(sources: readonly InfraSource[]): InfraAuditResult {
  const sorted = [...sources].sort((a, b) => a.path.localeCompare(b.path));
  const findings: InfraFinding[] = [];
  const editsByFile = new Map<string, LineEdit[]>();
  const appendByFile = new Map<string, string[]>();
  const originalByFile = new Map<string, string>();

  const addEdit = (path: string, edit: LineEdit): void => {
    const list = editsByFile.get(path) ?? [];
    list.push(edit);
    editsByFile.set(path, list);
  };

  const yamlFiles = sorted.filter((source) => /\.ya?ml$/i.test(source.path));
  const parsedYaml = yamlFiles.map((source) => {
    originalByFile.set(source.path, source.content);
    return { source, ...parseYamlDocs(source.path, source.content) };
  });

  const pdbNames = new Set<string>();
  const pdbApps = new Set<string>();
  for (const file of parsedYaml) {
    for (const entry of file.docs) {
      if (entry.doc.kind !== "PodDisruptionBudget") continue;
      pdbNames.add(metadataName(entry.doc));
      const spec = isRecord(entry.doc.spec) ? entry.doc.spec : {};
      const selector = isRecord(spec.selector) ? spec.selector : {};
      const labels = isRecord(selector.matchLabels) ? selector.matchLabels : {};
      if (typeof labels.app === "string") pdbApps.add(labels.app);
    }
  }

  for (const file of parsedYaml) {
    const { source, lines, docs } = file;
    for (const entry of docs) {
      const doc = entry.doc;
      const kind = typeof doc.kind === "string" ? doc.kind : "";
      const name = metadataName(doc);
      const resource = `${kind}/${name}`;
      const isWorkload = ["Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "CronJob"].includes(kind);

      if (isWorkload) {
        const containers = containersOf(doc);
        for (const container of containers) {
          const containerName = typeof container.name === "string" ? container.name : "container";
          const image = typeof container.image === "string" ? container.image : undefined;
          const resources = isRecord(container.resources) ? container.resources : undefined;
          const limits = resources && isRecord(resources.limits) ? resources.limits : undefined;
          const hasLimits =
            limits !== undefined &&
            limits.cpu !== undefined &&
            limits.memory !== undefined;
          if (!hasLimits) {
            const line = findImageLine(lines, entry.start, entry.end, image);
            findings.push({
              id: `${source.path}:${resource}:${containerName}:k8s_missing_resource_limits`,
              rule: "k8s_missing_resource_limits",
              severity: "medium",
              path: source.path,
              line: line !== null ? line + 1 : entry.start + 1,
              resource,
              message: `${resource} container ${containerName} is missing CPU/memory limits`,
              evidence: image ? `image: ${image}` : `container ${containerName}`,
              suggestedFix: "Set resources.requests and resources.limits for cpu and memory.",
            });
            if (line !== null) {
              const indent = /^(\s*)/.exec(lines[line]!)![1] ?? "";
              const existing = editsByFile.get(source.path) ?? [];
              const already = existing.some((edit) => edit.line === line && edit.kind === "insertAfter");
              if (!already) {
                addEdit(source.path, {
                  line,
                  kind: "insertAfter",
                  lines: RESOURCE_BLOCK.map((blockLine) => `${indent}${blockLine}`),
                });
              }
            }
          }
          if (image !== undefined && imageHasMutableTag(image)) {
            const line = findImageLine(lines, entry.start, entry.end, image);
            findings.push({
              id: `${source.path}:${resource}:${containerName}:k8s_latest_image_tag`,
              rule: "k8s_latest_image_tag",
              severity: "medium",
              path: source.path,
              line: line !== null ? line + 1 : entry.start + 1,
              resource,
              message: `${resource} uses a mutable image tag: ${image}`,
              evidence: image,
              suggestedFix: "Pin the image to an immutable version tag or digest (draft uses :pinned).",
            });
            if (line !== null) {
              const lineText = lines[line]!;
              const match = /^(\s*image:\s*)(["']?)([^"'\s#]+)\2(\s*(?:#.*)?)$/.exec(lineText);
              if (match) {
                const pinned = pinImage(match[3]!);
                addEdit(source.path, {
                  line,
                  kind: "replace",
                  lines: [`${match[1]}${match[2]}${pinned}${match[2]}${match[4]}`],
                });
              }
            }
          }
        }

        if (kind === "Deployment" || kind === "StatefulSet") {
          const spec = isRecord(doc.spec) ? doc.spec : {};
          if (spec.replicas === undefined) {
            const line = findSpecLine(lines, entry.start, entry.end);
            findings.push({
              id: `${source.path}:${resource}:k8s_missing_replicas`,
              rule: "k8s_missing_replicas",
              severity: "medium",
              path: source.path,
              line: line !== null ? line + 1 : entry.start + 1,
              resource,
              message: `${resource} does not set spec.replicas (defaults to 1)`,
              evidence: `kind: ${kind}`,
              suggestedFix: "Set spec.replicas to at least 2 for availability.",
            });
            if (line !== null) {
              const indent = /^(\s*)/.exec(lines[line]!)![1] ?? "";
              addEdit(source.path, {
                line,
                kind: "insertAfter",
                lines: [`${indent}  replicas: 2`],
              });
            }
          }
        }

        if (kind === "Deployment" || kind === "StatefulSet") {
          const labels = metadataLabels(doc);
          const app = typeof labels.app === "string" ? labels.app : name;
          const hasPdb = pdbNames.has(`${name}-pdb`) || pdbNames.has(name) || pdbApps.has(app);
          if (!hasPdb) {
            findings.push({
              id: `${source.path}:${resource}:k8s_missing_pdb`,
              rule: "k8s_missing_pdb",
              severity: "medium",
              path: source.path,
              resource,
              message: `${resource} has no PodDisruptionBudget`,
              evidence: `selector app=${app}`,
              suggestedFix: "Add a PodDisruptionBudget with minAvailable: 1 for the workload selector.",
            });
            const appended = appendByFile.get(source.path) ?? [];
            appended.push(
              "---",
              "apiVersion: policy/v1",
              "kind: PodDisruptionBudget",
              "metadata:",
              `  name: ${name}-pdb`,
              "spec:",
              "  minAvailable: 1",
              "  selector:",
              "    matchLabels:",
              `      app: ${app}`,
            );
            appendByFile.set(source.path, appended);
          }
        }
      }

      for (let index = entry.start; index < entry.end; index += 1) {
        const line = lines[index]!;
        if (!line.includes("0.0.0.0/0") && !line.includes("::/0")) continue;
        findings.push({
          id: `${source.path}:${index + 1}:k8s_open_cidr`,
          rule: "k8s_open_cidr",
          severity: "high",
          path: source.path,
          line: index + 1,
          resource: kind ? `${kind}/${name}` : undefined,
          message: "Open CIDR 0.0.0.0/0 or ::/0 allows traffic from any address",
          evidence: line.trim(),
          suggestedFix: "Restrict the CIDR to trusted networks (draft uses 10.0.0.0/8 / fc00::/7 placeholders).",
        });
        const replaced = line
          .replaceAll("0.0.0.0/0", "10.0.0.0/8")
          .replaceAll("::/0", "fc00::/7");
        addEdit(source.path, { line: index, kind: "replace", lines: [replaced] });
      }
    }
  }

  const tfFiles = sorted.filter((source) => /\.tf$/i.test(source.path));
  for (const source of tfFiles) {
    originalByFile.set(source.path, source.content);
    const lines = normalizeLines(source.content);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]!;
      const resource = nearestTerraformResource(lines, index);

      if (line.includes("0.0.0.0/0") || line.includes("::/0")) {
        findings.push({
          id: `${source.path}:${index + 1}:tf_open_ingress`,
          rule: "tf_open_ingress",
          severity: "high",
          path: source.path,
          line: index + 1,
          resource,
          message: "Terraform ingress opens 0.0.0.0/0 or ::/0 to the world",
          evidence: line.trim(),
          suggestedFix: "Restrict ingress cidr_blocks to trusted CIDRs (draft uses private placeholders).",
        });
        const replaced = line
          .replaceAll("0.0.0.0/0", "10.0.0.0/8")
          .replaceAll("::/0", "fc00::/7");
        addEdit(source.path, { line: index, kind: "replace", lines: [replaced] });
      }

      const publicAcl = /(acl\s*=\s*")(public-read-write|public-read)(")/.exec(line);
      const publicAccessible = /(publicly_accessible\s*=\s*)(true)\b/.exec(line);
      const publicAclsOff = /(block_public_acls\s*=\s*)(false)\b/.exec(line);
      if (publicAcl || publicAccessible || publicAclsOff) {
        findings.push({
          id: `${source.path}:${index + 1}:tf_public_storage`,
          rule: "tf_public_storage",
          severity: "high",
          path: source.path,
          line: index + 1,
          resource,
          message: "Terraform storage/database is exposed publicly",
          evidence: line.trim(),
          suggestedFix: "Use private ACLs, disable public access, and keep databases private.",
        });
        const replaced = publicAcl
          ? line.replace(/(acl\s*=\s*")public-read(?:-write)?(")/, "$1private$2")
          : publicAccessible
            ? line.replace(/(publicly_accessible\s*=\s*)true\b/, "$1false")
            : line.replace(/(block_public_acls\s*=\s*)false\b/, "$1true");
        addEdit(source.path, { line: index, kind: "replace", lines: [replaced] });
      }

      if (/(storage_encrypted\s*=\s*)(false)\b/.test(line)) {
        findings.push({
          id: `${source.path}:${index + 1}:tf_unencrypted_storage`,
          rule: "tf_unencrypted_storage",
          severity: "high",
          path: source.path,
          line: index + 1,
          resource,
          message: "Terraform database/storage disables encryption at rest",
          evidence: line.trim(),
          suggestedFix: "Enable storage_encrypted = true.",
        });
        addEdit(source.path, {
          line: index,
          kind: "replace",
          lines: [line.replace(/(storage_encrypted\s*=\s*)false\b/, "$1true")],
        });
      }

      const instanceMatch = /(instance_type\s*=\s*")([^"]+)(")/.exec(line);
      if (instanceMatch) {
        const current = instanceMatch[2]!;
        const downsized = downsizedInstanceType(current);
        if (downsized) {
          findings.push({
            id: `${source.path}:${index + 1}:tf_instance_right_sizing`,
            rule: "tf_instance_right_sizing",
            severity: "medium",
            path: source.path,
            line: index + 1,
            resource,
            message: `Instance type ${current} looks oversized for a default workload`,
            evidence: line.trim(),
            suggestedFix: `Verify utilization before applying; draft right-sizes to ${downsized}.`,
          });
          addEdit(source.path, {
            line: index,
            kind: "replace",
            lines: [line.replace(instanceMatch[0], `${instanceMatch[1]}${downsized}${instanceMatch[3]}`)],
          });
        }
      }
    }
  }

  const patches: string[] = [];
  for (const source of sorted) {
    const original = originalByFile.get(source.path);
    if (original === undefined) continue;
    let lines = normalizeLines(original);
    const edits = editsByFile.get(source.path) ?? [];
    const deduped: LineEdit[] = [];
    const seen = new Set<string>();
    for (const edit of edits) {
      const key = `${edit.line}:${edit.kind}:${edit.lines.join("\n")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(edit);
    }
    deduped.sort((a, b) => b.line - a.line || (a.kind === b.kind ? 0 : a.kind === "replace" ? 1 : -1));
    for (const edit of deduped) {
      if (edit.line < 0 || edit.line >= lines.length) continue;
      if (edit.kind === "replace") {
        lines.splice(edit.line, 1, ...edit.lines);
      } else {
        lines.splice(edit.line + 1, 0, ...edit.lines);
      }
    }
    const appended = appendByFile.get(source.path);
    if (appended && appended.length > 0) lines.push(...appended);
    const updated = `${lines.join("\n")}\n`;
    const patch = createUnifiedDiff(source.path, original, updated);
    if (patch.trim().length > 0) patches.push(patch);
  }

  const riskFlags = [...new Set(findings.map((finding) => finding.rule))].sort();
  const draftPatch = patches.join("");
  const digestSeed = sha256Hex(findings.map((finding) => finding.id).sort().join("\n")).slice(0, 12);
  const draft = createOptimizationDraft({
    draftId: `infra-${digestSeed}`,
    title: "Infrastructure right-sizing draft",
    filename: "infra-draft.patch",
    patch: draftPatch,
    notes: [
      `${findings.length} finding(s): ${riskFlags.join(", ") || "none"}`,
      "Draft uses placeholder values (:pinned, 10.0.0.0/8, right-sized instance); review before applying.",
      "Pending approval; never auto-applied or pushed.",
    ],
  });
  const summary = findings.length === 0
    ? "0 infra findings"
    : `${findings.length} infra finding(s): ${riskFlags.map((flag) => `${flag}=${findings.filter((f) => f.rule === flag).length}`).join(", ")}`;

  return { findings, riskFlags, draft, summary };
}

async function walkInfra(root: string, dir: string, out: string[]): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      await walkInfra(root, full, out);
    } else if (entry.isFile() && /\.(ya?ml|tf)$/i.test(entry.name)) {
      out.push(relative(root, full).split(sep).join("/"));
    }
  }
}

/** Read all Kubernetes YAML and Terraform files under `root` and audit them. */
export async function auditInfraDirectory(root: string): Promise<InfraAuditResult> {
  const paths: string[] = [];
  await walkInfra(root, root, paths);
  const sources: InfraSource[] = [];
  for (const path of paths) {
    sources.push({ path, content: await readFile(join(root, path), "utf8") });
  }
  return auditInfraFiles(sources);
}
