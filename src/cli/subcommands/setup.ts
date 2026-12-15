/**
 * `dirgha setup` — three-step provider/auth/model wizard.
 *
 * Thin shim that delegates to the canonical implementation in
 * `cli/flows/wizard.ts`. Kept here so other modules that import
 * `setupSubcommand` or `runSetup` from `./setup.js` continue to work.
 *
 * Flag:
 *   --features    Install optional native features (better-sqlite3, qmd)
 *                 instead of running the provider wizard.
 */

import { stdout } from 'node:process';
import { runWizard } from '../flows/wizard.js';
import type { Subcommand } from './index.js';

export async function runSetup(argv: string[]): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    stdout.write('usage: dirgha setup [--features]\n  Three-step provider · auth · model wizard (--features installs optional native features)\n');
    return 0;
  }
  if (argv.includes('--features')) {
    const { runFeatureSetup } = await import('./feature-setup.js');
    return runFeatureSetup(argv);
  }
  return runWizard(argv);
}

export const setupSubcommand: Subcommand = {
  name: 'setup',
  description: 'Three-step provider · auth · model wizard',
  async run(argv) { return runSetup(argv); },
};
