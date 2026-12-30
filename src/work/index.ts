/**
 * work — tracker-neutral work items for the issue → PR loop.
 *
 * Providers: local (`.dirgha/work/items.json`), Linear (GraphQL), GitHub
 * (`gh` CLI), and Jira (REST v3). The local provider is the native, zero-
 * dependency tracker:
 * cycles, projects, relations, sub-items, comments, activity, saved views,
 * a board and a keyboard-first TUI all live under `.dirgha/work/`.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import type { CommandRunner } from '../git/runner.js';
import { createGitHubProvider } from './github-provider.js';
import { createLinearProvider } from './linear-provider.js';
import { createLocalProvider } from './local-provider.js';
import { JiraWorkItemProvider } from './jira-provider.js';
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
export * from './jira-provider.js';
export * from './github-provider.js';
export * from './decisions.js';
export * from './board.js';
export * from './tui.js';
export * from './agent.js';
export * from './submit.js';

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
  /** Jira REST credentials/endpoint/fetch overrides. */
  jira?: {
    baseUrl?: string;
    email?: string;
    apiToken?: string;
    projectKey?: string;
    fetchImpl?: typeof fetch;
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
    case 'jira': {
      const baseUrl = options.jira?.baseUrl ?? process.env.DIRGHA_JIRA_BASE_URL ?? process.env.JIRA_BASE_URL ?? '';
      const email = options.jira?.email ?? process.env.DIRGHA_JIRA_EMAIL ?? process.env.JIRA_EMAIL ?? '';
      const apiToken = options.jira?.apiToken ?? process.env.DIRGHA_JIRA_API_TOKEN ?? process.env.JIRA_API_TOKEN ?? '';
      if (!baseUrl.trim() || !email.trim() || !apiToken.trim()) {
        throw new WorkItemError(
          'Jira provider requires a site URL, email, and API token. Set DIRGHA_JIRA_BASE_URL (or JIRA_BASE_URL), DIRGHA_JIRA_EMAIL (or JIRA_EMAIL), and DIRGHA_JIRA_API_TOKEN (or JIRA_API_TOKEN). Optionally set DIRGHA_JIRA_PROJECT.',
        );
      }
      return new JiraWorkItemProvider({
        baseUrl,
        email,
        apiToken,
        projectKey: options.jira?.projectKey ?? process.env.DIRGHA_JIRA_PROJECT,
        ...(options.jira?.fetchImpl ? { fetchImpl: options.jira.fetchImpl } : {}),
      });
    }
    default:
      throw new WorkItemError(`Unknown work provider '${String(options.source)}'.`);
  }
}

/** Resolve the provider for a work-item reference, honouring an explicit override. */
export function providerForRef(
  ref: string,
  explicitSource: WorkItemSource | undefined,
  options: Omit<CreateWorkProviderOptions, 'source'>,
  factory: typeof createWorkItemProvider = createWorkItemProvider,
): { provider: WorkItemProvider; id: string } {
  const parsed = parseWorkItemRef(ref);
  const source = explicitSource ?? parsed.source ?? 'local';
  return { provider: factory({ ...options, source }), id: parsed.id };
}
