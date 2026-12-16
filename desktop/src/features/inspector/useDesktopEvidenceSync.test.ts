import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  ControlPlaneClient,
  type ControlPlaneTarget,
} from "../controlplane/controlPlaneClient";
import {
  loadConnection,
  type ControlPlaneConnection,
} from "../controlplane/controlPlaneConnection";
import {
  DESKTOP_SCREENSHOT_MAX_BYTES,
  resolveScreenshotDataUrl,
  useDesktopEvidenceSync,
} from "./useDesktopEvidenceSync";

vi.mock("../controlplane/controlPlaneConnection", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../controlplane/controlPlaneConnection")>();
  return {
    ...original,
    loadConnection: vi.fn(),
    connectionUsable: vi.fn(original.connectionUsable),
  };
});

const loadConnectionMock = vi.mocked(loadConnection);

const CONNECTION: ControlPlaneConnection = {
  baseUrl: "http://127.0.0.1:4100",
  authMode: "token",
  token: "drg_live_t",
  workspaceId: "wsp_saved",
};

const DISCONNECTED: ControlPlaneConnection = {
  baseUrl: "http://127.0.0.1:4100",
  authMode: "token",
  token: "",
  workspaceId: null,
};

function json(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function ingestItem(payload: Record<string, unknown>) {
  return {
    id: "dev_abc",
    workspaceId: "wsp_saved",
    threadId: "thread-1",
    kind: "checkpoint",
    payload,
    createdAt: "2026-12-16T10:00:00.000Z",
  };
}

describe("ControlPlaneClient.ingestDesktopEvidence", () => {
  it("posts workspaceId, threadId, kind and payload verbatim and returns the item", async () => {
    const target: ControlPlaneTarget = {
      baseUrl: "http://127.0.0.1:4100",
      authMode: "token",
      token: "drg_live_t",
    };
    const fetchImpl = vi.fn(async () =>
      json(201, { item: ingestItem({ note: "head" }) }),
    );
    const client = new ControlPlaneClient(
      target,
      fetchImpl as unknown as typeof fetch,
    );
    const payload = { note: "head" };
    const item = await client.ingestDesktopEvidence({
      workspaceId: "wsp_saved",
      threadId: "thread-1",
      kind: "checkpoint",
      payload,
    });
    expect(item.id).toBe("dev_abc");
    expect(item.payload).toEqual(payload);
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("http://127.0.0.1:4100/api/v1/desktop/evidence/ingest");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({
      workspaceId: "wsp_saved",
      threadId: "thread-1",
      kind: "checkpoint",
      payload,
    });
  });
});

describe("useDesktopEvidenceSync", () => {
  const fetchMock = vi.fn();

  afterEach(() => {
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  function routeFetch(
    handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
  ) {
    fetchMock.mockImplementation(
      async (url: unknown, init?: unknown) =>
        handler(String(url), init as RequestInit),
    );
    vi.stubGlobal("fetch", fetchMock);
  }

  it("syncs to the saved workspace without asking for identity", async () => {
    loadConnectionMock.mockReturnValue(CONNECTION);
    routeFetch((url) => {
      if (url.endsWith("/api/v1/desktop/evidence/ingest")) {
        return json(201, { item: ingestItem({ note: "head" }) });
      }
      return json(404, { error: { message: "nope" } });
    });
    const { result } = renderHook(() => useDesktopEvidenceSync());
    expect(result.current.usable).toBe(true);

    let synced: unknown = null;
    await act(async () => {
      synced = await result.current.sync("checkpoint", "thread-1", {
        note: "head",
      });
    });

    expect(synced).toMatchObject({ id: "dev_abc" });
    expect(result.current.phase).toBe("done");
    expect(result.current.error).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toContain(
      "/api/v1/desktop/evidence/ingest",
    );
  });

  it("falls back to the first identity workspace when none is saved", async () => {
    loadConnectionMock.mockReturnValue({ ...CONNECTION, workspaceId: null });
    const urls: string[] = [];
    routeFetch((url, init) => {
      urls.push(url);
      if (url.endsWith("/api/v1/auth/me")) {
        return json(200, {
          user: { id: "u1", email: "a@b.c", name: "A" },
          workspaces: [{ id: "wsp_first", name: "First", slug: "first" }],
        });
      }
      if (url.endsWith("/api/v1/desktop/evidence/ingest")) {
        return json(201, {
          item: { ...ingestItem({ note: "head" }), workspaceId: "wsp_first" },
        });
      }
      return json(404, { error: { message: "nope" } });
    });
    const { result } = renderHook(() => useDesktopEvidenceSync());

    await act(async () => {
      await result.current.sync("checkpoint", "thread-1", { note: "head" });
    });

    expect(result.current.phase).toBe("done");
    const ingestInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
    expect(JSON.parse(String(ingestInit.body))).toMatchObject({
      workspaceId: "wsp_first",
    });
    expect(urls[0]).toContain("/api/v1/auth/me");
  });

  it("reports a missing connection instead of posting", async () => {
    loadConnectionMock.mockReturnValue(DISCONNECTED);
    routeFetch(() => json(200, {}));
    const { result } = renderHook(() => useDesktopEvidenceSync());
    expect(result.current.usable).toBe(false);

    let synced: unknown = "unset";
    await act(async () => {
      synced = await result.current.sync("checkpoint", "thread-1", {});
    });

    expect(synced).toBeNull();
    expect(result.current.phase).toBe("error");
    expect(result.current.error).toMatch(/not connected/i);
    expect(fetchMock).not.toHaveBeenCalled();

    await act(async () => result.current.reset());
    expect(result.current.phase).toBe("idle");
    expect(result.current.error).toBeNull();
  });

  it("does not start a second POST while one is in flight", async () => {
    loadConnectionMock.mockReturnValue(CONNECTION);
    let releaseIngest: ((response: Response) => void) | null = null;
    routeFetch(
      () =>
        new Promise<Response>((resolve) => {
          releaseIngest = resolve;
        }),
    );
    const { result } = renderHook(() => useDesktopEvidenceSync());

    const first = result.current.sync("checkpoint", "thread-1", { note: "x" });
    const second = result.current.sync("checkpoint", "thread-1", { note: "y" });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      releaseIngest?.(json(201, { item: ingestItem({ note: "x" }) }));
      await first;
      await second;
    });

    expect(result.current.phase).toBe("done");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("surfaces a server error and clears state on reset", async () => {
    loadConnectionMock.mockReturnValue(CONNECTION);
    routeFetch(() =>
      json(403, {
        error: { code: "forbidden", message: "Approver role required" },
      }),
    );
    const { result } = renderHook(() => useDesktopEvidenceSync());

    let synced: unknown = "unset";
    await act(async () => {
      synced = await result.current.sync("browser-proof", "sess-1", {});
    });

    expect(synced).toBeNull();
    expect(result.current.phase).toBe("error");
    expect(result.current.error).toMatch(/approver role required/i);

    await act(async () => result.current.reset());
    expect(result.current.phase).toBe("idle");
    expect(result.current.error).toBeNull();
  });
});

describe("resolveScreenshotDataUrl", () => {
  it("builds a data URL for a screenshot that fits", () => {
    expect(resolveScreenshotDataUrl("aGVsbG8=", "image/png")).toEqual({
      screenshotDataUrl: "data:image/png;base64,aGVsbG8=",
      screenshotOmitted: false,
    });
  });

  it("omits a screenshot that would exceed the evidence limit", () => {
    const huge = "A".repeat(DESKTOP_SCREENSHOT_MAX_BYTES);
    expect(resolveScreenshotDataUrl(huge, "image/png")).toEqual({
      screenshotDataUrl: null,
      screenshotOmitted: true,
    });
  });

  it("is a no-op without a screenshot", () => {
    expect(resolveScreenshotDataUrl(null, "image/png")).toEqual({
      screenshotDataUrl: null,
      screenshotOmitted: false,
    });
  });
});
