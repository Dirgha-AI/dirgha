/**
 * Dirgha Deploy client. Talks to the gateway deploy routes (port 3001
 * in development, api.dirgha.ai in production). Supports project CRUD,
 * deployment trigger + rollback, a CLI tarball upload endpoint, and a
 * Server-Sent-Events log stream.
 *
 * Mutating calls (create/update/remove/trigger/rollback/upload) support a
 * dry-run: they return a DeployPlan instead of dialling the gateway. When
 * DRY_RUN is set in the environment the plan is the default, and an explicit
 * `dryRun: false` is refused at the transport boundary unless
 * DRY_RUN_OVERRIDE allows the deploy kind.
 */

import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename } from 'node:path';
import { jsonRequest, sseRequest, IntegrationError } from './http.js';
import type { ConnectorFn } from '../utils/safe-fetch.js';
import {
  assertRealDispatchAllowed,
  makeDryRunPlan,
  shouldPlanDispatch,
  type DryRunPlan,
} from '../safety/dry-run.js';

export interface Project {
  id: string;
  name: string;
  provider: string;
  region: string;
  domains: string[];
  createdAt: string;
}

export interface Deployment {
  id: string;
  projectId: string;
  status: 'queued' | 'building' | 'ready' | 'failed' | 'rolled_back';
  url?: string;
  commitSha?: string;
  createdAt: string;
}

/** Returned by a mutating call in dry-run mode. Nothing was sent. */
export interface DeployPlan {
  readonly dryRun: true;
  readonly action: string;
  readonly method: 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly body?: unknown;
  readonly plan: DryRunPlan;
}

export function isDeployPlan(value: unknown): value is DeployPlan {
  return typeof value === 'object' && value !== null && (value as { dryRun?: unknown }).dryRun === true;
}

export interface DeployClientOptions {
  baseUrl?: string;
  timeoutMs?: number;
  /** Print plans instead of mutating. Default: true while DRY_RUN is set. */
  dryRun?: boolean;
  /** Injected transport connector (tests). Defaults to the pinned dial. */
  connector?: ConnectorFn;
}

function planFor(
  action: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
): DeployPlan {
  const plan = makeDryRunPlan('deploy', `${method} ${path}`, [
    `action: ${action}`,
    `target: ${path}`,
    ...(body === undefined ? [] : [`body: ${JSON.stringify(body)}`]),
    'would authenticate with the caller token',
    'would dial the gateway and send the request',
  ]);
  return Object.freeze({
    dryRun: true as const,
    action,
    method,
    path,
    ...(body === undefined ? {} : { body }),
    plan,
  });
}

export function createDeployClient(opts: DeployClientOptions = {}) {
  const baseUrl = opts.baseUrl ?? process.env.DIRGHA_GATEWAY_URL ?? 'https://api.dirgha.ai';
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const req = async <T>(options: {
    action: string;
    method?: 'GET' | 'POST' | 'PATCH' | 'DELETE';
    path: string;
    body?: unknown;
    token: string;
  }): Promise<T | DeployPlan> => {
    const mutating = options.method !== undefined && options.method !== 'GET';
    if (mutating && shouldPlanDispatch(opts.dryRun, 'deploy')) {
      return planFor(options.action, options.method as 'POST' | 'PATCH' | 'DELETE', options.path, options.body);
    }
    if (mutating) {
      // The transport boundary: a real deploy request cannot pass while
      // DRY_RUN is set unless the operator explicitly overrode it.
      assertRealDispatchAllowed('deploy');
    }
    const { action: _action, ...request } = options;
    return jsonRequest<T>({ baseUrl, timeoutMs, connector: opts.connector, ...request });
  };

  return {
    projects: {
      list(token: string): Promise<{ projects: Project[] }> {
        return req({ action: 'projects.list', method: 'GET', path: '/api/deploy/projects', token }) as Promise<{ projects: Project[] }>;
      },
      create(project: Partial<Project> & { name: string }, token: string): Promise<Project | DeployPlan> {
        return req({ action: 'projects.create', method: 'POST', path: '/api/deploy/projects', body: project, token });
      },
      get(id: string, token: string): Promise<Project> {
        return req({ action: 'projects.get', method: 'GET', path: `/api/deploy/projects/${encodeURIComponent(id)}`, token }) as Promise<Project>;
      },
      update(id: string, patch: Partial<Project>, token: string): Promise<Project | DeployPlan> {
        return req({ action: 'projects.update', method: 'PATCH', path: `/api/deploy/projects/${encodeURIComponent(id)}`, body: patch, token });
      },
      remove(id: string, token: string): Promise<{ ok: boolean } | DeployPlan> {
        return req({ action: 'projects.remove', method: 'DELETE', path: `/api/deploy/projects/${encodeURIComponent(id)}`, token });
      },
    },
    deployments: {
      list(projectId: string, token: string): Promise<{ deployments: Deployment[] }> {
        return req({ action: 'deployments.list', method: 'GET', path: `/api/deploy/projects/${encodeURIComponent(projectId)}/deployments`, token }) as Promise<{ deployments: Deployment[] }>;
      },
      trigger(projectId: string, input: { commitSha: string; commitMessage: string }, token: string): Promise<Deployment | DeployPlan> {
        return req({ action: 'deployments.trigger', method: 'POST', path: `/api/deploy/projects/${encodeURIComponent(projectId)}/deploy`, body: input, token });
      },
      rollback(projectId: string, deploymentId: string, token: string): Promise<Deployment | DeployPlan> {
        return req({ action: 'deployments.rollback', method: 'POST', path: `/api/deploy/projects/${encodeURIComponent(projectId)}/rollback`, body: { deploymentId }, token });
      },
      async *logs(deploymentId: string, token: string): AsyncIterable<{ ts: string; stream: 'stdout' | 'stderr' | 'system'; line: string }> {
        const stream = await sseRequest({
          baseUrl,
          path: `/api/deployments/${encodeURIComponent(deploymentId)}/logs`,
          token,
        });
        for await (const payload of stream) {
          try {
            yield JSON.parse(payload) as { ts: string; stream: 'stdout' | 'stderr' | 'system'; line: string };
          } catch {
            yield { ts: new Date().toISOString(), stream: 'system', line: payload };
          }
        }
      },
    },
    cli: {
      async upload(projectId: string, tarballPath: string, token: string): Promise<Deployment | DeployPlan> {
        const path = `/api/deploy/cli?projectId=${encodeURIComponent(projectId)}`;
        if (shouldPlanDispatch(opts.dryRun, 'deploy')) {
          return planFor('cli.upload', 'POST', path, { tarball: basename(tarballPath) });
        }
        assertRealDispatchAllowed('deploy');
        const info = await stat(tarballPath).catch(() => undefined);
        if (!info) throw new IntegrationError(`Tarball not found: ${tarballPath}`);
        const url = new URL(`${baseUrl.replace(/\/+$/, '')}/api/deploy/cli`);
        url.searchParams.set('projectId', projectId);
        const file = createReadStream(tarballPath);
        const response = await fetch(url.toString(), {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/gzip',
            'Content-Length': String(info.size),
            'X-Tarball-Name': basename(tarballPath),
          },
          body: file as unknown as ReadableStream,
          duplex: 'half',
        } as unknown as RequestInit);
        if (!response.ok) {
          const body = await response.text().catch(() => '');
          throw new IntegrationError(`Upload failed: HTTP ${response.status} ${body}`, response.status);
        }
        return await response.json() as Deployment;
      },
    },
  };
}

export type DeployClient = ReturnType<typeof createDeployClient>;
