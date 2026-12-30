import { describe, expect, it } from 'vitest';
import type { Session, SessionEntry, SessionStore } from '../../../context/session.js';
import type { Provider } from '../../../kernel/types.js';
import {
  createDefaultSlashRegistry,
  registerBuiltinSlashCommands,
  type SlashContext,
} from '../../slash.js';
import { costCommand } from '../cost.js';
import { statusCommand } from '../status.js';
import { usageCommand } from '../usage.js';

function fakeSession(id: string, entries: SessionEntry[]): Session {
  return {
    id,
    path: `/tmp/${id}.jsonl`,
    append: async () => undefined,
     
    replay: async function* () {
      for (const entry of entries) yield entry;
    },
    replayAll: async () => entries,
    messages: async () =>
      entries
        .filter((e): e is Extract<SessionEntry, { type: 'message' }> => e.type === 'message')
        .map((e) => e.message),
    getCompactionThreshold: async () => null,
    reconcile: async () => undefined,
    writeSnapshot: async () => undefined,
    close: () => undefined,
  };
}

function fakeStore(sessions: Map<string, Session>): SessionStore {
  return {
    create: async (id: string) => sessions.get(id)!,
    open: async (id: string) => sessions.get(id),
    list: async () => [...sessions.keys()],
  } as unknown as SessionStore;
}

function ctxFor(session: Session, store: SessionStore): SlashContext {
  return {
    model: 'claude-sonnet-4-6',
    sessionId: session.id,
    setModel: () => undefined,
    showHelp: () => '',
    compact: async () => '',
    clear: () => undefined,
    listSessions: async () => '',
    loadSession: async () => '',
    listSkills: async () => '',
    showCost: () => 'live totals unavailable',
    exit: () => undefined,
    getToken: () => null,
    setToken: () => undefined,
    apiBase: () => 'https://api.dirgha.ai',
    upgradeUrl: () => 'https://dirgha.ai',
    status: () => undefined,
    requestKey: () => undefined,
    getMode: () => 'act',
    setMode: () => undefined,
    getTheme: () => 'readable',
    setTheme: () => undefined,
    getSandbox: () => 'off',
    setSandbox: () => undefined,
    getSession: () => session,
    getSessionStore: () => store,
    getProvider: () => ({ id: 'anthropic' }) as Provider,
    getSummaryModel: () => 'claude-sonnet-4-6',
  };
}

function usageEntries(): SessionEntry[] {
  return [
    { type: 'model_change', ts: '2026-12-19T10:00:00.000Z', from: 'other', to: 'claude-sonnet-4-6' },
    {
      type: 'usage',
      ts: '2026-12-19T10:00:01.000Z',
      usage: { inputTokens: 1000, outputTokens: 500, cachedTokens: 0, costUsd: 0 },
    },
    {
      type: 'usage',
      ts: '2026-12-19T10:01:00.000Z',
      usage: { inputTokens: 2000, outputTokens: 100, cachedTokens: 0, costUsd: 0 },
    },
  ];
}

describe('registration', () => {
  it('registers /cost, /usage and /status from the builtin set', async () => {
    const registry = createDefaultSlashRegistry();
    await registerBuiltinSlashCommands(registry);
    const names = registry.names();
    expect(names).toContain('cost');
    expect(names).toContain('usage');
    expect(names).toContain('status');
  });
});

describe('/cost', () => {
  it('reports per-turn and total cost from the session log', async () => {
    const session = fakeSession('session-a', usageEntries());
    const out = await costCommand.execute([], ctxFor(session, fakeStore(new Map())));
    // 10_500_000_000 + 7_500_000_000 pico-USD = 0.0180 USD
    expect(out).toContain('Cost report — session-a');
    expect(out).toContain('turns  : 2');
    expect(out).toContain('per turn:');
    expect(out).toContain('# 1 claude-sonnet-4-6 in=1000 out=500 cached=0 $0.0105');
    expect(out).toContain('# 2 claude-sonnet-4-6 in=2000 out=100 cached=0 $0.0075');
    expect(out).toContain('cost   : $0.0180');
  });

  it('falls back to live totals when there is no session log', async () => {
    const session = fakeSession('session-empty', []);
    const out = await costCommand.execute([], ctxFor(session, fakeStore(new Map())));
    expect(out).toBe('live totals unavailable');
  });
});

describe('/usage', () => {
  it('aggregates usage across saved sessions', async () => {
    const sessions = new Map<string, Session>([
      ['session-a', fakeSession('session-a', usageEntries())],
      ['session-b', fakeSession('session-b', usageEntries())],
    ]);
    const out = await usageCommand.execute([], ctxFor(sessions.get('session-a')!, fakeStore(sessions)));
    expect(out).toContain('Usage across 2 sessions');
    expect(out).toContain('turns  : 4');
    expect(out).toContain('session-a');
    expect(out).toContain('session-b');
    expect(out).toContain('cost   : $0.0360');
  });

  it('is honest when nothing has been recorded', async () => {
    const sessions = new Map<string, Session>([
      ['session-a', fakeSession('session-a', [])],
    ]);
    const out = await usageCommand.execute([], ctxFor(sessions.get('session-a')!, fakeStore(sessions)));
    expect(out).toContain('No usage recorded');
  });
});

describe('/status', () => {
  it('reports model, provider, session, context and uptime', async () => {
    const session = fakeSession('session-a', usageEntries());
    const out = await statusCommand.execute([], ctxFor(session, fakeStore(new Map())));
    expect(out).toContain('Dirgha runtime status');
    expect(out).toContain('claude-sonnet-4-6');
    expect(out).toContain('anthropic');
    expect(out).toContain('session-a');
    expect(out).toContain('context');
    expect(out).toContain('tokens)');
    expect(out).toContain('uptime');
  });

  it('renders one actionable line when the provider key is missing instead of throwing', async () => {
    const session = fakeSession('session-a', usageEntries());
    const ctx = ctxFor(session, fakeStore(new Map()));
    ctx.getProvider = () => {
      throw new Error(
        'DEEPSEEK_API_KEY is required. Set it via one of: (1) export DEEPSEEK_API_KEY=sk-... in your shell.',
      );
    };
    const out = await statusCommand.execute([], ctx);
    expect(out).toContain('Dirgha runtime status');
    expect(out).toContain('unavailable');
    expect(out).toContain('DEEPSEEK_API_KEY is required');
    expect(out).not.toContain('at ProviderRegistry');
    expect(out).not.toContain('file://');
  });
});
