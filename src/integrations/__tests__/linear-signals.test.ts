import { describe, expect, it, vi } from 'vitest';
import {
  LINEAR_SIGNALS_PRODUCT_URL,
  buildLinearSignalsUrl,
  createLinearSignalsUrlOpener,
} from '../linear-signals.js';

describe('Linear Signals launch adapter (A12 Refer)', () => {
  it('constructs the native Signals preview URL from a workspace slug', () => {
    expect(buildLinearSignalsUrl({ workspace: 'acme' })).toBe('https://linear.app/acme/signals');
    expect(buildLinearSignalsUrl({ workspace: 'acme-42' })).toBe('https://linear.app/acme-42/signals');
  });

  it('accepts an existing canonical hosted URL, including a preview deep link', () => {
    expect(
      buildLinearSignalsUrl({
        url: 'https://linear.app/acme/signals?view=customers&filter=open',
      }),
    ).toBe('https://linear.app/acme/signals?view=customers&filter=open');
    expect(LINEAR_SIGNALS_PRODUCT_URL).toBe('https://linear.app/signals');
  });

  it('rejects contradictory or missing launch inputs without network access', () => {
    expect(() => buildLinearSignalsUrl({})).toThrow('Provide --workspace');
    expect(() =>
      buildLinearSignalsUrl({
        workspace: 'acme',
        url: 'https://linear.app/acme/signals',
      }),
    ).toThrow('not both');
  });

  it.each(['../secret', 'acme/signals', '-acme', 'acme-', 'acme_workspace', 'a'.repeat(65)])(
    'rejects unsafe workspace slug %j',
    (workspace) => {
      expect(() => buildLinearSignalsUrl({ workspace })).toThrow('Linear URL slug');
    },
  );

  it.each([
    'http://linear.app/acme/signals',
    'https://not-linear.app/acme/signals',
    'file:///etc/passwd',
    'https://linear.app.evil.test/acme/signals',
    'https://user:password@linear.app/acme/signals',
    'https://linear.app:444/acme/signals',
  ])('rejects non-canonical URL %j', (url) => {
    expect(() => buildLinearSignalsUrl({ url })).toThrow('canonical HTTPS linear.app origin');
  });

  it('keeps an explicit standard HTTPS port canonical', () => {
    expect(buildLinearSignalsUrl({ url: 'https://linear.app:443/acme/signals' })).toBe(
      'https://linear.app/acme/signals',
    );
  });

  it('opens the native browser with an argument array on each supported platform', async () => {
    const launch = vi.fn(async () => {});
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      await createLinearSignalsUrlOpener(platform, launch)('https://linear.app/acme/signals');
    }
    expect(launch.mock.calls).toEqual([
      ['xdg-open', ['https://linear.app/acme/signals']],
      ['open', ['https://linear.app/acme/signals']],
      ['rundll32.exe', ['url.dll,FileProtocolHandler', 'https://linear.app/acme/signals']],
    ]);
  });

  it('revalidates the target before handing it to the operating system', async () => {
    const launch = vi.fn(async () => {});
    await expect(createLinearSignalsUrlOpener('linux', launch)('https://evil.test/signals')).rejects.toThrow(
      'canonical HTTPS linear.app origin',
    );
    expect(launch).not.toHaveBeenCalled();
  });
});
