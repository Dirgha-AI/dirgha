/**
 * Linear Signals launch adapter.
 *
 * The hosted Signals preview groups customer feedback in Linear. Its data
 * types are not part of the public Linear API or SDK yet, so this module
 * deliberately only constructs and opens the hosted experience. It does not
 * infer a GraphQL schema, reproduce hosted data, or return synthetic Signals.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Official Signals product information and preview availability. */
export const LINEAR_SIGNALS_PRODUCT_URL = 'https://linear.app/signals';

export interface LinearSignalsLaunchInput {
  /** Linear workspace URL slug, for example `your-team`. */
  workspace?: string;
  /** An existing canonical https://linear.app URL, e.g. a workspace bookmark. */
  url?: string;
}

/** Construct a hosted launch URL; this does not assert access to a workspace. */
export function buildLinearSignalsUrl(input: LinearSignalsLaunchInput): string {
  const workspace = input.workspace?.trim();
  const suppliedUrl = input.url?.trim();
  if (workspace && suppliedUrl) {
    throw new Error('Provide either a Linear workspace or a hosted URL, not both.');
  }
  if (!workspace && !suppliedUrl) {
    throw new Error('Provide --workspace <slug> or --url <https://linear.app/...>.');
  }
  if (workspace && !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,62}[A-Za-z0-9])?$/.test(workspace)) {
    throw new Error('--workspace must be a Linear URL slug containing only letters, numbers, and interior hyphens.');
  }

  /* Any percent escapes come from the canonical URL; a slug is already safe. */
  const url = new URL(suppliedUrl ?? `https://linear.app/${workspace}/signals`);
  if (
    url.protocol !== 'https:' ||
    url.hostname !== 'linear.app' ||
    url.port ||
    url.username ||
    url.password
  ) {
    throw new Error('The hosted URL must use the canonical HTTPS linear.app origin without a port or credentials.');
  }
  return url.toString();
}

export type LinearSignalsUrlOpener = (url: string) => Promise<void>;

/** Open only a previously validated canonical Linear URL, without a shell. */
export function createLinearSignalsUrlOpener(
  platform: NodeJS.Platform = process.platform,
  launch: (file: string, args: string[]) => Promise<unknown> = async (file, args) => {
    await execFileAsync(file, args, { shell: false, windowsHide: true });
  },
): LinearSignalsUrlOpener {
  return async (url) => {
    /* This check remains here even if the caller bypasses the CLI. */
    const target = buildLinearSignalsUrl({ url });
    if (platform === 'win32') await launch('rundll32.exe', ['url.dll,FileProtocolHandler', target]);
    else if (platform === 'darwin') await launch('open', [target]);
    else await launch('xdg-open', [target]);
  };
}
