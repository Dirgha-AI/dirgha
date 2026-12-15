// Licensed under the Apache License, Version 2.0.
/**
 * Persistence boundary for trajectory records.
 *
 * {@link writeTrajectoriesJsonl} is the only sanctioned way to put a
 * trajectory on disk: every record passes through {@link redactValue} before
 * it is serialized, so a secret that reached a tool output, an error message
 * or a nested tool input never lands in the artifact (SEC-01).
 * {@link readTrajectoriesJsonl} treats the file as untrusted input and
 * validates every line with {@link parseTrajectory}.
 */

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { redactValue, type RedactionOptions } from './redact.js';
import { parseTrajectory, TrajectoryError, type TrajectoryRecord } from './trajectory.js';

/**
 * Write records as JSON Lines, redacting every record first. The file is
 * overwritten; parent directories are created when missing.
 */
export async function writeTrajectoriesJsonl(
  path: string,
  records: TrajectoryRecord[],
  opts?: RedactionOptions,
): Promise<void> {
  const lines = records.map((record) => JSON.stringify(redactValue(record, opts)));
  const content = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content, 'utf8');
}

/**
 * Read JSON Lines records, skipping blank lines. Invalid JSON or an invalid
 * trajectory throws {@link TrajectoryError} naming the 1-based line.
 */
export async function readTrajectoriesJsonl(path: string): Promise<TrajectoryRecord[]> {
  const text = await readFile(path, 'utf8');
  const records: TrajectoryRecord[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    if (line.length === 0) continue;
    const lineNumber = index + 1;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new TrajectoryError(`line ${lineNumber}: invalid JSON`);
    }
    try {
      records.push(parseTrajectory(raw));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new TrajectoryError(`line ${lineNumber}: ${message}`);
    }
  }
  return records;
}
