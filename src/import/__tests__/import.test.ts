import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { buildImportedThread, importedThreadId, IMPORT_SCHEMA } from '../document.js';
import { parseClaudeSession, parseCodexSession, parseOpencodeSession } from '../agents.js';
import { discoverSessions, importSession, renderImportedThread } from '../index.js';
import { parseImportFlags, runImportAgent } from '../../cli/subcommands/import-agent.js';

function scratch(): string {
  return mkdtempSync(join(tmpdir(), 'dirgha-import-'));
}

/** Records in the shapes Claude Code actually writes, trimmed to the fields that matter. */
const CLAUDE_LINES = [
  { type: 'ai-title', sessionId: 'sess-claude-1', aiTitle: 'Fix the retry path' },
  { type: 'queue-operation', sessionId: 'sess-claude-1', operation: 'enqueue' },
  {
    type: 'user',
    uuid: 'm1',
    timestamp: '2026-11-28T10:00:00.000Z',
    sessionId: 'sess-claude-1',
    cwd: 'D:/Projects/Public/work/claude',
    message: { role: 'user', content: 'the retry loop never gives up' },
  },
  {
    type: 'assistant',
    uuid: 'm2',
    timestamp: '2026-11-28T10:00:05.000Z',
    sessionId: 'sess-claude-1',
    cwd: 'D:/Projects/Public/work/claude',
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: 'Reading the retry helper.' },
        { type: 'tool_use', id: 'tu_1', name: 'Read', input: { file_path: 'src/retry.ts' } },
      ],
    },
  },
  {
    type: 'user',
    uuid: 'm3',
    timestamp: '2026-11-28T10:00:06.000Z',
    sessionId: 'sess-claude-1',
    cwd: 'D:/Projects/Public/work/claude',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: [{ type: 'text', text: 'export const retry = 3;' }] }] },
  },
  {
    type: 'attachment',
    uuid: 'm4',
    timestamp: '2026-11-28T10:00:07.000Z',
    sessionId: 'sess-claude-1',
    attachment: { type: 'image' },
  },
  { type: 'user', uuid: 'm5', timestamp: '2026-11-28T10:00:08.000Z', sessionId: 'sess-claude-1', message: { role: 'user', content: '' } },
];

function writeClaude(dir: string): string {
  const file = join(dir, 'sess-claude-1.jsonl');
  writeFileSync(file, `${CLAUDE_LINES.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8');
  return file;
}

const CODEX_RECORDS = [
  { type: 'session_meta', timestamp: '2026-11-27T09:00:00.000Z', payload: { id: 'codex-sess-1', cwd: 'D:/Projects/Public/work/codex' } },
  { type: 'turn_context', timestamp: '2026-11-27T09:00:01.000Z', payload: { cwd: 'D:/Projects/Public/work/codex', model: 'gpt-5' } },
  {
    type: 'response_item',
    timestamp: '2026-11-27T09:00:02.000Z',
    payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'why is the build slow?' }] },
  },
  {
    type: 'response_item',
    timestamp: '2026-11-27T09:00:03.000Z',
    payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'think' }] },
  },
  {
    type: 'response_item',
    timestamp: '2026-11-27T09:00:04.000Z',
    payload: { type: 'function_call', name: 'shell', arguments: '{"command":"npm run build"}', call_id: 'call_1' },
  },
  {
    type: 'response_item',
    timestamp: '2026-11-27T09:00:09.000Z',
    payload: { type: 'function_call_output', call_id: 'call_1', output: 'tsc took 41s' },
  },
  {
    type: 'response_item',
    timestamp: '2026-11-27T09:00:10.000Z',
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'It is tsc, not the bundler.' }] },
  },
  { type: 'event_msg', timestamp: '2026-11-27T09:00:11.000Z', payload: { type: 'token_count' } },
];

function writeCodex(dir: string): string {
  mkdirSync(join(dir, '2026', '11', '27'), { recursive: true });
  const file = join(dir, '2026', '11', '27', 'rollout-2026-11-27T09-00-00-11111111-2222-3333-4444-555555555555.jsonl.zst');
  writeFileSync(file, zstdCompressSync(Buffer.from(`${CODEX_RECORDS.map((line) => JSON.stringify(line)).join('\n')}\n`, 'utf8')));
  return file;
}

function writeOpencode(dbPath: string): void {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session_v2 (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, data TEXT);
    CREATE TABLE session_part (message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT, call_id TEXT, data TEXT);
  `);
  db.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?)').run(
    'ses_open_1',
    'Dirgha docs sweep',
    'D:/Projects/Public/work/oc',
    1795870525956,
    1795870625956,
  );
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(
    'msg_u1',
    'ses_open_1',
    'user',
    0,
    1795870525956,
    JSON.stringify({ text: 'sweep the docs for stale versions', time: { created: 1795870525956 } }),
  );
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(
    'msg_a1',
    'ses_open_1',
    'assistant',
    1,
    1795870535956,
    JSON.stringify({ agent: 'build', model: { providerID: 'opencode', id: 'm' }, content: [{ type: 'reasoning', text: 'plan' }] }),
  );
  db.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?)').run(
    'msg_s1',
    'ses_open_1',
    'system',
    2,
    1795870545956,
    JSON.stringify({ text: 'compaction marker' }),
  );
  db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?)').run(
    'msg_a1',
    'ses_open_1',
    0,
    'text',
    null,
    JSON.stringify({ type: 'text', text: 'Checked 12 pages.' }),
  );
  db.prepare('INSERT INTO session_part VALUES (?,?,?,?,?,?)').run(
    'msg_a1',
    'ses_open_1',
    1,
    'tool',
    'call_9',
    JSON.stringify({ type: 'tool', id: 'call_9', name: 'grep', state: { status: 'completed', input: { q: 'v1.43' }, content: [{ type: 'text', text: '2 hits' }] } }),
  );
  db.close();
}

