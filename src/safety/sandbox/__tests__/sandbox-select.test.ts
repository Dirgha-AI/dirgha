/**
 * Unit tests for the OS-sandbox selector (src/safety/sandbox/select.ts).
 *
 * selectSandbox() is platform-independent decision logic and the highest-
 * value target in src/safety/sandbox: it decides which containment adapter
 * every sandboxed tool call gets. The security property under test:
 *
 *   FAIL CLOSED — when no real adapter is usable for the current platform,
 *   the selector must return an adapter honestly labeled platform "noop"
 *   (never a real adapter that will silently pass commands through, and
 *   never a mislabeled one). The "noop" label is the only signal
 *   src/tools/shell.ts strict mode keys on to refuse execution:
 *
 *     sandboxReady = sandbox !== null && sandbox.platform !== "noop"
 *                    && await sandbox.available()
 *
 * A selector that lied here would silently disable that check.
 *
 * NOTE ON BEHAVIOR: after auto-detection, when nothing is usable the selector
 * returns the noop adapter rather than throwing — the fail-closed action for
 * that path lives in callers that check `platform === "noop"` (shell.ts does).
 * It DOES refuse, though, for configuration errors: an unrecognised
 * DIRGHA_SANDBOX value, and an explicit `landlock` whose adapter is
 * unavailable. Both are pinned below.
 *
 * Everything OS-facing is mocked: os.platform() drives selection and
 * fs.accessSync drives availability probes (bwrap / sandbox-exec). The
 * tests pass on any host OS with no sandbox binaries installed — the
 * suite runs on a Windows machine.
 *
 * Colocated under src/safety/sandbox/__tests__/ (T-258) so a coverage run
 * scoped to src/safety/sandbox actually executes these tests — from the
 * old src/safety/__tests__/ location that scoped run matched no test files
 * and reported the sandbox at 0%, masking it behind the safety aggregate.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { accessSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { platform as osPlatform } from "node:os";
import { selectSandbox } from "../select.js";
import { BwrapSandbox } from "../bwrap.js";
import { LandlockSandbox } from "../landlock.js";
import { NoopSandbox } from "../noop.js";
import { SeatbeltSandbox } from "../seatbelt.js";
import { WindowsSandbox } from "../windows.js";

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, platform: vi.fn(actual.platform) };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, accessSync: vi.fn(actual.accessSync) };
});

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn() };
});

const accessMock = vi.mocked(accessSync);
const spawnSyncMock = vi.mocked(spawnSync);
const osPlatformMock = vi.mocked(osPlatform);

const BWRAP = "/usr/bin/bwrap";
const SANDBOX_EXEC = "/usr/bin/sandbox-exec";

/**
 * Deterministic availability probe: only the listed paths "exist" and are
 * executable. Every other path throws ENOENT, exactly like a host without
 * the binary — so availability never depends on the machine running CI.
 */
function stubAvailable(paths: readonly string[]): void {
  accessMock.mockImplementation(((path: string) => {
    if (paths.includes(path)) return;
    const err = new Error(
      `ENOENT: no such file or directory, access '${path}'`,
    ) as NodeJS.ErrnoException;
    err.code = "ENOENT";
    throw err;
  }) as unknown as typeof accessSync);
}

let originalSandboxEnv: string | undefined;

beforeEach(() => {
  originalSandboxEnv = process.env.DIRGHA_SANDBOX;
  // Baseline: no override, nothing installed, a Linux host. Every test
  // overrides explicitly what it needs.
  delete process.env.DIRGHA_SANDBOX;
  spawnSyncMock.mockReset();
  spawnSyncMock.mockReturnValue({ status: 0, stdout: "", stderr: "" } as never);
  stubAvailable([]);
  accessMock.mockClear();
  osPlatformMock.mockReset();
  osPlatformMock.mockReturnValue("linux");
});

afterEach(() => {
  if (originalSandboxEnv === undefined) delete process.env.DIRGHA_SANDBOX;
  else process.env.DIRGHA_SANDBOX = originalSandboxEnv;
});

