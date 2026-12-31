/**
 * work — tracker-neutral work items for the issue → PR loop.
 *
 * Providers: local (`.dirgha/work/items.json`), Linear (GraphQL), GitHub
 * (`gh` CLI). The local provider is the native, zero-dependency tracker:
 * cycles, projects, relations, sub-items, comments, activity, saved views,
 * a board and a keyboard-first TUI all live under `.dirgha/work/`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CommandRunner } from '../git/runner.js';
import { createGitHubProvider } from './github-provider.js';
import { createLinearProvider } from './linear-provider.js';
import { createLocalProvider } from './local-provider.js';
import {
  WorkItemError,
  parseWorkItemRef,
  type WorkItemProvider,
  type WorkItemSource,
} from './types.js';

export * from './types.js';
export * from './query.js';
export * from './local-provider.js';
export * from './linear-provider.js';
export * from './github-provider.js';
export * from './decisions.js';
export * from './board.js';
export * from './tui.js';
export * from './agent.js';
export * from './submit.js';
export * from './metrics.js';
export * from './github-sync.js';

export interface CreateWorkProviderOptions {
  source: WorkItemSource;
  cwd: string;
  /** GitHub repository (`owner/name`) for the github provider. */
  repo?: string;
  /** Local items file override. */
  localFile?: string;
  /** Linear credentials/endpoint/fetch overrides. */
  linear?: {
    apiKey?: string;
    accessToken?: string;
    endpoint?: string;
    fetchImpl?: typeof fetch;
    defaultTeam?: string;
  };
  /** Injectable runner for the github provider. */
  runner?: CommandRunner;
}

export function createWorkItemProvider(options: CreateWorkProviderOptions): WorkItemProvider {
  switch (options.source) {
    case 'local':
      return createLocalProvider({ cwd: options.cwd, file: options.localFile });
    case 'linear': {
      const apiKey = options.linear?.apiKey ?? process.env.DIRGHA_LINEAR_API_KEY ?? process.env.LINEAR_API_KEY;
      const accessToken = options.linear?.accessToken ?? process.env.DIRGHA_LINEAR_ACCESS_TOKEN;
      return createLinearProvider({
        apiKey,
        accessToken,
        endpoint: options.linear?.endpoint,
        fetchImpl: options.linear?.fetchImpl,
        defaultTeam: options.linear?.defaultTeam ?? process.env.DIRGHA_LINEAR_TEAM,
      });
    }
    case 'github': {
      const repo = options.repo ?? process.env.DIRGHA_WORK_REPO ?? process.env.GITHUB_REPO;
      if (!repo) {
        throw new WorkItemError('GitHub provider requires --repo owner/name (or DIRGHA_WORK_REPO).');
      }
      return createGitHubProvider({ repo, runner: options.runner, cwd: options.cwd });
    }
    default:
      throw new WorkItemError(`Unknown work provider '${String(options.source)}'.`);
  }
}

/** Resolve the provider for a work-item reference, honouring an explicit override. */
export function providerForRef(
  ref: string,
  explicitSource: WorkItemSource | undefined,
  options: Omit<CreateWorkProviderOptions, 'source'> & {
    /** Optional provider factory for tests; defaults to createWorkItemProvider. */
    createProvider?: typeof createWorkItemProvider;
  },
): { provider: WorkItemProvider; id: string } {
  const { createProvider, ...providerOptions } = options;
  const parsed = parseWorkItemRef(ref);
  const source = explicitSource ?? parsed.source ?? 'local';
  return {
    provider: (createProvider ?? createWorkItemProvider)({ ...providerOptions, source }),
    id: parsed.id,
  };
}