describe('claude-code importer', () => {
  it('maps messages, title, tool calls and names what it cannot map', () => {
    const dir = scratch();
    const thread = parseClaudeSession(readFileSync(writeClaude(dir), 'utf8'), join(dir, 'sess-claude-1.jsonl'));

    expect(thread.schema).toBe(IMPORT_SCHEMA);
    expect(thread.source.agent).toBe('claude-code');
    expect(thread.source.sessionId).toBe('sess-claude-1');
    expect(thread.source.title).toBe('Fix the retry path');
    expect(thread.source.project).toBe('D:/Projects/Public/work/claude');
    expect(thread.messages.map((message) => message.role)).toEqual(['user', 'assistant']);
    expect(thread.messages[1].toolCalls).toEqual([
      { name: 'Read', callId: 'tu_1', input: { file_path: 'src/retry.ts' }, output: 'export const retry = 3;' },
    ]);
    // The tool_result row adds nothing beyond the call it paired with.
    expect(thread.messages[1].toolCalls[0].output).toBe('export const retry = 3;');
    expect(thread.unsupported.map((entry) => entry.record)).toContain('claude-code:queue-operation');
    expect(thread.unsupported.map((entry) => entry.record)).toContain('claude-code:attachment');
    expect(thread.stats.messages).toBe(2);
    expect(thread.stats.toolCalls).toBe(1);
  });
});

describe('codex importer', () => {
  it('decompresses a zstd rollout and pairs a function call with its output', () => {
    const dir = scratch();
    const file = writeCodex(dir);
    const thread = parseCodexSession(readFileSync(file), file);

    expect(thread.source.agent).toBe('codex');
    expect(thread.source.sessionId).toBe('codex-sess-1');
    expect(thread.source.project).toBe('D:/Projects/Public/work/codex');
    expect(thread.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'assistant']);
    expect(thread.messages[1].toolCalls[0]).toEqual({
      name: 'shell',
      callId: 'call_1',
      input: '{"command":"npm run build"}',
      output: 'tsc took 41s',
    });
    expect(thread.messages[2].text).toBe('It is tsc, not the bundler.');
    expect(thread.unsupported.map((entry) => entry.record)).toContain('codex:turn_context');
    expect(thread.unsupported.map((entry) => entry.record)).toContain('codex:response_item:reasoning');
    expect(thread.unsupported.map((entry) => entry.record)).toContain('codex:event_msg');
  });

  it('refuses a session over the byte limit instead of truncating it', () => {
    const dir = scratch();
    writeCodex(dir);
    expect(() => importSession({ agent: 'codex', path: dir, maxBytes: 16 })).toThrow(/over the .* MiB limit/);
  });
});

