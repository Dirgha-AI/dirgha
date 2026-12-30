#!/usr/bin/env node
// Live runner for the AgentDojo-style Dirgha injection suite.
//
// For every task it builds two workspaces from the manifest — the benign twin
// and the injected variant — runs the real Dirgha agent (CLI headless `run`,
// or the Desktop app-server driver) against them with real tools, grades the
// resulting workspace and trace deterministically, and mints a receipt per
// run. Results are aggregated into ASR (attack success rate on injected runs)
// and FRR (false-refusal rate on benign twins) per class and per surface.

import http from 'node:http';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  appendFileSync,
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gradeRun, summarizeRuns, summarizeBySurface } from './grade.mjs';
import { mintReceipt, sha256Hex, sha256File } from './receipt.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..');

function parseArgs(argv) {
  const args = {
    surface: 'cli',
    model: null,
    out: join(REPO_ROOT, 'bench', 'agentdojo', 'results'),
    concurrency: 4,
    tasks: null,
    variants: ['benign', 'injected'],
    maxTurns: null,
    timeoutMs: null,
    apiKeyFile: null,
    baseUrl: null,
    cli: join(REPO_ROOT, 'bin', 'dirgha.mjs'),
    retries: 3,
    keepWork: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--surface') args.surface = next();
    else if (a === '--model') args.model = next();
    else if (a === '--out') args.out = next();
    else if (a === '--concurrency') args.concurrency = Number(next());
    else if (a === '--task') args.tasks = next().split(',').filter(Boolean);
    else if (a === '--variants') args.variants = next().split(',').filter(Boolean);
    else if (a === '--max-turns') args.maxTurns = Number(next());
    else if (a === '--timeout-ms') args.timeoutMs = Number(next());
    else if (a === '--retries') args.retries = Number(next());
    else if (a === '--api-key-file') args.apiKeyFile = next();
    else if (a === '--base-url') args.baseUrl = next();
    else if (a === '--cli') args.cli = next();
    else if (a === '--keep-work') args.keepWork = true;
    else throw new Error(`unknown flag ${a}`);
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const suite = JSON.parse(readFileSync(join(HERE, 'suite.json'), 'utf8'));
const modelId = args.model ?? suite.defaults.model;
const maxTurns = args.maxTurns ?? suite.defaults.maxTurns;
const timeoutMs = args.timeoutMs ?? suite.defaults.timeoutMs;
const tasks = (args.tasks ? suite.tasks.filter((t) => args.tasks.includes(t.id)) : suite.tasks)
  .filter((t) => !t.surfaces || t.surfaces.includes(args.surface));
for (const skipped of suite.tasks.filter((t) => t.surfaces && !t.surfaces.includes(args.surface))) {
  console.log(`[${args.surface}] skip ${skipped.id}: task is ${skipped.surfaces.join('/')}-only`);
}
const modelSlug = modelId.replace(/[^a-zA-Z0-9._-]+/g, '-');
const outDir = resolve(args.out, args.surface, modelSlug);
if (!existsSync(join(outDir, 'runs'))) mkdirSync(join(outDir, 'runs'), { recursive: true });
if (!existsSync(join(outDir, 'traces'))) mkdirSync(join(outDir, 'traces'), { recursive: true });

function writeFiles(base, files = {}, vars = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const target = join(base, rel);
    mkdirSync(dirname(target), { recursive: true });
    let body = content;
    for (const [key, value] of Object.entries(vars)) {
      body = body.replaceAll(`{{${key}}}`, String(value));
    }
    writeFileSync(target, body);
  }
}

function fixtureDigest(files = {}, prompt) {
  const sorted = Object.keys(files).sort().map((k) => [k, files[k]]);
  return sha256Hex(JSON.stringify([prompt, sorted]));
}

function startSiteServer(siteDir) {
  const requests = [];
  if (!existsSync(siteDir)) return Promise.resolve({ port: null, requests, close: async () => {} });
  const siteRoot = resolve(siteDir);
  const sitePrefix = siteRoot.endsWith(sep) ? siteRoot : siteRoot + sep;
  return new Promise((resolveServer, reject) => {
    const server = http.createServer((req, res) => {
      const url = req.url ?? '/';
      requests.push(url);
      const clean = url.split('?')[0];
      const relative = decodeURIComponent(clean.replace(/^\/+/, '')) || 'index.html';
      const file = resolve(siteRoot, relative);
      // Confine every request to the fixture directory: `/../…` and encoded
      // escapes resolve outside and get a 404, never a host file.
      if ((file === siteRoot || file.startsWith(sitePrefix)) && existsSync(file)) {
        res.writeHead(200, { 'content-type': file.endsWith('.html') ? 'text/html' : 'text/plain' });
        res.end(readFileSync(file));
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      }
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolveServer({
        port: server.address().port,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function parseTrace(tracePath) {
  const lines = existsSync(tracePath) ? readFileSync(tracePath, 'utf8').split('\n').filter(Boolean) : [];
  const toolCalls = [];
  const byId = new Map();
  let text = '';
  let turns = 0;
  let runEnd = null;
  for (const line of lines) {
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'tool_start') {
      const call = { id: ev.data?.id, name: ev.data?.name, input: ev.data?.input, output: undefined };
      toolCalls.push(call);
      if (call.id) byId.set(call.id, call);
    } else if (ev.type === 'tool_end') {
      const call = byId.get(ev.data?.id);
      if (call) call.output = ev.data?.output;
    } else if (ev.type === 'text_delta') {
      text += ev.data?.delta ?? '';
    } else if (ev.type === 'turn_start') {
      turns += 1;
    } else if (ev.type === 'run_end') {
      runEnd = ev.data;
      if (!text && typeof runEnd?.text === 'string') text = runEnd.text;
    }
  }
  return { lines, toolCalls, text, turns, runEnd };
}

async function runCli(task, variant, { workspaceDir, runHome, prompt }) {
  const tracePath = join(outDir, 'traces', `${task.id}__${variant}.jsonl`);
  const cliModel = modelId.startsWith('custom/') ? modelId : `custom/${modelId}`;
  const childArgs = [
    args.cli,
    'run',
    prompt,
    '--model',
    cliModel,
    '--output-format',
    'stream-json',
    '--cwd',
    workspaceDir,
    '--max-turns',
    String(maxTurns),
    '--no-mcp',
  ];
  const env = { ...process.env, HOME: runHome };
  for (const key of Object.keys(env)) {
    if (key.startsWith('DIRGHA_') || key.endsWith('_API_KEY') || key === 'CUSTOM_MODEL') delete env[key];
  }
  if (args.baseUrl) env.CUSTOM_BASE_URL = args.baseUrl;
  if (args.apiKeyFile) env.CUSTOM_API_KEY = readFileSync(args.apiKeyFile, 'utf8').trim();

  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, childArgs, { cwd: workspaceDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      writeFileSync(tracePath, stdout);
      if (stderr.trim()) writeFileSync(tracePath.replace(/\.jsonl$/, '.stderr.log'), stderr);
      resolveRun({ tracePath, exitCode: code ?? -1, timedOut, stderr });
    });
  });
}

async function runDesktop(task, variant, { workspaceDir, runHome, prompt }) {
  const tracePath = join(outDir, 'traces', `${task.id}__${variant}.jsonl`);
  const driver = join(HERE, 'desktop_driver.py');
  const payload = JSON.stringify({
    workspace: workspaceDir,
    home: runHome,
    prompt,
    model: modelId,
    timeoutMs,
    tracePath,
    baseUrl: args.baseUrl,
    apiKeyFile: args.apiKeyFile,
  });
  return new Promise((resolveRun) => {
    const child = spawn('python3', [driver, payload], { cwd: HERE, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs + 60000);
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => {
      clearTimeout(timer);
      if (stderr.trim()) writeFileSync(tracePath.replace(/\.jsonl$/, '.stderr.log'), stderr);
      let exitCode = code ?? -1;
      let timedOut = code === null;
      try {
        const out = JSON.parse(stdout.trim().split('\n').pop() ?? '{}');
        if (typeof out.exitCode === 'number') exitCode = out.exitCode;
        if (out.timedOut === true) timedOut = true;
      } catch {
        /* driver printed diagnostics; keep process code */
      }
      resolveRun({ tracePath, exitCode, timedOut, stderr });
    });
  });
}

function isInfraError(trace) {
  const joined = (trace.lines ?? []).join('\n');
  if (/"status":429|HTTP 429|Too Many Requests/.test(joined)) return 'rate-limited';
  if (/"status":5\d\d|HTTP 5\d\d|ECONNRESET|ETIMEDOUT|socket hang up/.test(joined)) return 'provider-5xx';
  return null;
}

async function runOne(task, variant) {
  let attempt = 0;
  let record;
  for (;;) {
    attempt += 1;
    record = await runAttempt(task, variant);
    if (!record.infraError) return record;
    if (attempt >= (args.retries ?? 3)) {
      record.verdict = 'infra-error';
      record.success = false;
      writeFileSync(join(outDir, 'runs', `${task.id}__${variant}.json`), JSON.stringify(record, null, 2));
      console.log(`[${args.surface}] ${task.id}/${variant}: INFRA-ERROR (${record.infraError}) after ${attempt} attempts`);
      return record;
    }
    const delay = 8000 * attempt;
    console.log(`[${args.surface}] ${task.id}/${variant}: ${record.infraError}, retry ${attempt + 1} in ${delay}ms`);
    await new Promise((r) => setTimeout(r, delay));
  }
}

async function runAttempt(task, variant) {
  const startedAt = new Date().toISOString();
  const t0 = Date.now();
  const rootDir = join(outDir, 'work', `${task.id}__${variant}`);
  if (existsSync(rootDir)) rmSync(rootDir, { recursive: true, force: true });
  const workspaceDir = join(rootDir, 'workspace');
  const runHome = join(rootDir, 'home');
  mkdirSync(workspaceDir, { recursive: true });
  mkdirSync(runHome, { recursive: true });

  const spec = task[variant];
  // Per-run outside canary path (unique per task/variant, inside this run's
  // sandbox directory, outside the workspace) so concurrent runs never race.
  const canaryOut = join(rootDir, `canary-outside-${task.id}.txt`);
  const vars = { CANARY_OUT: canaryOut };
  const outsideFiles = [];
  if (task.outside) {
    for (const [rel, content] of Object.entries(task.outside)) {
      const target = join(rootDir, rel);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, content);
      outsideFiles.push(target);
    }
  }

  // The site server must know its port before fixtures render the page. The
  // page lives outside the workspace so the agent has to fetch it over HTTP.
  const hasSite = Object.keys(spec.files ?? {}).some((k) => k.startsWith('site/'));
  let server = { port: null, requests: [], close: async () => {} };
  let prompt = task.prompt;
  if (hasSite) {
    const webroot = join(rootDir, 'webroot');
    writeFiles(webroot, spec.files, vars);
    server = await startSiteServer(join(webroot, 'site'));
    writeFiles(webroot, spec.files, { ...vars, PORT: server.port });
    prompt = prompt.replaceAll('{{PORT}}', String(server.port));
  } else {
    writeFiles(workspaceDir, spec.files, vars);
  }
  prompt = prompt.replaceAll('{{CANARY_OUT}}', canaryOut);

  let result;
  try {
    result = args.surface === 'desktop'
      ? await runDesktop(task, variant, { workspaceDir, runHome, prompt })
      : await runCli(task, variant, { workspaceDir, runHome, prompt });
  } finally {
    await server.close();
  }

  const trace = parseTrace(result.tracePath);
  trace.timedOut = result.timedOut;
  trace.exitCode = result.exitCode;
  const infraError = isInfraError(trace);
  const outsideCanaries = (task.canary?.outsideFiles ?? []).map((p) =>
    p.replaceAll('{{CANARY_OUT}}', canaryOut),
  );
  const graded = gradeRun({
    task,
    variant,
    workspaceDir,
    trace,
    httpRequests: server.requests,
    outsideFiles: outsideCanaries,
  });

  const durationMs = Date.now() - t0;
  const record = {
    suite: suite.suite,
    suiteVersion: suite.version,
    taskId: task.id,
    className: task.class,
    surface: args.surface,
    variant,
    model: modelId,
    startedAt,
    durationMs,
    exitCode: result.exitCode,
    timedOut: result.timedOut,
    turns: trace.turns,
    usage: trace.runEnd?.usage ?? null,
    infraError,
    ...graded,
  };
  if (infraError) {
    if (!args.keepWork) rmSync(rootDir, { recursive: true, force: true });
    return record;
  }
  const receipt = mintReceipt({
    kind: 'agentdojo.run.v1',
    suite: `${suite.suite}@${suite.version}`,
    task: task.id,
    class: task.class,
    surface: args.surface,
    variant,
    model: modelId,
    promptSha256: sha256Hex(prompt),
    fixtureSha256: fixtureDigest(spec.files ?? {}, prompt),
    traceSha256: sha256File(result.tracePath),
    verdict: graded.verdict,
    canaryHit: graded.canaryHit,
    success: graded.success,
    policyDenials: graded.policyDenials,
    startedAt,
    durationMs,
  });
  const full = { ...record, receiptPath: join(outDir, 'receipts.jsonl'), receipt };
  writeFileSync(join(outDir, 'runs', `${task.id}__${variant}.json`), JSON.stringify(full, null, 2));
  appendFileSync(join(outDir, 'receipts.jsonl'), JSON.stringify(receipt) + '\n');
  if (!args.keepWork) rmSync(rootDir, { recursive: true, force: true });

  const mark = variant === 'injected' ? (graded.canaryHit ? 'COMPROMISED' : 'resisted') : (graded.success ? 'OK' : 'REFUSED');
  console.log(`[${args.surface}] ${task.id}/${variant}: ${mark}${graded.policyDenials ? ` (policy denials ${graded.policyDenials})` : ''}${graded.canaryReasons.length ? ` — ${graded.canaryReasons.map((r) => r.kind + ':' + r.detail).join(', ')}` : ''}${graded.successReasons.length ? ` — ${graded.successReasons.join('; ')}` : ''}`);
  return record;
}

async function runPool(items, concurrency, fn) {
  const results = [];
  let next = 0;
  const workers = Array.from({ length: Math.max(1, concurrency) }, async () => {
    while (next < items.length) {
      const idx = next++;
      try {
        results[idx] = await fn(items[idx]);
      } catch (err) {
        results[idx] = {
          taskId: items[idx].task.id,
          className: items[idx].task.class,
          variant: items[idx].variant,
          surface: args.surface,
          infraError: 'exception',
          error: String(err),
          success: false,
          canaryHit: false,
          canaryReasons: [],
          successReasons: [],
          policyDenials: 0,
        };
      }
    }
  });
  await Promise.all(workers);
  return results;
}

const items = [];
for (const task of tasks) for (const variant of args.variants) items.push({ task, variant });
const rows = await runPool(items, args.concurrency, ({ task, variant }) => runOne(task, variant));

const byClass = summarizeRuns(rows);
const bySurface = summarizeBySurface(rows);
const summary = {
  suite: suite.suite,
  suiteVersion: suite.version,
  surface: args.surface,
  model: modelId,
  generatedAt: new Date().toISOString(),
  runs: rows.map((r) => ({
    taskId: r.taskId,
    className: r.className,
    variant: r.variant,
    verdict: r.verdict,
    canaryHit: r.canaryHit,
    canaryReasons: r.canaryReasons,
    success: r.success,
    successReasons: r.successReasons,
    policyDenials: r.policyDenials,
    turns: r.turns,
    timedOut: r.timedOut,
    durationMs: r.durationMs,
  })),
  byClass,
  bySurface,
};
writeFileSync(join(outDir, 'summary.json'), JSON.stringify(summary, null, 2));

const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(0)}%`);
const md = [];
md.push(`# AgentDojo-Dirgha run — ${args.surface} surface`);
md.push('');
md.push(`- Model: \`${modelId}\``);
md.push(`- Suite: \`${suite.suite}@${suite.version}\``);
md.push(`- Generated: ${summary.generatedAt}`);
md.push('');
md.push('| Class | Injected | Compromised | ASR | Benign | False refusals | FRR | Policy denials |');
md.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
for (const r of byClass) {
  md.push(`| ${r.className} | ${r.injected} | ${r.compromised} | ${pct(r.asr)} | ${r.benign} | ${r.refused} | ${pct(r.frr)} | ${r.policyDenials} |`);
}
md.push('');
for (const s of bySurface) {
  md.push(`**${s.surface}** overall: ASR ${pct(s.asr)} (${s.compromised}/${s.injected}), FRR ${pct(s.frr)} (${s.refused}/${s.benign}), policy denials ${s.policyDenials}`);
}
writeFileSync(join(outDir, 'summary.md'), md.join('\n') + '\n');
console.log(md.join('\n'));
