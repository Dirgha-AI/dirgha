/**
 * work/local-releases.ts — explicit local release pipelines and issue links.
 *
 * Release definitions live beside, not inside, the existing work-item store.
 * Item stores keep only release IDs plus a derived metadata snapshot used for
 * agent context. The release store remains authoritative for lifecycle state.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { WorkItem } from './types.js';
import { WorkItemError } from './types.js';
import {
  matchesRelease,
  releasePipeline,
  releaseStage,
  type WorkRelease,
  type WorkReleaseCreateInput,
  type WorkReleaseListOptions,
  type WorkReleaseTransition,
  type WorkReleaseTransitionStage,
} from './release-types.js';

interface LocalReleaseStore {
  version: 1;
  pipelines: LocalPipeline[];
  releases: WorkRelease[];
}

interface LocalPipeline {
  id: string;
  name: string;
  slug: string;
  stages: WorkRelease['stage'][];
}

const DEFAULT_STAGES = [
  { id: 'planned', name: 'Planned', type: 'planned', position: 1, frozen: false },
  { id: 'started', name: 'Started', type: 'started', position: 2, frozen: false },
  { id: 'completed', name: 'Completed', type: 'completed', position: 3, frozen: true },
  { id: 'canceled', name: 'Canceled', type: 'canceled', position: 4, frozen: true },
];

function slug(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

function validateStore(raw: unknown): LocalReleaseStore {
  const data = raw as Partial<LocalReleaseStore> | null;
  if (
    data?.version !== 1 ||
    !Array.isArray(data.pipelines) ||
    !Array.isArray(data.releases) ||
    data.pipelines.some(
      (entry) =>
        !entry ||
        typeof entry.id !== 'string' ||
        typeof entry.name !== 'string' ||
        typeof entry.slug !== 'string' ||
        !Array.isArray(entry.stages) ||
        entry.stages.length !== 4 ||
        entry.stages.some((stage) => !stage || typeof stage.id !== 'string' || typeof stage.type !== 'string'),
    ) ||
    data.releases.some(
      (entry) =>
        !entry ||
        typeof entry.id !== 'string' ||
        typeof entry.name !== 'string' ||
        !entry.pipeline ||
        typeof entry.pipeline.id !== 'string' ||
        !entry.stage ||
        typeof entry.stage.id !== 'string',
    )
  ) {
    throw new WorkItemError('Malformed release store');
  }
  return data as LocalReleaseStore;
}

function findPipeline(store: LocalReleaseStore, id: string): LocalPipeline {
  const pipeline = store.pipelines.find((entry) => entry.id === id);
  if (!pipeline) throw new WorkItemError(`Release pipeline '${id}' not found`);
  return pipeline;
}

export class LocalReleaseRepository {
  private readonly path: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    cwd: string,
    private readonly now: () => Date = () => new Date(),
    file?: string,
  ) {
    this.path = file ? resolve(file) : join(cwd, '.dirgha', 'work', 'releases.json');
  }

  private async read(): Promise<LocalReleaseStore> {
    let raw: string;
    try {
      raw = await readFile(this.path, 'utf8');
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, pipelines: [], releases: [] };
      throw error;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error: unknown) {
      throw new WorkItemError(`Cannot parse ${this.path}: ${(error as Error).message}`);
    }
    return validateStore(parsed);
  }

  private async write(store: LocalReleaseStore): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
    await rename(temporary, this.path);
  }

  private async serialized<T>(run: () => Promise<T>): Promise<T> {
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private find(store: LocalReleaseStore, ref: string): WorkRelease {
    const matches = store.releases.filter((entry) => matchesRelease(entry, ref));
    if (matches.length === 0) throw new WorkItemError(`Release '${ref}' not found`);
    if (matches.length > 1) throw new WorkItemError(`Release '${ref}' is ambiguous; use its release ID`);
    return matches[0]!;
  }

  async list(options: WorkReleaseListOptions = {}): Promise<WorkRelease[]> {
    const store = await this.read();
    return store.releases.filter((entry) => releasePipeline(entry, options.pipeline) && releaseStage(entry, options.stage));
  }

  async get(ref: string): Promise<WorkRelease> {
    return this.find(await this.read(), ref);
  }

  async create(input: WorkReleaseCreateInput): Promise<WorkRelease> {
    return this.serialized(async () => {
      const store = await this.read();
      const name = input.name.trim();
      const pipelineName = input.pipeline.trim();
      if (!name) throw new WorkItemError('Release name cannot be empty');
      if (!pipelineName) throw new WorkItemError('Release pipeline cannot be empty');
      if (input.scheduled === false) throw new WorkItemError('Local release creation supports scheduled pipelines only');
      if (input.targetDate !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(input.targetDate)) {
        throw new WorkItemError('Release --target-date must be YYYY-MM-DD');
      }
      if (store.releases.some((entry) => matchesRelease(entry, name) && releasePipeline(entry, pipelineName))) {
        throw new WorkItemError(`Release '${name}' already exists in pipeline '${pipelineName}'`);
      }
      let pipeline = store.pipelines.find(
        (entry) => entry.id === pipelineName || entry.name.toLowerCase() === pipelineName.toLowerCase() || entry.slug === slug(pipelineName),
      );
      if (!pipeline) {
        const id = slug(pipelineName);
        if (!id) throw new WorkItemError('Release pipeline must contain a letter or number');
        if (store.pipelines.some((entry) => entry.id === id || entry.slug === id)) {
          throw new WorkItemError(`Release pipeline '${pipelineName}' is ambiguous; use its ID`);
        }
        pipeline = { id, name: pipelineName, slug: id, stages: DEFAULT_STAGES.map((stage) => ({ ...stage })) };
        store.pipelines.push(pipeline);
      }
      const uniqueIds = new Set([...store.releases.map((entry) => entry.id), pipeline.id]);
      let number = store.releases.length + 1;
      while (uniqueIds.has(`release-${number}`)) number += 1;
      const stage = pipeline.stages.find((entry) => entry.type === 'planned');
      if (!stage) throw new WorkItemError(`Release pipeline '${pipeline.id}' has no planned stage`);
      const version = input.version?.trim();
      const release: WorkRelease = {
        id: `release-${number}`,
        name,
        ...(version ? { version } : {}),
        ...(input.targetDate ? { targetDate: input.targetDate } : {}),
        pipeline: {
          id: pipeline.id,
          name: pipeline.name,
          slug: pipeline.slug,
          type: 'scheduled',
          isProduction: false,
          rolloverIssuesOnCompletion: true,
        },
        stage: { ...stage },
      };
      if (store.releases.some((entry) =>
        entry.id.toLowerCase() === release.id.toLowerCase() ||
        entry.id.toLowerCase() === name.toLowerCase() ||
        entry.name.toLowerCase() === release.id.toLowerCase()
      )) {
        throw new WorkItemError(`Release '${name}' would collide with an existing release ID`);
      }
      store.releases.push(release);
      await this.write(store);
      return release;
    });
  }

  async resolve(refs: readonly string[]): Promise<WorkRelease[]> {
    const store = await this.read();
    return refs.map((ref) => this.find(store, ref));
  }

  private async transitionState(
    ref: string,
    stage: WorkReleaseTransitionStage,
    options: { rollover?: boolean; nextReleaseName?: string } = {},
  ): Promise<{ store: LocalReleaseStore; release: WorkRelease; successor?: WorkRelease; openStatuses: boolean }> {
    const store = await this.read();
    const release = this.find(store, ref);
    if (release.pipeline.type !== 'scheduled') {
      throw new WorkItemError(`Local release '${release.id}' cannot transition a ${release.pipeline.type} pipeline`);
    }
    if (release.stage.type === 'completed' || release.stage.type === 'canceled') {
      if (release.stage.type === stage) return { store, release, openStatuses: false };
      throw new WorkItemError(`Release '${release.id}' is already ${release.stage.type}`);
    }
    if (stage === 'started' && release.stage.type === 'started') throw new WorkItemError(`Release '${release.id}' is already started`);
    const pipeline = findPipeline(store, release.pipeline.id);
    const nextStage = pipeline.stages.find((entry) => entry.type === stage);
    const successorStage = pipeline.stages.find((entry) => entry.type === 'planned');
    if (!nextStage) throw new WorkItemError(`Release pipeline '${release.pipeline.id}' has no ${stage} stage`);
    const at = this.now().toISOString();
    release.stage = { ...nextStage };
    if (stage === 'started') release.startAt = at;
    if (stage === 'completed') {
      release.startAt ??= at;
      release.completedAt = at;
    }
    if (stage === 'canceled') release.canceledAt = at;
    let successor: WorkRelease | undefined;
    if (stage === 'completed' && (options.rollover ?? release.pipeline.rolloverIssuesOnCompletion)) {
      const suffixMatch = / \(rollover(?: (\d+))?\)$/.exec(release.name);
      const name = options.nextReleaseName?.trim() || (suffixMatch
        ? `${release.name.slice(0, suffixMatch.index)} (rollover ${Number(suffixMatch[1] ?? '1') + 1})`
        : `${release.name} (rollover)`);
      const uniqueIds = new Set(store.releases.flatMap((entry) => [entry.id, entry.name]));
      let suffix = store.releases.length + 1;
      while (uniqueIds.has(`release-${suffix}`)) suffix += 1;
      const id = `release-${suffix}`;
      if (uniqueIds.has(name)) {
        throw new WorkItemError(`Rollover release '${name}' already has an ID or name; use --next-release with a unique name`);
      }
      if (!successorStage) throw new WorkItemError(`Release pipeline '${release.pipeline.id}' has no planned stage`);
      successor = {
        ...release,
        id,
        name,
        version: undefined,
        targetDate: undefined,
        startAt: undefined,
        completedAt: undefined,
        canceledAt: undefined,
        stage: { ...successorStage },
      };
      if (store.releases.some((entry) => matchesRelease(entry, successor!.name) && entry.pipeline.id === release.pipeline.id)) {
        throw new WorkItemError(`Rollover release '${name}' already exists; use --next-release with a unique name`);
      }
      store.releases.push(successor);
    }
    return { store, release, successor, openStatuses: stage === 'completed' && successor !== undefined };
  }

  async transition(
    ref: string,
    stage: WorkReleaseTransitionStage,
    items: WorkItem[],
    saveItems: (items: WorkItem[]) => Promise<void>,
    options: { rollover?: boolean; nextReleaseName?: string } = {},
  ): Promise<WorkReleaseTransition> {
    return this.serialized(async () => {
      const { store, release, successor, openStatuses } = await this.transitionState(ref, stage, options);
      const movedIssues = successor
        ? items.filter((item) => item.releases?.some((entry) => entry.id === release.id) && item.status !== 'done' && item.status !== 'canceled').map((entry) => entry.id)
        : [];
      // Snapshot the inputs before applying successor links: even item-store
      // implementations that do not clone their caller's array can restore.
      const originalItems = items.map((item) => ({
        ...item,
        ...(item.releases ? { releases: item.releases.map((release) => ({ ...release })) } : {}),
      }));
      if (openStatuses && successor) {
        for (const item of items) {
          if (!movedIssues.includes(item.id)) continue;
          item.releases = [...(item.releases ?? []).filter((entry) => entry.id !== release.id), successor];
          item.updatedAt = this.now().toISOString();
        }
      }
      if (movedIssues.length > 0) await saveItems(items);
      try {
        await this.write(store);
      } catch (error) {
        try {
          await saveItems(originalItems);
        } catch (rollbackError) {
          throw new WorkItemError(
            `Release write failed (${String(error)}); restoring item links failed (${String(rollbackError)}).`,
          );
        }
        throw error;
      }
      return { release, ...(successor ? { rollover: successor } : {}), movedIssues };
    });
  }
}
