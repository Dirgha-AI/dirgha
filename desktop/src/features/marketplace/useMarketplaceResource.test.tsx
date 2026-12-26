import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { useMarketplaceResource } from "./useMarketplaceResource";

describe("useMarketplaceResource", () => {
  it("loads data and reports ready", async () => {
    const loader = vi.fn(async () => ({ value: 1 }));
    const { result } = renderHook(() => useMarketplaceResource("key", loader));
    expect(result.current.phase).toBe("loading");
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    expect(result.current.data).toEqual({ value: 1 });
    expect(result.current.stale).toBe(false);
  });

  it("keeps the last good answer as stale when a refresh fails", async () => {
    let fail = false;
    const loader = vi.fn(async () => {
      if (fail) {
        throw { code: "RPC_ERROR", data: { code: "MARKETPLACE_UNREACHABLE", retryable: true } };
      }
      return { value: 1 };
    });
    const { result } = renderHook(() => useMarketplaceResource("key", loader));
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    fail = true;
    act(() => result.current.reload());
    await waitFor(() => expect(result.current.phase).toBe("offline"));
    expect(result.current.data).toEqual({ value: 1 });
    expect(result.current.stale).toBe(true);
    expect(result.current.error?.kind).toBe("unreachable");
  });

  it("drops the previous answer when the request key changes", async () => {
    const loader = vi.fn(async () => ({ value: 1 }));
    const { result, rerender } = renderHook(
      ({ key }) => useMarketplaceResource(key, loader),
      { initialProps: { key: "a" } },
    );
    await waitFor(() => expect(result.current.phase).toBe("ready"));
    rerender({ key: "b" });
    expect(result.current.phase).toBe("loading");
    expect(result.current.data).toBeNull();
    await waitFor(() => expect(result.current.phase).toBe("ready"));
  });

  it("stays idle without a key", () => {
    const { result } = renderHook(() => useMarketplaceResource(null, async () => 1));
    expect(result.current.phase).toBe("idle");
    expect(result.current.data).toBeNull();
  });
});