describe("selectSandbox — explicit overrides (DIRGHA_SANDBOX)", () => {
  it("returns the noop adapter for an explicit 'noop' override", async () => {
    const sb = await selectSandbox("noop");
    expect(sb).toBeInstanceOf(NoopSandbox);
    expect(sb.platform).toBe("noop");
  });

  it("returns the seatbelt adapter for 'seatbelt' WITHOUT probing availability", async () => {
    // Overrides bypass the availability check entirely — the adapter is
    // returned even on a machine without sandbox-exec. Exec then fails
    // at spawn time (fail-closed by ENOENT, not by a check). Pinned so a
    // future "override must verify availability" change is deliberate.
    const sb = await selectSandbox("seatbelt");
    expect(sb).toBeInstanceOf(SeatbeltSandbox);
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("refuses an explicit 'landlock' override when the adapter is unavailable", async () => {
    // LandlockSandbox.available() is false in v1 (the native helper has not
    // shipped). The override used to return the adapter anyway, so the operator
    // learned it could not contain only at run time. The selector now verifies
    // availability and fails closed up front.
    await expect(selectSandbox("landlock")).rejects.toThrow(/LandlockSandbox is not available/);
    // available() is a hard-coded false; the probe never touches the filesystem.
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("returns the landlock adapter for an explicit 'landlock' override when it reports available", async () => {
    // LandlockSandbox.available() is hard-coded false in v1, so this branch
    // (select.ts: `return landlock`) is unreachable without stubbing the
    // probe. Stub it true to pin that an available landlock IS returned —
    // the fail-closed check above must not become a blanket refusal.
    const spy = vi
      .spyOn(LandlockSandbox.prototype, "available")
      .mockResolvedValue(true);
    try {
      const sb = await selectSandbox("landlock");
      expect(sb).toBeInstanceOf(LandlockSandbox);
      expect(sb.platform).toBe("linux");
    } finally {
      spy.mockRestore();
    }
  });

  it("trims surrounding whitespace from the override name", async () => {
    const sb = await selectSandbox("  bwrap  ");
    expect(sb).toBeInstanceOf(BwrapSandbox);
  });

  it("a whitespace-only override falls through to platform detection", async () => {
    stubAvailable([BWRAP]);
    const sb = await selectSandbox("   ");
    expect(sb).toBeInstanceOf(BwrapSandbox);
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("an uppercase override is unknown, not normalised — case is significant", async () => {
    await expect(selectSandbox("BWRAP")).rejects.toThrow(/Unknown sandbox "BWRAP"/);
  });

  it("returns the bwrap adapter for 'bwrap' WITHOUT probing availability", async () => {
    const sb = await selectSandbox("bwrap");
    expect(sb).toBeInstanceOf(BwrapSandbox);
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("returns the windows adapter for 'windows' regardless of the probed platform", async () => {
    osPlatformMock.mockReturnValue("darwin");
    const sb = await selectSandbox("windows");
    expect(sb).toBeInstanceOf(WindowsSandbox);
    expect(accessMock).not.toHaveBeenCalled();
  });

  it("refuses an unrecognized override instead of ignoring it", async () => {
    // 'chroot' is not an adapter name. This used to be ignored and fall through
    // to auto-detection - and on a host where nothing is usable, to noop - so a
    // typo in DIRGHA_SANDBOX silently produced no containment at all.
    stubAvailable([BWRAP]);
    await expect(selectSandbox("chroot")).rejects.toThrow(/Unknown sandbox "chroot"/);
  });

  it("refuses a misspelled override even when nothing else is available", async () => {
    await expect(selectSandbox("seatblet")).rejects.toThrow(/Unknown sandbox "seatblet"/); // typo for 'seatbelt'
  });

  it("reads the DIRGHA_SANDBOX environment variable when no override is passed", async () => {
    process.env.DIRGHA_SANDBOX = "bwrap";
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(BwrapSandbox);
  });

  it("an explicit override argument wins over the environment variable", async () => {
    process.env.DIRGHA_SANDBOX = "noop";
    const sb = await selectSandbox("bwrap");
    expect(sb).toBeInstanceOf(BwrapSandbox);
  });

  it("an empty-string DIRGHA_SANDBOX falls through to platform detection", async () => {
    // '' is not nullish, so `override ?? env` keeps it, no name matches,
    // and auto-detection runs. Pinned so a future stricter parse
    // (treat '' as unset, or reject unknown names) is deliberate.
    process.env.DIRGHA_SANDBOX = "";
    stubAvailable([BWRAP]);
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(BwrapSandbox);
  });
});

describe("selectSandbox — platform auto-detection", () => {
  it("darwin with sandbox-exec installed picks the seatbelt adapter", async () => {
    osPlatformMock.mockReturnValue("darwin");
    stubAvailable([SANDBOX_EXEC]);
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(SeatbeltSandbox);
    expect(sb.platform).toBe("macos");
    expect(accessMock).toHaveBeenCalledWith(SANDBOX_EXEC, expect.any(Number));
  });

  it("darwin without sandbox-exec surfaces noop — never a seatbelt adapter that cannot work", async () => {
    osPlatformMock.mockReturnValue("darwin");
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(NoopSandbox);
    expect(sb.platform).toBe("noop");
    // The probe happened and honestly answered "missing".
    expect(accessMock).toHaveBeenCalledWith(SANDBOX_EXEC, expect.any(Number));
  });

  it("linux with bwrap installed picks bwrap; landlock v1 is never auto-selected", async () => {
    // LandlockSandbox.available() is hard-coded false in v1 (the native
    // helper is not shipped), so auto-detection must skip straight to
    // bwrap when it exists.
    osPlatformMock.mockReturnValue("linux");
    stubAvailable([BWRAP]);
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(BwrapSandbox);
    expect(sb).not.toBeInstanceOf(LandlockSandbox);
    expect(sb.platform).toBe("linux-bwrap");
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("linux without bwrap surfaces noop — never landlock, never bwrap", async () => {
    osPlatformMock.mockReturnValue("linux");
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(NoopSandbox);
    expect(sb).not.toBeInstanceOf(LandlockSandbox);
    expect(sb).not.toBeInstanceOf(BwrapSandbox);
    expect(sb.platform).toBe("noop");
    // bwrap was probed and answered "missing".
    expect(accessMock).toHaveBeenCalledWith(BWRAP, expect.any(Number));
  });

  it("linux picks landlock when it reports available, without probing for bwrap", async () => {
    // LandlockSandbox.available() is hard-coded false in v1, so the
    // auto-detection branch that returns it is unreachable without
    // stubbing the probe. Stub it true to pin the preference order:
    // landlock first, bwrap only as the fallback.
    const spy = vi
      .spyOn(LandlockSandbox.prototype, "available")
      .mockResolvedValue(true);
    try {
      osPlatformMock.mockReturnValue("linux");
      const sb = await selectSandbox();
      expect(sb).toBeInstanceOf(LandlockSandbox);
      expect(sb.platform).toBe("linux");
    } finally {
      spy.mockRestore();
    }
  });

  it("win32 returns the Windows adapter unconditionally, with no availability probe", async () => {
    osPlatformMock.mockReturnValue("win32");
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(WindowsSandbox);
    expect(sb.platform).toBe("windows");
    expect(accessMock).not.toHaveBeenCalled();
    // The selector still returns the adapter on win32 so telemetry can report what
    // was detected, but it no longer reports itself available and its exec()
    // refuses. shell.ts's strict gate turns on available(), so strict mode now
    // REFUSES on Windows rather than running uncontained under a banner claiming
    // otherwise. See sandbox-adapters.test.ts, "WindowsSandbox".
  });

  it.each(["freebsd", "openbsd", "sunos", "aix", "android"])(
    "unsupported platform %s surfaces noop",
    async (current) => {
      osPlatformMock.mockReturnValue(current as NodeJS.Platform);
      const sb = await selectSandbox();
      expect(sb).toBeInstanceOf(NoopSandbox);
      expect(sb.platform).toBe("noop");
    },
  );
});

describe("selectSandbox — the fail-closed contract", () => {
  it("whenever no adapter is usable, the answer is an adapter honestly labeled 'noop'", async () => {
    // The core security property: a host with nothing usable must never
    // receive an adapter that claims to contain but does not. It receives
    // noop — the exact label strict mode refuses to run under.
    for (const current of ["darwin", "linux", "freebsd"] as const) {
      osPlatformMock.mockReturnValue(current);
      const sb = await selectSandbox();
      expect(sb, `platform=${current}`).toBeInstanceOf(NoopSandbox);
      expect(sb.platform, `platform=${current}`).toBe("noop");
    }
  });

  it("the noop adapter reports available()=true — the platform label is its ONLY discriminator", async () => {
    // NoopSandbox claims to be available. Any caller that checks
    // available() but forgets the platform label would treat noop as a
    // working sandbox. shell.ts checks both; this pins why both matter.
    osPlatformMock.mockReturnValue("linux");
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(NoopSandbox);
    await expect(sb.available()).resolves.toBe(true);
  });

  it("what the noop fallback actually guarantees: nothing about isolation, everything labeled", async () => {
    // NoopSandbox is only ever safe when the caller explicitly accepted
    // running without a sandbox — via DIRGHA_SANDBOX=noop, or shell.ts's
    // sandboxMode "off" path. Its guarantees are:
    // honest 'noop' platform labeling, verbatim command execution, and
    // timeout/abort kills (pinned in sandbox-adapters.test.ts). It
    // guarantees ZERO isolation; strict mode refuses it.
    osPlatformMock.mockReturnValue("linux");
    const sb = await selectSandbox();
    expect(sb).toBeInstanceOf(NoopSandbox);
    expect(sb.platform).toBe("noop");
    expect(typeof sb.exec).toBe("function");
  });
});
