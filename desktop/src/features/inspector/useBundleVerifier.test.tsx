import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { TraceVerification } from "../controlplane/controlPlaneContract";
import {
  ControlPlaneError,
  type ControlPlaneClient,
} from "../controlplane/controlPlaneClient";
import { useBundleVerifier } from "./useBundleVerifier";

const VERIFIED: TraceVerification = {
  valid: true,
  chainValid: true,
  signatureValid: true,
  checkedCount: 1,
};

function document(): Record<string, unknown> {
  return {
    schemaVersion: "dirgha.lokahi-trace.v1",
    entries: [{ verdict: "ALLOW", reason: "original" }],
    entryCount: 1,
  };
}

function clientWith(verify: (...args: unknown[]) => unknown): ControlPlaneClient {
  return { verify } as unknown as ControlPlaneClient;
}

describe("useBundleVerifier", () => {
  it("verifies the pasted document in the chosen workspace with the bundle's key", async () => {
    const verify = vi.fn(async () => VERIFIED);
    const { result } = renderHook(() =>
      useBundleVerifier({
        client: clientWith(verify),
        workspaceId: "workspace-1",
      }),
    );
    expect(result.current.configured).toBe(true);

    await act(async () => {
      await result.current.verify(document(), "-----BEGIN PUBLIC KEY-----");
    });

    expect(verify).toHaveBeenCalledWith(
      expect.objectContaining({ schemaVersion: "dirgha.lokahi-trace.v1" }),
      { workspaceId: "workspace-1", publicKeyPem: "-----BEGIN PUBLIC KEY-----" },
    );
    expect(result.current.result).toEqual(VERIFIED);
    expect(result.current.error).toBeNull();
  });

  it("keeps the workspace and key out of the request when it has neither", async () => {
    const verify = vi.fn(async () => VERIFIED);
    const { result } = renderHook(() =>
      useBundleVerifier({ client: clientWith(verify), workspaceId: null }),
    );

    await act(async () => {
      await result.current.verify(document(), "  ");
    });

    expect(verify).toHaveBeenCalledWith(expect.anything(), {});
  });

  it("verifies a mutated copy and says which field was changed", async () => {
    const verify = vi.fn(async (..._args: unknown[]) => ({
      ...VERIFIED,
      valid: false,
      chainValid: false,
      checkedCount: 1,
      failedIndex: 0,
      reason: "chain_broken_at_entry_1",
    }));
    const { result } = renderHook(() =>
      useBundleVerifier({ client: clientWith(verify), workspaceId: "w" }),
    );

    await act(async () => {
      await result.current.verifyTampered(document(), "");
    });

    const sent = verify.mock.calls[0]?.[0] as {
      entries: Array<{ reason: string }>;
    };
    expect(sent.entries[0]?.reason).toContain("altered after signing");
    expect(result.current.tampered?.field).toBe("reason");
    expect(result.current.tampered?.before).toBe("original");
    expect(result.current.result?.valid).toBe(false);
  });

  it("says why it cannot tamper instead of doing nothing", async () => {
    const verify = vi.fn(async () => VERIFIED);
    const { result } = renderHook(() =>
      useBundleVerifier({ client: clientWith(verify), workspaceId: "w" }),
    );

    await act(async () => {
      // A wrapped record with no entries at all: valid JSON, nothing to alter.
      await result.current.verifyTampered({ document: { verdict: "ALLOW" } }, "");
    });

    expect(verify).not.toHaveBeenCalled();
    expect(result.current.running).toBe(false);
    expect(result.current.tampered).toBeNull();
    expect(result.current.error?.message).toContain("no trace entry to alter");
  });

  it("keeps the control plane's own error kind", async () => {
    const verify = vi.fn(async () => {
      throw new ControlPlaneError("unauthorized", "The credential was rejected (401).", 401);
    });
    const { result } = renderHook(() =>
      useBundleVerifier({ client: clientWith(verify), workspaceId: "w" }),
    );

    await act(async () => {
      await result.current.verify(document(), "");
    });

    expect(result.current.error?.kind).toBe("unauthorized");
    expect(result.current.result).toBeNull();
  });

  it("says it is not configured instead of pretending to verify", async () => {
    const { result } = renderHook(() =>
      useBundleVerifier({ client: null, workspaceId: null }),
    );
    expect(result.current.configured).toBe(false);

    await act(async () => {
      await result.current.verify(document(), "");
    });
    expect(result.current.running).toBe(false);
    expect(result.current.result).toBeNull();
  });

  it("drops the last answer when the pasted text changes", async () => {
    const verify = vi.fn(async () => VERIFIED);
    const { result } = renderHook(() =>
      useBundleVerifier({ client: clientWith(verify), workspaceId: "w" }),
    );

    await act(async () => {
      await result.current.verify(document(), "");
    });
    expect(result.current.result).not.toBeNull();

    act(() => result.current.reset());
    await waitFor(() => expect(result.current.result).toBeNull());
  });
});
