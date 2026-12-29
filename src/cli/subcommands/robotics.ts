/**
 * `dirgha robotics` — check an exported ROS 2 / MoveIt 2 package and a robot
 * policy contract.
 *
 *   dirgha robotics ros2-check --package <dir> [--expect-dof <n>] [--json]
 *   dirgha robotics policy-check --policy <id-or-path> [--expect-dof <n>] [--expect-horizon <n>] [--json]
 *
 * `ros2-check` reads package.xml, CMakeLists.txt, URDF, SRDF and the controller
 * and joint_limits YAML, and refuses an export that misses any of them.
 * `policy-check` validates a `dirgha.robot_policy/v1` contract without importing
 * a backend, and reports the SHA-256 of the policy module and contract.
 *
 * Exit codes: 0 every check passed · 1 a check failed · 2 usage or unreadable
 * input.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join, relative, resolve, sep } from "node:path";
import { stdout, stderr } from "node:process";
import { parseFlags } from "../flags.js";
import type { Subcommand, SubcommandCtx } from "./index.js";
const HELP = [
  "Usage:",
  "  dirgha robotics ros2-check --package <dir> [--expect-dof <n>] [--json]",
  "  dirgha robotics policy-check --policy <id-or-path> [--expect-dof <n>] [--expect-horizon <n>] [--json]",
  "",
  "  ros2-check    package.xml, CMakeLists.txt, URDF limits, SRDF references, controller and joint_limits YAML.",
  "  policy-check  dirgha.robot_policy/v1 contract: dof, chunk_horizon up to 128, observation/action, SHA-256.",
  "",
  "Exit codes: 0 passed · 1 a check failed · 2 usage or unreadable input.",
].join("\n");
type Flags = Record<string, string | boolean>;
interface Finding { code: string; message: string; file?: string }
function addFinding(findings: Finding[], code: string, message: string, file?: string): void {
  findings.push(file === undefined ? { code, message } : { code, message, file });
}
function sha256Hex(data: string | Buffer): string { return createHash("sha256").update(data).digest("hex"); }
function attr(text: string, name: string): string { return new RegExp(`\\b${name}="([^"]*)"`).exec(text)?.[1]?.trim() ?? ""; }
function finiteNumber(value: string): number | null { if (value === "") return null; const n = Number(value); return Number.isFinite(n) ? n : null; }
function parseArgs(argv: string[], allowed: Set<string>, label: string): { flags: Flags } | number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true) { stdout.write(HELP + "\n"); return 0; }
  if (positionals.length > 0) { stderr.write(`dirgha robotics ${label}: unexpected argument "${positionals[0]}"\n\n${HELP}\n`); return 2; }
  for (const key of Object.keys(flags)) {
    if (!allowed.has(key)) { stderr.write(`dirgha robotics ${label}: unknown flag --${key}\n\n${HELP}\n`); return 2; }
  }
  return { flags };
}
function positiveInt(value: string | boolean | undefined, flag: string): number | null | "error" {
  if (value === undefined) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) { stderr.write(`dirgha robotics: --${flag} must be a positive integer\n`); return "error"; }
  return parsed;
}
function withoutFirstPositional(argv: string[]): string[] {
  const first = parseFlags(argv).positionals[0];
  let dropped = false;
  return argv.filter((token) => { if (!dropped && token === first) { dropped = true; return false; } return true; });
}
interface UrdfJoint { name: string; type: string; lower: number | null; upper: number | null; effort: number | null; velocity: number | null }
interface UrdfModel { robotName: string; links: string[]; joints: UrdfJoint[] }
const ACTUATED = new Set(["revolute", "prismatic", "continuous"]);
function checkUrdf(text: string, file: string, findings: Finding[]): UrdfModel {
  const robotName = /<robot\b[^>]*\bname="([^"]+)"/.exec(text)?.[1] ?? "";
  if (robotName === "") addFinding(findings, "urdf.missing_robot", "URDF has no <robot name=...>.", file);
  const links = [...text.matchAll(/<link\b[^>]*\bname="([^"]+)"/g)].map((match) => match[1] ?? "").filter(Boolean);
  const linkSet = new Set(links);
  if (links.length === 0) addFinding(findings, "urdf.no_links", "URDF declares no <link> elements.", file);
  const joints: UrdfJoint[] = [];
  const names = new Set<string>();
  const mimics: Array<{ joint: string; target: string }> = [];
  for (const match of text.matchAll(/<joint\b([^>]*)>([\s\S]*?)<\/joint>/g)) {
    const head = match[1] ?? "";
    const body = match[2] ?? "";
    const name = attr(head, "name");
    const type = attr(head, "type") || "unknown";
    if (name === "") { addFinding(findings, "urdf.joint_name_missing", "A <joint> element has no name.", file); continue; }
    if (names.has(name)) addFinding(findings, "urdf.duplicate_joint", `Joint ${name} is declared more than once.`, file);
    names.add(name);
    for (const role of ["parent", "child"] as const) {
      const side = new RegExp(`<${role}\\b([^>]*)>`).exec(body);
      const link = side ? attr(side[1] ?? "", "link") : "";
      if (link === "") addFinding(findings, "urdf.unknown_link", `Joint ${name} has no ${role} link.`, file);
      else if (links.length > 0 && !linkSet.has(link)) addFinding(findings, "urdf.unknown_link", `Joint ${name} ${role} link ${link} is not a declared link.`, file);
    }
    const mimic = /<mimic\b([^>]*)\/?>/.exec(body);
    if (mimic) mimics.push({ joint: name, target: attr(mimic[1] ?? "", "joint") });
    let lower: number | null = null, upper: number | null = null, effort: number | null = null, velocity: number | null = null;
    if (ACTUATED.has(type)) {
      const limit = /<limit\b([^>]*)\/?>/.exec(body);
      if (!limit) addFinding(findings, "urdf.joint_limit_missing", `Joint ${name} (${type}) has no <limit>.`, file);
      else {
        const attrs = limit[1] ?? "";
        effort = finiteNumber(attr(attrs, "effort"));
        velocity = finiteNumber(attr(attrs, "velocity"));
        if (type !== "continuous") {
          lower = finiteNumber(attr(attrs, "lower"));
          upper = finiteNumber(attr(attrs, "upper"));
          if (lower === null || upper === null) addFinding(findings, "urdf.joint_limit_missing", `Joint ${name} (${type}) is missing lower/upper.`, file);
          else if (!(lower < upper)) addFinding(findings, "urdf.joint_limit_invalid", `Joint ${name} limit needs lower < upper.`, file);
        }
        if (effort === null || !(effort > 0)) addFinding(findings, "urdf.joint_limit_missing", `Joint ${name} (${type}) needs a positive effort limit.`, file);
        if (velocity === null || !(velocity > 0)) addFinding(findings, "urdf.joint_limit_missing", `Joint ${name} (${type}) needs a positive velocity limit.`, file);
      }
    }
    joints.push({ name, type, lower, upper, effort, velocity });
  }
  if (joints.length === 0) addFinding(findings, "urdf.no_joints", "URDF declares no <joint> elements.", file);
  for (const mimic of mimics) {
    if (mimic.target === "" || mimic.target === mimic.joint || !names.has(mimic.target)) {
      addFinding(findings, "urdf.mimic_unknown", `Joint ${mimic.joint} mimics ${mimic.target || "nothing"}, which is not another declared joint.`, file);
    }
  }
  return { robotName, links, joints };
}
function checkSrdf(text: string, file: string, urdf: UrdfModel | null, findings: Finding[]): void {
  const robotName = /<robot\b[^>]*\bname="([^"]+)"/.exec(text)?.[1] ?? "";
  if (!urdf) { addFinding(findings, "srdf.urdf_missing", "SRDF cannot be checked without a URDF in the package.", file); return; }
  if (robotName !== urdf.robotName) {
    addFinding(findings, "srdf.robot_name_mismatch", `SRDF names robot ${robotName || "(unnamed)"} but the URDF names ${urdf.robotName}.`, file);
  }
  const links = new Set(urdf.links);
  const joints = new Set(urdf.joints.map((joint) => joint.name));
  for (const match of text.matchAll(/<chain\b([^>]*)\/?>/g)) {
    for (const side of ["base_link", "tip_link"] as const) {
      const link = attr(match[1] ?? "", side);
      if (link && !links.has(link)) addFinding(findings, "srdf.unknown_reference", `SRDF chain ${side} ${link} is not a URDF link.`, file);
    }
  }
  for (const match of text.matchAll(/<(?:joint|link)\b([^>]*)\/?>/g)) {
    const name = attr(match[1] ?? "", "name");
    if (!name) continue;
    if (!joints.has(name) && !links.has(name)) addFinding(findings, "srdf.unknown_reference", `SRDF references ${name}, which the URDF does not declare.`, file);
    const value = attr(match[1] ?? "", "value");
    if (value !== "" && finiteNumber(value) === null) addFinding(findings, "srdf.invalid_state_value", `SRDF gives joint ${name} a non-finite value.`, file);
  }
}
interface ControllerSummary { name: string; joints: string[] }
function checkControllersYaml(text: string, file: string, urdf: UrdfModel | null, findings: Finding[], state: { limits: number }): ControllerSummary[] {
  const known = new Set(urdf?.joints.map((joint) => joint.name) ?? []);
  const lines = text.split(/\r?\n/);
  const controllers: ControllerSummary[] = [];
  const unknownJoint = (context: string, joint: string): void => {
    if (urdf && !known.has(joint)) addFinding(findings, "controllers.unknown_joint", `${context} names joint ${joint}, which the URDF does not declare.`, file);
  };
  let section = "";
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const top = /^([A-Za-z_][A-Za-z0-9_]*):\s*$/.exec(line);
    if (top) section = top[1] ?? "";
    if (section === "" || !/^\s+joints:/.test(line)) continue;
    let joints: string[] = [];
    if (/^\s+joints:\s*\[/.test(line)) joints = line.slice(line.indexOf("[") + 1, line.lastIndexOf("]")).split(",").map((item) => item.trim()).filter(Boolean);
    else if (/^\s+joints:\s*$/.test(line)) {
      for (let j = i + 1; j < lines.length; j += 1) {
        const item = /^\s+-\s*([A-Za-z0-9_]+)\s*$/.exec(lines[j] ?? "");
        if (!item) break;
        joints.push(item[1] ?? "");
      }
    }
    if (joints.length === 0) continue;
    controllers.push({ name: section, joints });
    for (const joint of joints) unknownJoint(`Controller ${section}`, joint);
  }
  if (/^joint_limits:\s*$/m.test(text)) {
    let joint = "";
    let flags: Record<string, string> = {};
    const flush = (): void => {
      if (joint === "") return;
      state.limits += 1;
      unknownJoint("joint_limits", joint);
      const unbounded = (why: string): void => addFinding(findings, "controllers.unbounded_joint_limit", `joint_limits for ${joint} ${why}.`, file);
      if (!Object.keys(flags).some((key) => key.startsWith("has_"))) unbounded("declares no limit flags");
      for (const kind of ["velocity", "effort"] as const) {
        const flag = flags[`has_${kind}_limits`];
        const bound = finiteNumber(flags[`max_${kind}`] ?? "");
        if (flag === "false") unbounded(`disables the ${kind} limit`);
        else if (flag === "true" && (bound === null || !(bound > 0))) unbounded(`sets has_${kind}_limits without a positive max_${kind}`);
      }
      if (flags.has_position_limits === "true") {
        const [lower, upper] = [finiteNumber(flags.min_position ?? ""), finiteNumber(flags.max_position ?? "")];
        if (lower === null || upper === null || !(lower < upper)) unbounded("sets has_position_limits without min_position < max_position");
      }
      if (flags.has_acceleration_limits === "true") {
        const bound = finiteNumber(flags.max_acceleration ?? "");
        if (bound === null || !(bound > 0)) unbounded("sets has_acceleration_limits without a positive max_acceleration");
      }
    };
    let inLimits = false;
    for (const line of lines) {
      if (/^joint_limits:\s*$/.test(line)) { inLimits = true; continue; }
      if (!inLimits) continue;
      if (/^\S/.test(line)) { flush(); break; }
      const inline = /^ {2}([A-Za-z0-9_]+):\s*\{(.*)\}\s*$/.exec(line);
      if (inline) {
        flush(); joint = inline[1] ?? ""; flags = {};
        for (const entry of (inline[2] ?? "").split(",")) {
          const [key, ...rest] = entry.split(":");
          if (key && rest.length > 0) flags[key.trim()] = rest.join(":").trim();
        }
        continue;
      }
      const head = /^ {2}([A-Za-z0-9_]+):\s*$/.exec(line);
      if (head) { flush(); joint = head[1] ?? ""; flags = {}; continue; }
      const pair = /^\s+([A-Za-z_]+):\s*([^#\s][^#]*?)\s*(?:#.*)?$/.exec(line);
      if (pair && joint !== "") flags[pair[1] ?? ""] = (pair[2] ?? "").trim();
    }
    flush();
  }
  return controllers;
}
function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) { if (entry.name !== "node_modules" && entry.name !== ".git") files.push(...walk(full)); }
    else if (entry.isFile()) files.push(full);
  }
  return files;
}
function runRos2Check(argv: string[], ctx: SubcommandCtx): number {
  const parsed = parseArgs(argv, new Set(["package", "expect-dof", "json", "help", "h"]), "ros2-check");
  if (typeof parsed === "number") return parsed;
  const { flags } = parsed;
  const pkgFlag = flags.package;
  if (typeof pkgFlag !== "string" || pkgFlag.trim() === "") { stderr.write(`dirgha robotics ros2-check: --package <dir> is required\n\n${HELP}\n`); return 2; }
  const root = resolve(ctx.cwd, pkgFlag);
  if (!existsSync(root) || !statSync(root).isDirectory()) { stderr.write(`dirgha robotics ros2-check: package directory not found: ${pkgFlag}\n`); return 2; }
  const expectDof = positiveInt(flags["expect-dof"], "expect-dof");
  if (expectDof === "error") return 2;
  const findings: Finding[] = [];
  const files = walk(root);
  const rel = (file: string): string => relative(root, file).split(sep).join("/");
  const packageXmlFile = files.find((file) => basename(file) === "package.xml");
  const cmakeFile = files.find((file) => basename(file) === "CMakeLists.txt");
  const urdfFiles = files.filter((file) => file.toLowerCase().endsWith(".urdf"));
  const srdfFiles = files.filter((file) => file.toLowerCase().endsWith(".srdf"));
  const yamlFiles = files.filter((file) => /\.ya?ml$/i.test(file));
  let packageName = "", version = "";
  if (!packageXmlFile) addFinding(findings, "ros2.package_xml_missing", "No package.xml in the package directory.");
  else {
    const xml = readFileSync(packageXmlFile, "utf8");
    const file = rel(packageXmlFile);
    packageName = /<name>([^<]+)<\/name>/.exec(xml)?.[1]?.trim() ?? "";
    version = /<version>([^<]+)<\/version>/.exec(xml)?.[1]?.trim() ?? "";
    const license = /<license>([^<]+)<\/license>/.exec(xml)?.[1]?.trim() ?? "";
    const maintainer = /<maintainer\b[^>]*>([^<]*)<\/maintainer>/.exec(xml)?.[1]?.trim() ?? "";
    const missing = [!packageName && "name", !version && "version", !license && "license", !maintainer && "maintainer"].filter(Boolean);
    if (missing.length > 0) addFinding(findings, "ros2.package_metadata_missing", `package.xml is missing ${missing.join(", ")}.`, file);
    if (version && !/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)) addFinding(findings, "ros2.invalid_version", `package.xml version ${version} is not semver.`, file);
    if (!/<buildtool_depend>\s*ament_/.test(xml)) addFinding(findings, "ros2.buildtool_depend_missing", "package.xml declares no ament_ build tool dependency.", file);
  }
  if (!cmakeFile) addFinding(findings, "ros2.cmake_missing", "No CMakeLists.txt in the package directory.");
  else {
    const cmake = readFileSync(cmakeFile, "utf8");
    if (!/\bproject\s*\(/.test(cmake) || !/\bament_package\s*\(/.test(cmake)) addFinding(findings, "ros2.cmake_incomplete", "CMakeLists.txt must call project() and ament_package().", rel(cmakeFile));
  }
  let urdf: UrdfModel | null = null;
  if (urdfFiles.length === 0) addFinding(findings, "urdf.missing", "No .urdf file in the package directory.");
  for (const file of urdfFiles) {
    const model = checkUrdf(readFileSync(file, "utf8"), rel(file), findings);
    urdf = urdf ?? model;
  }
  const dof = urdf ? urdf.joints.filter((joint) => ACTUATED.has(joint.type)).length : 0;
  if (expectDof !== null && urdf && dof !== expectDof) addFinding(findings, "urdf.dof_mismatch", `URDF has ${dof} actuated joints; expected ${expectDof}.`, rel(urdfFiles[0] ?? ""));
  if (srdfFiles.length === 0) addFinding(findings, "srdf.missing", "No .srdf file in the package directory.");
  for (const file of srdfFiles) checkSrdf(readFileSync(file, "utf8"), rel(file), urdf, findings);
  const controllerState = { limits: 0 };
  const controllers: ControllerSummary[] = [];
  for (const file of yamlFiles) {
    const text = readFileSync(file, "utf8");
    if (!/ros__parameters|^joint_limits:\s*$/m.test(text)) continue;
    controllers.push(...checkControllersYaml(text, rel(file), urdf, findings, controllerState));
  }
  if (controllers.length === 0) addFinding(findings, "controllers.missing", "No controller joints found in the package YAML.");
  if (controllerState.limits === 0) addFinding(findings, "controllers.joint_limits_missing", "No joint_limits block found in the package YAML.");
  const report = {
    ok: findings.length === 0, verb: "robotics ros2-check", package: root,
    package_name: packageName || null, version: version || null, robot_name: urdf?.robotName ?? null,
    dof, links: urdf?.links.length ?? 0, controllers, joint_limits: controllerState.limits, findings,
  };
  if (flags.json === true) stdout.write(JSON.stringify(report, null, 2) + "\n");
  else if (report.ok) stdout.write(`ros2-check: OK · ${packageName} ${version} · ${dof} joints · ${controllers.length} controller(s) · ${controllerState.limits} joint_limits\n`);
  else stdout.write(`ros2-check: FAIL · ${findings.length} finding(s)\n` + findings.map((item) => `  ${item.code}: ${item.message}${item.file ? ` (${item.file})` : ""}`).join("\n") + "\n");
  return report.ok ? 0 : 1;
}
interface PolicyContract {
  schema: string; id: string; description: string; backend: string;
  observation: { keys: string[]; shapes: Record<string, number[]> };
  action: { kind: string; shape: number[]; min: number; max: number };
  chunk_horizon: number; control_hz: number; normalisation: string | Record<string, unknown>; dof: number; checkpoint?: string;
}
const POLICY_FIELDS = new Set(["schema", "id", "description", "backend", "observation", "action", "chunk_horizon", "control_hz", "normalisation", "dof", "checkpoint"]);
const POLICY_REQUIRED = [...POLICY_FIELDS].filter((field) => field !== "checkpoint");
function isPositiveShape(value: unknown): value is number[] {
  return Array.isArray(value) && value.length > 0 && value.every((item) => Number.isInteger(item) && (item as number) > 0 && (item as number) <= 4096);
}
function validatePolicyContract(raw: unknown, findings: Finding[], file: string): PolicyContract | null {
  const invalid = (message: string): void => addFinding(findings, "policy_contract_invalid", message, file);
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) { invalid("policy.json must be a JSON object."); return null; }
  const record = raw as Record<string, unknown>;
  const unknown = Object.keys(record).filter((key) => !POLICY_FIELDS.has(key)).sort();
  if (unknown.length > 0) invalid(`unknown field(s): ${unknown.join(", ")}.`);
  const missing = POLICY_REQUIRED.filter((field) => !(field in record));
  if (missing.length > 0) invalid(`missing field(s): ${missing.join(", ")}.`);
  if (record.schema !== "dirgha.robot_policy/v1") invalid("schema must be 'dirgha.robot_policy/v1'.");
  if (typeof record.id !== "string" || !/^[a-z][a-z0-9_]{0,63}$/.test(record.id)) invalid("id must match ^[a-z][a-z0-9_]{0,63}$.");
  if (typeof record.description !== "string" || record.description.trim() === "") invalid("description must be a non-empty string.");
  if (record.backend !== "python" && record.backend !== "lerobot") invalid("backend must be python or lerobot.");
  const dof = record.dof;
  if (typeof dof !== "number" || !Number.isInteger(dof) || dof < 1 || dof > 32) invalid("dof must be an integer between 1 and 32.");
  const observation = record.observation as Record<string, unknown> | undefined;
  if (typeof observation !== "object" || observation === null || Object.keys(observation).sort().join(",") !== "keys,shapes") {
    invalid("observation must have exactly keys and shapes.");
  } else {
    const keys = observation.keys;
    const shapes = observation.shapes as Record<string, unknown> | undefined;
    if (!Array.isArray(keys) || keys.length === 0 || !keys.every((key) => typeof key === "string" && key !== "") || new Set(keys).size !== keys.length) {
      invalid("observation.keys must be unique non-empty strings.");
    } else if (typeof shapes !== "object" || shapes === null || Object.keys(shapes).sort().join(",") !== [...keys].sort().join(",")) {
      invalid("observation.shapes must describe every observation key.");
    } else {
      for (const key of keys as string[]) if (!isPositiveShape(shapes[key])) invalid(`observation.shapes.${key} must be a non-empty list of positive integers.`);
    }
  }
  const action = record.action as Record<string, unknown> | undefined;
  if (typeof action !== "object" || action === null || Object.keys(action).sort().join(",") !== "kind,max,min,shape") {
    invalid("action must have exactly kind, shape, min and max.");
  } else {
    if (action.kind !== "joint_position") invalid("action.kind must be joint_position.");
    if (typeof dof === "number" && (!isPositiveShape(action.shape) || action.shape.length !== 1 || action.shape[0] !== dof)) invalid(`action.shape must be [${String(dof)}].`);
    const { min, max } = action;
    if (typeof min !== "number" || typeof max !== "number" || !Number.isFinite(min) || !Number.isFinite(max) || min > max) invalid("action min/max must be finite numbers with min <= max.");
  }
  const horizon = record.chunk_horizon;
  if (typeof horizon !== "number" || !Number.isInteger(horizon) || horizon < 1 || horizon > 128) invalid("chunk_horizon must be an integer between 1 and 128.");
  const hz = record.control_hz;
  if (typeof hz !== "number" || !Number.isFinite(hz) || hz <= 0 || hz > 1000) invalid("control_hz must be a positive number at most 1000.");
  const normalisation = record.normalisation;
  if (!((typeof normalisation === "string" && normalisation.trim() !== "") || (typeof normalisation === "object" && normalisation !== null && !Array.isArray(normalisation)))) {
    invalid("normalisation must be a non-empty string or an object.");
  }
  if ("checkpoint" in record && (typeof record.checkpoint !== "string" || record.checkpoint.trim() === "")) invalid("checkpoint must be a non-empty string.");
  return findings.length > 0 ? null : (record as unknown as PolicyContract);
}
function runPolicyCheck(argv: string[], ctx: SubcommandCtx): number {
  const parsed = parseArgs(argv, new Set(["policy", "expect-dof", "expect-horizon", "json", "help", "h"]), "policy-check");
  if (typeof parsed === "number") return parsed;
  const { flags } = parsed;
  const policyFlag = flags.policy;
  if (typeof policyFlag !== "string" || policyFlag.trim() === "") { stderr.write(`dirgha robotics policy-check: --policy <id-or-path> is required\n\n${HELP}\n`); return 2; }
  const expectDof = positiveInt(flags["expect-dof"], "expect-dof");
  if (expectDof === "error") return 2;
  const expectHorizon = positiveInt(flags["expect-horizon"], "expect-horizon");
  if (expectHorizon === "error") return 2;
  const cwd = resolve(ctx.cwd);
  const ref = policyFlag.trim();
  const moduleCandidate = ref.endsWith(".py") || ref.includes("/") || ref.includes("\\")
    ? resolve(cwd, ref)
    : resolve(cwd, "data", "robots", "policies", ref, "policy.py");
  const findings: Finding[] = [];
  let contract: PolicyContract | null = null;
  let contractSha = "", policySha = "";
  let checkpoint: string | null = null;
  let checkpointPresent = false;
  if (!moduleCandidate.startsWith(cwd + sep) && moduleCandidate !== cwd) {
    addFinding(findings, "policy_module_outside_workspace", `${ref} resolves outside the workspace.`);
  } else if (!existsSync(moduleCandidate) || !statSync(moduleCandidate).isFile()) {
    addFinding(findings, "policy_module_missing", `no policy module at ${moduleCandidate}`);
  } else {
    const size = statSync(moduleCandidate).size;
    if (size === 0 || size > 2 * 1024 * 1024) addFinding(findings, "policy_module_invalid", "policy module must be between 1 byte and 2 MiB.");
    else {
      policySha = sha256Hex(readFileSync(moduleCandidate));
      const contractFile = join(moduleCandidate, "..", "policy.json");
      if (!existsSync(contractFile)) addFinding(findings, "policy_contract_missing", `no policy.json next to ${moduleCandidate}`);
      else {
        const raw = readFileSync(contractFile);
        contractSha = sha256Hex(raw);
        try {
          contract = validatePolicyContract(JSON.parse(raw.toString("utf8")), findings, "policy.json");
        } catch (error) {
          addFinding(findings, "policy_contract_invalid", `policy.json is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (contract?.checkpoint) {
          checkpoint = contract.checkpoint;
          const policyDir = resolve(contractFile, "..");
          const checkpointPath = resolve(policyDir, contract.checkpoint);
          if (!checkpointPath.startsWith(policyDir + sep)) {
            addFinding(findings, "policy_contract_invalid", "checkpoint must stay inside the policy directory.", "policy.json");
            contract = null;
          } else checkpointPresent = existsSync(checkpointPath);
        }
      }
    }
  }
  if (contract && expectDof !== null && contract.dof !== expectDof) addFinding(findings, "policy.dof_mismatch", `policy dof is ${contract.dof}; expected ${expectDof}.`, "policy.json");
  if (contract && expectHorizon !== null && contract.chunk_horizon !== expectHorizon) addFinding(findings, "policy.horizon_mismatch", `chunk_horizon is ${contract.chunk_horizon}; expected ${expectHorizon}.`, "policy.json");
  const report = {
    ok: findings.length === 0, verb: "robotics policy-check", policy_id: contract?.id ?? null,
    dof: contract?.dof ?? null, chunk_horizon: contract?.chunk_horizon ?? null, max_chunk_horizon: 128,
    control_hz: contract?.control_hz ?? null, backend: contract?.backend ?? null,
    observation_keys: contract?.observation.keys ?? [], observation_shapes: contract?.observation.shapes ?? {},
    action: contract?.action ?? null, normalisation: contract?.normalisation ?? null,
    checkpoint, checkpoint_present: checkpointPresent,
    contract_sha256: contractSha || null, policy_sha256: policySha || null, findings,
  };
  if (flags.json === true) stdout.write(JSON.stringify(report, null, 2) + "\n");
  else if (report.ok) stdout.write(`policy-check: OK · ${contract?.id} · dof ${contract?.dof} · chunk ${contract?.chunk_horizon} · ${contract?.control_hz} Hz · ${contract?.backend}\n`);
  else stdout.write(`policy-check: FAIL · ${findings.length} finding(s)\n` + findings.map((item) => `  ${item.code}: ${item.message}${item.file ? ` (${item.file})` : ""}`).join("\n") + "\n");
  return report.ok ? 0 : 1;
}
export function runRobotics(argv: string[], ctx: SubcommandCtx): number {
  const { flags, positionals } = parseFlags(argv);
  if (flags.help === true || flags.h === true) { stdout.write(HELP + "\n"); return 0; }
  const sub = positionals[0];
  if (sub === "ros2-check") return runRos2Check(withoutFirstPositional(argv), ctx);
  if (sub === "policy-check") return runPolicyCheck(withoutFirstPositional(argv), ctx);
  if (sub === undefined) { stderr.write(`dirgha robotics: missing command\n\n${HELP}\n`); return 2; }
  stderr.write(`dirgha robotics: unknown command "${sub}" (ros2-check, policy-check)\n\n${HELP}\n`);
  return 2;
}
export const roboticsSubcommand: Subcommand = {
  name: "robotics",
  description: "Check an exported ROS 2 / MoveIt 2 package and a robot policy contract",
  async run(argv: string[], ctx: SubcommandCtx): Promise<number> { return runRobotics(argv, ctx); },
};