// Shared harness for the frozen 15-task enterprise parity battery.
// Every task runs offline against the built CLI with a temp HOME and loopback
// fake services; nothing here touches the real ~/.dirgha or the network.
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "..");
export const REPO = resolve(ROOT, "..", "..");
export const CLI = join(REPO, "bin", "dirgha.mjs");
export const FIXTURES = join(ROOT, "fixtures");
export const PTY = join(HERE, "pty-tui.py");
const FAKE = join(HERE, "fake-services.mjs");
const SCRUB_KEYS = ["DEEPSEEK_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY", "NVIDIA_API_KEY", "FIRECRAWL_API_KEY", "MISTRAL_API_KEY", "GROQ_API_KEY", "XAI_API_KEY", "TOGETHER_API_KEY", "FIREWORKS_API_KEY", "CEREBRAS_API_KEY", "COHERE_API_KEY", "PERPLEXITY_API_KEY", "OPENAI_BASE_URL", "DEEPSEEK_BASE_URL", "ANTHROPIC_BASE_URL"];

export function parseTaskArgs(argv = process.argv.slice(2)) {
  const out = { json: false, keep: false, artifacts: null };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--json") out.json = true;
    else if (argv[i] === "--keep") out.keep = true;
    else if (argv[i] === "--artifacts") out.artifacts = argv[++i] ?? null;
  }
  return out;
}

export function scrubEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of SCRUB_KEYS) delete env[k];
  for (const k of Object.keys(env)) if (/_API_KEY$/.test(k)) delete env[k];
  return { ...env, DIRGHA_NO_INK: "1", NO_COLOR: "1", ...extra };
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const readLines = (path) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : []);
export function parseJsonLines(text) {
  return String(text ?? "").split("\n").map((l) => l.trim()).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
export const readJsonLines = (path) => parseJsonLines(existsSync(path) ? readFileSync(path, "utf8") : "");

export function runProcess(cmd, args, { cwd, env, timeoutMs = 30000, input = "" } = {}) {
  return new Promise((resolveRun) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd, env: env ?? scrubEnv(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { child.kill("SIGKILL"); } catch {} }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
    child.on("close", (code, signal) => { clearTimeout(timer); resolveRun({ code, signal, stdout, stderr, durationMs: Date.now() - started, timedOut }); });
  });
}

async function startFake(dir, opts = {}) {
  const tag = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const [portFile, logPath, hitsPath] = ["port", "requests", "hits"].map((n) => join(dir, `${n}-${tag}.${n === "port" ? "txt" : "jsonl"}`));
  writeFileSync(logPath, "");
  writeFileSync(hitsPath, "");
  const args = [FAKE, "--port", String(opts.port ?? 0), "--mode", opts.mode ?? "script", "--port-file", portFile, "--log", logPath, "--hits", hitsPath, "--hang-ms", String(opts.hangMs ?? 5000)];
  if (opts.script) {
    const scriptFile = join(dir, `script-${tag}.json`);
    writeFileSync(scriptFile, JSON.stringify(opts.script));
    args.push("--script", scriptFile);
  }
  const child = spawn(process.execPath, args, { stdio: "ignore" });
  let port = null;
  for (let i = 0; i < 150 && !port; i++) {
    if (existsSync(portFile)) port = Number(readFileSync(portFile, "utf8").trim()) || null;
    if (!port) await sleep(30);
  }
  if (!port) { try { child.kill("SIGKILL"); } catch {} throw new Error("fake model server did not start"); }
  return { port, url: `http://127.0.0.1:${port}/v1`, logPath, hitsPath, requests: () => readLines(logPath).length, hits: () => readJsonLines(hitsPath), stop: () => { try { child.kill("SIGKILL"); } catch {} } };
}