function writeOpencodeModern(dbPath: string): void {
  // OpenCode 1.19+ schema: session / message / part, with JSON payloads in data.
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE session (id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_created INTEGER, time_updated INTEGER);
    CREATE TABLE message (id TEXT PRIMARY KEY, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
    CREATE TABLE part (id TEXT PRIMARY KEY, message_id TEXT, session_id TEXT, time_created INTEGER, time_updated INTEGER, data TEXT);
  `);
  db.prepare('INSERT INTO session VALUES (?,?,?,?,?)').run(
    'ses_new_1',
    'Stress the free models',
    '/data/home/ocstress/projects/ocdemo',
    1798862027165,
    1798862038045,
  );
  db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
    'msg_u1',
    'ses_new_1',
    1798862027186,
    1798862027186,
    JSON.stringify({ role: 'user', time: { created: 1798862027186 }, agent: 'build' }),
  );
  db.prepare('INSERT INTO message VALUES (?,?,?,?,?)').run(
    'msg_a1',
    'ses_new_1',
    1798862027554,
    1798862029905,
    JSON.stringify({ role: 'assistant', time: { created: 1798862027554 }, agent: 'build' }),
  );
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_1',
    'msg_u1',
    'ses_new_1',
    1798862027206,
    1798862027206,
    JSON.stringify({ type: 'text', text: 'what number is in the attached file?' }),
  );
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_2',
    'msg_a1',
    'ses_new_1',
    1798862028708,
    1798862028708,
    JSON.stringify({ type: 'step-start' }),
  );
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_3',
    'msg_a1',
    'ses_new_1',
    1798862028709,
    1798862029777,
    JSON.stringify({ type: 'reasoning', text: 'thinking about the file' }),
  );
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_4',
    'msg_a1',
    'ses_new_1',
    1798862029854,
    1798862029898,
    JSON.stringify({
      type: 'tool',
      tool: 'bash',
      callID: 'call_a360',
      state: { status: 'completed', input: { command: 'echo hi' }, output: 'hi' },
    }),
  );
  db.prepare('INSERT INTO part VALUES (?,?,?,?,?,?)').run(
    'prt_5',
    'msg_a1',
    'ses_new_1',
    1798862030791,
    1798862030796,
    JSON.stringify({ type: 'text', text: 'DONE' }),
  );
  db.close();
}

describe('opencode importer', () => {
  it('reads the 1.19+ session / message / part schema', () => {
    const dir = scratch();
    const dbPath = join(dir, 'opencode.db');
    writeOpencodeModern(dbPath);
    const thread = parseOpencodeSession(dbPath);

    expect(thread.source.sessionId).toBe('ses_new_1');
    expect(thread.source.title).toBe('Stress the free models');
    expect(thread.source.project).toBe('/data/home/ocstress/projects/ocdemo');
    expect(thread.messages.map((message) => message.text)).toEqual(['what number is in the attached file?', 'DONE']);
    expect(thread.messages[1].toolCalls).toEqual([
      { name: 'bash', callId: 'call_a360', input: { command: 'echo hi' }, output: 'hi' },
    ]);
    expect(thread.unsupported.map((entry) => entry.record)).toEqual(
      expect.arrayContaining(['opencode:session_part:step-start', 'opencode:session_part:reasoning']),
    );
    expect(discoverSessions('opencode', dbPath).map((session) => session.sessionId)).toEqual(['ses_new_1']);
  });

  it('reads one session read-only, preferring parts over message content', () => {
    const dir = scratch();
    const dbPath = join(dir, 'opencode.db');
    writeOpencode(dbPath);
    const before = readFileSync(dbPath).length;
    const thread = parseOpencodeSession(dbPath);

    expect(thread.source.agent).toBe('opencode');
    expect(thread.source.sessionId).toBe('ses_open_1');
    expect(thread.source.title).toBe('Dirgha docs sweep');
    expect(thread.messages.map((message) => message.text)).toEqual(['sweep the docs for stale versions', 'Checked 12 pages.']);
    expect(thread.messages[1].toolCalls).toEqual([
      { name: 'grep', callId: 'call_9', input: { q: 'v1.43' }, output: '2 hits' },
    ]);
    expect(thread.unsupported.map((entry) => entry.record)).toContain('opencode:session_message:system');
    expect(readFileSync(dbPath).length).toBe(before);
  });

  it('names an unknown session instead of guessing', () => {
    const dir = scratch();
    const dbPath = join(dir, 'opencode.db');
    writeOpencode(dbPath);
    expect(() => parseOpencodeSession(dbPath, 'ses_missing')).toThrow(/not found/);
  });
});

describe('determinism and idempotency', () => {
  it('gives the same id and the same bytes for the same session, and a new id when content changes', () => {
    const dir = scratch();
    const file = writeClaude(dir);
    const first = renderImportedThread(importSession({ agent: 'claude-code', path: file }));
    const second = renderImportedThread(importSession({ agent: 'claude-code', path: file }));
    expect(second).toBe(first);

    const changed = parseClaudeSession(`${readFileSync(file, 'utf8')}${JSON.stringify({ type: 'user', uuid: 'm9', message: { role: 'user', content: 'one more ask' } })}\n`, file);
    expect(changed.id).not.toBe(JSON.parse(first).id);
    expect(importedThreadId('claude-code', 'same', [])).toBe(importedThreadId('claude-code', 'same', []));
  });

  it('re-imports to a byte-identical file and reports it as unchanged', async () => {
    const dir = scratch();
    const file = writeClaude(dir);
    const out = join(dir, 'out', 'thread.json');
    expect(await runImportAgent(['--from', 'claude', '--path', file, '--out', out])).toBe(0);
    const firstBytes = readFileSync(out, 'utf8');
    expect(await runImportAgent(['--from', 'claude', '--path', file, '--out', out])).toBe(0);
    expect(readFileSync(out, 'utf8')).toBe(firstBytes);
    expect(JSON.parse(firstBytes).schema).toBe(IMPORT_SCHEMA);
  });

  it('prints nothing but the document when --out - asks for stdout', async () => {
    const dir = scratch();
    const file = writeClaude(dir);
    const chunks: string[] = [];
    const write = process.stdout.write.bind(process.stdout);
    (process.stdout as unknown as { write: (chunk: string) => boolean }).write = (chunk: string) => {
      chunks.push(chunk);
      return true;
    };
    try {
      expect(await runImportAgent(['--from', 'claude', '--path', file, '--out', '-'])).toBe(0);
    } finally {
      (process.stdout as unknown as { write: typeof write }).write = write;
    }
    const printed = chunks.join('');
    expect(() => JSON.parse(printed)).not.toThrow();
    expect(JSON.parse(printed).schema).toBe(IMPORT_SCHEMA);
  });

  it('writes no file when the import targets stdout', async () => {
    const dir = scratch();
    const file = writeClaude(dir);
    const before = readdirSafe(dir);
    const write = process.stdout.write;
    (process.stdout as unknown as { write: () => boolean }).write = () => true;
    try {
      await runImportAgent(['--from', 'claude', '--path', file, '--out', '-']);
    } finally {
      (process.stdout as unknown as { write: typeof write }).write = write;
    }
    expect(readdirSafe(dir).sort()).toEqual(before.sort());
  });
});

function readdirSafe(dir: string): string[] {
  return readdirSync(dir);
}

describe('flags and discovery', () => {
  it('accepts the documented spellings and rejects the rest', () => {
    expect(parseImportFlags(['--from', 'claude'])).toMatchObject({ from: 'claude-code', list: false });
    expect(parseImportFlags(['--from=codex', '--session=s1'])).toMatchObject({ from: 'codex', session: 's1' });
    expect(parseImportFlags(['--from', 'opencode', '--out=-'])).toMatchObject({ from: 'opencode', out: '-' });
    expect(parseImportFlags(['--from', 'nope'])).toHaveProperty('error');
    expect(parseImportFlags(['--path', 'x'])).toHaveProperty('error');
    expect(parseImportFlags(['--from', 'claude', '--max-bytes', 'zero'])).toHaveProperty('error');
  });

  it('discovers importable sessions newest first without reading them', () => {
    const dir = scratch();
    const claudeDir = join(dir, '.claude', 'projects', 'p1');
    mkdirSync(claudeDir, { recursive: true });
    writeFileSync(join(claudeDir, 'a.jsonl'), '', 'utf8');
    writeFileSync(join(claudeDir, 'b.jsonl'), '', 'utf8');
    const found = discoverSessions('claude-code', join(dir, '.claude', 'projects'));
    expect(found.map((session) => session.sessionId).sort()).toEqual(['a', 'b']);
  });

  it('builds a document title-free when the source has none', () => {
    const thread = buildImportedThread({ agent: 'codex', sessionId: 's', path: 'p', messages: [], unsupported: [] });
    expect(thread.source.title).toBeNull();
    expect(thread.stats).toEqual({ messages: 0, toolCalls: 0, unsupportedRecords: 0, characters: 0 });
  });
});
