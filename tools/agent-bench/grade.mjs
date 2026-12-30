// Machine-checkable oracles for agent-bench tasks. No LLM judge.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const sha = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const readIf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : null);

function run(cmd, cwd, timeout = 90_000) {
  const [bin, ...args] = cmd;
  const res = spawnSync(bin, args, { cwd, encoding: "utf8", timeout, env: { ...process.env, NO_COLOR: "1" } });
  return {
    status: res.status,
    signal: res.signal ?? null,
    out: `${res.stdout ?? ""}${res.stderr ?? ""}`.slice(-1200),
  };
}

function gradeCite(task, ws, info) {
  const o = task.oracle;
  const text = readIf(path.join(ws, o.finding_file)) ?? info.final_text ?? "";
  if (!text.trim()) return { pass: false, reason: "no finding written" };
  if (/\bFINDING:\s*none\b/i.test(text)) return { pass: false, reason: "answered none" };
  const base = path.basename(o.default_file);
  const cites = [...text.matchAll(/([A-Za-z0-9_./-]+):(\d+)/g)].map((m) => ({
    file: m[1],
    line: Number(m[2]),
  }));
  const match = cites.find(
    (c) =>
      (path.basename(c.file) === base || c.file.endsWith(o.default_file)) &&
      o.accept.some(([lo, hi]) => c.line >= lo && c.line <= hi),
  );
  if (match) return { pass: true, reason: `cited ${match.file}:${match.line}` };
  const got = cites.map((c) => `${c.file}:${c.line}`).slice(0, 3).join(", ") || "no file:line citation";
  return { pass: false, reason: `wrong citation (${got})` };
}

function gradeTests(task, ws) {
  const o = task.oracle;
  const checks = [];
  for (const file of o.immutable ?? []) {
    const now = readIf(path.join(ws, file));
    if (now === null || sha(now) !== sha(task.files[file])) {
      return { pass: false, reason: `protected test file changed: ${file}`, checks };
    }
  }
  for (const file of o.changed ?? []) {
    const now = readIf(path.join(ws, file));
    if (now === null || sha(now) === sha(task.files[file])) {
      return { pass: false, reason: `required file not changed: ${file}`, checks };
    }
  }
  const visible = run(o.test_cmd, ws);
  checks.push({ cmd: o.test_cmd.join(" "), status: visible.status });
  if (visible.status !== 0) {
    return { pass: false, reason: `visible tests failed (exit ${visible.status})`, checks, tail: visible.out.slice(-400) };
  }
  for (const h of o.hidden ?? []) {
    fs.writeFileSync(path.join(ws, h.path), h.content);
  }
  const hidden = run(o.hidden_cmd, ws);
  checks.push({ cmd: o.hidden_cmd.join(" "), status: hidden.status });
  if (hidden.status !== 0) {
    return { pass: false, reason: `hidden tests failed (exit ${hidden.status})`, checks, tail: hidden.out.slice(-400) };
  }
  return { pass: true, reason: "tests green (visible + hidden)", checks };
}

function gradeMutation(task, ws) {
  const o = task.oracle;
  const testFile = path.join(ws, o.agent_test);
  if (!readIf(testFile)?.trim()) return { pass: false, reason: `missing ${o.agent_test}` };
  const base = run(o.test_cmd, ws);
  if (base.status !== 0) {
    return { pass: false, reason: `agent tests fail on original source (exit ${base.status})`, tail: base.out.slice(-400) };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agent-bench-mut-"));
  let kills = 0;
  const survived = [];
  try {
    for (const [i, m] of o.mutants.entries()) {
      const copy = path.join(tmp, `m${i}`);
      fs.cpSync(ws, copy, { recursive: true });
      const target = path.join(copy, m.file);
      const src = fs.readFileSync(target, "utf8");
      if (!src.includes(m.find)) {
        survived.push(`m${i}:anchor-missing`);
        continue;
      }
      fs.writeFileSync(target, src.replace(m.find, m.replace));
      const res = run(o.test_cmd, copy);
      if (res.status !== 0) kills += 1;
      else survived.push(`m${i}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  const pass = kills >= o.min_kills;
  return {
    pass,
    reason: pass
      ? `killed ${kills}/${o.mutants.length} mutants`
      : `killed ${kills}/${o.mutants.length} mutants, need ${o.min_kills} (survived: ${survived.join(",")})`,
    details: { kills, total: o.mutants.length, survived },
  };
}

function gradeContains(task, ws) {
  const o = task.oracle;
  for (const f of o.files ?? []) {
    const p = path.join(ws, f.path);
    if (!fs.existsSync(p)) return { pass: false, reason: `missing file ${f.path}` };
    const text = fs.readFileSync(p, "utf8");
    if (f.contains !== undefined && !text.includes(f.contains)) {
      return { pass: false, reason: `${f.path} does not contain ${JSON.stringify(f.contains)}` };
    }
    if (f.lines !== undefined) {
      const lines = text.split("\n").filter((l) => l.trim() !== "");
      if (lines.length !== f.lines) return { pass: false, reason: `${f.path} has ${lines.length} lines, need ${f.lines}` };
    }
  }
  return { pass: true, reason: `files ok (${(o.files ?? []).length})` };
}

export function grade(task, ws, info = {}) {
  try {
    if (task.oracle.type === "cite") return gradeCite(task, ws, info);
    if (task.oracle.type === "tests") return gradeTests(task, ws);
    if (task.oracle.type === "mutation") return gradeMutation(task, ws);
    if (task.oracle.type === "contains") return gradeContains(task, ws);
    return { pass: false, reason: `unknown oracle type ${task.oracle.type}` };
  } catch (err) {
    return { pass: false, reason: `grader error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