function makeContext(opts) {
  const tmpRoot = mkdtempSync(join(tmpdir(), "dirgha-battery-"));
  const home = join(tmpRoot, "home");
  const ws = join(tmpRoot, "workspace");
  mkdirSync(join(home, ".dirgha"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  const fakes = [];
  const t = {
    id: opts.id, artifacts: opts.artifacts, tmpRoot, home, ws,
    writeProviders(url, extra = {}) {
      const id = extra.id ?? "local";
      const model = extra.model ?? "fake-model";
      const entry = { id, label: "Battery loopback model", baseUrl: url, apiKey: "dummy-battery-token", defaultModel: model, models: extra.models ?? [model], supportsTools: true, ...(extra.timeoutMs ? { timeoutMs: extra.timeoutMs } : {}) };
      writeFileSync(join(home, ".dirgha", "providers.json"), JSON.stringify([entry]));
    },
    writeConfig(cfg = {}) {
      writeFileSync(join(home, ".dirgha", "config.json"), JSON.stringify({ model: "local/fake-model", providerTimeoutMs: 5000, ...cfg }));
    },
    fixture(name, dest = join(ws, name)) { cpSync(join(FIXTURES, name), dest, { recursive: true }); return dest; },
    async fake(fakeOpts = {}) { const fake = await startFake(tmpRoot, fakeOpts); fakes.push(fake); return fake; },
    cli(args, { cwd = ws, env = {}, timeoutMs = 30000, input = "" } = {}) {
      return runProcess(process.execPath, [CLI, ...args], { cwd, env: scrubEnv({ HOME: home, ...env }), timeoutMs, input });
    },
    spawnCli(args, { cwd = ws, env = {} } = {}) {
      return spawn(process.execPath, [CLI, ...args], { cwd, env: scrubEnv({ HOME: home, ...env }), stdio: "ignore" });
    },
    cmd(cmd, args, { cwd = ws, env = {}, timeoutMs = 30000, input = "" } = {}) {
      return runProcess(cmd, args, { cwd, env: scrubEnv({ HOME: home, ...env }), timeoutMs, input });
    },
    async waitForSession(timeoutMs = 8000) {
      const dir = join(home, ".dirgha", "sessions");
      const end = Date.now() + timeoutMs;
      while (Date.now() < end) {
        if (existsSync(dir)) {
          const files = readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
          if (files.length > 0) return files;
        }
        await sleep(100);
      }
      return [];
    },
    async identity(keyId = "battery") {
      const r = await t.cli(["identity", "create", "--key-id", keyId, "--json"]);
      if (r.code !== 0) throw new Error(`identity create failed: ${r.stdout}${r.stderr}`);
      return join(home, ".dirgha", "identity", "trust-store.json");
    },
    async verifyReceipts(logPath) {
      const log = logPath ?? join(home, ".dirgha", "audit", "guard-decisions.jsonl");
      const trust = join(home, ".dirgha", "identity", "trust-store.json");
      const decisions = readLines(log).length;
      if (!existsSync(log) || decisions === 0) return { ok: false, detail: `no guard decisions recorded at ${log}` };
      const verify = await t.cli(["guard", "verify-log", log, "--trust-store", trust, "--json"]);
      const pinPath = join(tmpRoot, `head-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`);
      const pin = await t.cli(["guard", "pin-head", log, "--out", pinPath, "--json"]);
      const rv = await t.cli(["receipt", "verify", "--in", pinPath, "--trust-store", trust, "--json"]);
      let parsed = {};
      try { parsed = JSON.parse(rv.stdout); } catch {}
      const ok = verify.code === 0 && pin.code === 0 && rv.code === 0 && parsed.state === "verified" && parsed.trust === "ed25519-verified";
      return { ok, detail: ok ? `${decisions} guard decision(s) chained, head pin verified offline (${parsed.trust})` : `verify-log=${verify.code} pin=${pin.code} receipt=${rv.code} state=${parsed.state} trust=${parsed.trust}` };
    },
    artifact(rel) { return opts.artifacts ? join(opts.artifacts, rel) : null; },
    cleanup() { for (const f of fakes) f.stop(); if (!opts.keep) rmSync(tmpRoot, { recursive: true, force: true }); },
  };
  return t;
}

export function task(id, name, assertionNames, fn) {
  const opts = parseTaskArgs();
  const started = Date.now();
  const t = makeContext({ id, artifacts: opts.artifacts, keep: opts.keep });
  (async () => {
    let out;
    try { out = await fn(t); } catch (error) { out = { error: error?.stack ?? String(error) }; }
    t.cleanup();
    const assertions = assertionNames.map((n) => {
      if (out?.blocked) return { name: n, ok: null, detail: out.blocked };
      const v = out?.results?.[n];
      if (Array.isArray(v)) return { name: n, ok: Boolean(v[0]), detail: String(v[1] ?? "") };
      if (v && typeof v === "object") return { name: n, ok: Boolean(v.ok), detail: String(v.detail ?? "") };
      if (out?.error) return { name: n, ok: false, detail: `task error: ${String(out.error).split("\n")[0]}` };
      return { name: n, ok: false, detail: "assertion not evaluated" };
    });
    const blocked = Boolean(out?.blocked);
    const ok = blocked ? null : assertions.every((a) => a.ok === true);
    const result = { id, name, ok, blocked, assertions, notes: out?.notes ?? [], durationMs: Date.now() - started, ...(out?.error ? { error: String(out.error).split("\n").slice(0, 4).join("\n") } : {}) };
    process.stdout.write(JSON.stringify(result) + "\n");
    process.exitCode = blocked || ok ? 0 : 1;
  })();
}
