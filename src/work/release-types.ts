/**
 * work/release-types.ts — tracker-neutral release-pipeline links.
 *
 * Releases and stages are source-defined, not passed through as opaque JSON.
 * Local scheduled releases can roll open items forward; Linear delegates
 * server-side lifecycle and query semantics to Linear's release API.
 *
 * Licensed under the Apache License, Version 2.0.
 */

export interface WorkReleaseStage {
  id: string;
  name: string;
  type: string;
  position: number;
  frozen: boolean;
}

export interface WorkReleasePipeline {
  id: string;
  name: string;
  slug?: string;
  /** Linear's continuous/scheduled pipeline type. Local creation is scheduled. */
  type: string;
  isProduction: boolean;
  rolloverIssuesOnCompletion: boolean;
  url?: string;
}

export interface WorkRelease {
  id: string;
  name: string;
  version?: string;
  url?: string;
  targetDate?: string;
  startAt?: string;
  completedAt?: string;
  canceledAt?: string;
  pipeline: WorkReleasePipeline;
  stage: WorkReleaseStage;
}

export interface WorkReleaseCreateInput {
  name: string;
  pipeline: string;
  version?: string;
  targetDate?: string;
  /** Linear-only create lifecycle transitions are not emulated by Dirgha. */
  scheduled?: boolean;
}

export interface WorkReleaseTransition {
  release: WorkRelease;
  rollover?: WorkRelease;
  movedIssues: string[];
}

export interface WorkReleaseListOptions {
  pipeline?: string;
  stage?: string;
}

export type WorkReleaseTransitionStage = 'started' | 'completed' | 'canceled';

function normalized(value: string | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

export function releaseStage(release: WorkRelease, stage: string | undefined): boolean {
  if (!stage) return true;
  const wanted = normalized(stage);
  return [release.stage.id, release.stage.name, release.stage.type].some((candidate) => normalized(candidate) === wanted);
}

export function releasePipeline(release: WorkRelease, pipeline: string | undefined): boolean {
  if (!pipeline) return true;
  const wanted = normalized(pipeline);
  return [release.pipeline.id, release.pipeline.name, release.pipeline.slug, release.pipeline.url].some(
    (candidate) => normalized(candidate) === wanted,
  );
}

export function releaseRef(release: WorkRelease, ref: string): boolean {
  const wanted = normalized(ref);
  const qualifiedNames = [release.version, release.name].flatMap((name) =>
    name
      ? [release.pipeline.id, release.pipeline.name, release.pipeline.slug]
          .filter((pipeline): pipeline is string => Boolean(pipeline))
          .map((pipeline) => `${pipeline}/${name}`)
      : [],
  );
  return wanted.length > 0 && [release.id, release.url, ...qualifiedNames].some((candidate) => normalized(candidate) === wanted);
}

export function parseReleaseRefs(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

export function matchesRelease(release: WorkRelease, ref: string): boolean {
  return parseReleaseRefs(ref).some((entry) => releaseRef(release, entry) || [release.name, release.version].some((name) => normalized(name) === normalized(entry)));
}

/** Advance a GraphQL connection, failing instead of silently truncating. */
export function nextPageCursor(
  pageInfo: { hasNextPage: boolean; endCursor?: string | null } | undefined,
  seen: Set<string>,
  description: string,
): string | null {
  if (!pageInfo?.hasNextPage) return null;
  const cursor = pageInfo.endCursor?.trim();
  if (!cursor) throw new Error(`${description} has a next page but no next-page cursor.`);
  if (seen.has(cursor)) throw new Error(`${description} returned a repeated pagination cursor.`);
  seen.add(cursor);
  return cursor;
}
