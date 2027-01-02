import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { __resetEscapeLayersForTests } from "../../app/escapeLayer";
import type { Item, Project, Thread, Turn } from "../../generated/app-server";
import { HandoffDialog } from "./HandoffDialog";
import {
  HANDOFF_FORMAT,
  HANDOFF_MAX_BYTES,
  buildSessionHandoff,
  serializeSessionHandoff,
  type SessionHandoffBundle,
} from "./handoffBundle";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) =>
        String(options?.[name] ?? ""),
      ),
  }),
}));

const WIDTHS = [320, 768, 1440] as const;
const fakeOpenAiKey = ["sk-", "live-abcdefghijklmnopqrstuvwxyz012345"].join("");

const project: Project = {
  id: "proj-1",
  canonicalPath: "/work/demo",
  displayName: "Demo",
  trustState: "trusted",
  settings: {},
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  lastOpenedAt: "2026-12-01T10:00:00.000Z",
};

const thread: Thread = {
  id: "thread-1",
  projectId: "proj-1",
  parentThreadId: null,
  title: "Ship the auth fix",
  mode: "code",
  status: "idle",
  model: "claude-sonnet-4-5",
  connectionId: "conn-1",
  reasoningEffort: "high",
  contextWindow: 200_000,
  accessPresetOverride: null,
  workspacePath: "/work/demo",
  worktreePath: null,
  createdAt: "2026-12-01T10:01:00.000Z",
  updatedAt: "2026-12-02T09:30:00.000Z",
  archivedAt: null,
};

const turns: Turn[] = [
  {
    id: "turn-1",
    threadId: thread.id,
    ordinal: 1,
    prompt: "Fix the login redirect",
    status: "completed",
    stopReason: "completed",
    errorCode: null,
    errorMessage: null,
    startedAt: "2026-12-02T09:00:00.000Z",
    completedAt: "2026-12-02T09:05:00.000Z",
  },
];

const items: Item[] = [
  {
    id: "item-user",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 1,
    kind: "user_message",
    status: "completed",
    summary: "Fix the login redirect",
    payload: { text: "Fix the login redirect" },
    createdAt: "2026-12-02T09:00:00.000Z",
    updatedAt: "2026-12-02T09:00:00.000Z",
  },
  {
    id: "item-assistant",
    threadId: thread.id,
    turnId: "turn-1",
    ordinal: 2,
    kind: "assistant_message",
    status: "completed",
    summary: "Done",
    payload: { text: "The redirect is fixed." },
    createdAt: "2026-12-02T09:05:00.000Z",
    updatedAt: "2026-12-02T09:05:00.000Z",
  },
];

function validBundle(): SessionHandoffBundle {
  return buildSessionHandoff({
    project,
    thread,
    turns,
    items,
    now: new Date("2026-12-02T12:00:00.000Z"),
  });
}

function installWidth(width: number) {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: (query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query)?.[1];
      return {
        get matches() {
          return max === undefined ? false : width <= Number(max);
        },
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      };
    },
  });
}

function renderDialog(overrides: Partial<Parameters<typeof HandoffDialog>[0]> = {}) {
  return render(
    <HandoffDialog
      project={project}
      thread={thread}
      turns={turns}
      items={items}
      onClose={() => undefined}
      copyText={vi.fn()}
      saveText={vi.fn()}
      onContinue={vi.fn()}
      now={() => new Date("2026-12-02T12:00:00.000Z")}
      {...overrides}
    />,
  );
}

function button(name: string | RegExp): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

afterEach(() => {
  cleanup();
  __resetEscapeLayersForTests();
  Reflect.deleteProperty(window, "matchMedia");
});

describe("handoff dialog at three widths", () => {
  for (const width of WIDTHS) {
    it(`keeps the flow usable at ${width}px`, () => {
      installWidth(width);
      renderDialog();
      expect(window.innerWidth).toBe(width);
      expect(screen.getByRole("heading", { name: "Continue on another device" })).toBeTruthy();
      // Export summary is present and both directions stay reachable.
      expect(screen.getByText("Ship the auth fix")).toBeTruthy();
      expect(button("Copy bundle")).toBeTruthy();
      expect(button("Save .json")).toBeTruthy();
      fireEvent.click(button("Continue from another device"));
      expect(screen.getByLabelText("Handoff JSON")).toBeTruthy();
      expect(button("Open a handoff file")).toBeTruthy();
      expect(button("Check handoff").disabled).toBe(true);
      fireEvent.click(button("Send from this device"));
      expect(button("Copy bundle")).toBeTruthy();
    });
  }
});

describe("export", () => {
  it("copies the versioned bundle to the clipboard", async () => {
    const copyText = vi.fn();
    renderDialog({ copyText });
    fireEvent.click(button("Copy bundle"));
    await waitFor(() => expect(copyText).toHaveBeenCalledOnce());
    const text = copyText.mock.calls[0]?.[0] as string;
    expect(JSON.parse(text)).toMatchObject({
      format: HANDOFF_FORMAT,
      schemaVersion: 1,
      session: { threadId: "thread-1" },
    });
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain("Bundle copied"),
    );
  });

  it("saves a filename built from the Session and export day", async () => {
    const saveText = vi.fn();
    renderDialog({ saveText });
    fireEvent.click(button("Save .json"));
    await waitFor(() => expect(saveText).toHaveBeenCalledOnce());
    expect(saveText.mock.calls[0]?.[1]).toBe(
      "dirgha-handoff-ship-the-auth-fix-20261202.json",
    );
  });

  it("shows the chosen export path instead of only the filename", async () => {
    const saveText = vi.fn().mockResolvedValue("/home/u/Downloads/dirgha-handoff-ship-the-auth-fix-20261202.json");
    renderDialog({ saveText });
    fireEvent.click(button("Save .json"));
    await waitFor(() =>
      expect(screen.getByRole("status").textContent).toContain(
        "Saved to /home/u/Downloads/dirgha-handoff-ship-the-auth-fix-20261202.json.",
      ),
    );
  });

  it("reports that no Session is open", () => {
    renderDialog({ thread: null });
    expect(screen.getByText("Open a Session to hand off.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Copy bundle" })).toBeNull();
  });
});

describe("import", () => {
  function openReceive() {
    fireEvent.click(button("Continue from another device"));
  }

  function paste(text: string) {
    fireEvent.change(screen.getByLabelText("Handoff JSON"), {
      target: { value: text },
    });
    fireEvent.click(button("Check handoff"));
  }

  it("rejects malformed JSON with a clear error and no continuation", () => {
    renderDialog();
    openReceive();
    paste('{"format": "dirgha.session-handoff",');
    expect(screen.getByRole("alert").textContent).toContain("not valid JSON");
    expect(
      screen.queryByRole("button", { name: "Start a Session from this handoff" }),
    ).toBeNull();
  });

  it("fails closed on a newer schema version", () => {
    renderDialog();
    openReceive();
    paste(
      JSON.stringify({
        format: HANDOFF_FORMAT,
        schemaVersion: 2,
        checkpoints: [],
      }),
    );
    expect(screen.getByRole("alert").textContent).toContain("newer Dirgha");
    expect(
      screen.queryByRole("button", { name: "Start a Session from this handoff" }),
    ).toBeNull();
  });

  it("rejects an oversized paste before parsing", () => {
    renderDialog();
    openReceive();
    paste(`${"x".repeat(HANDOFF_MAX_BYTES + 10)}`);
    expect(screen.getByRole("alert").textContent).toContain("KiB");
  });

  it("rejects a bundle carrying a credential", () => {
    const bundle = validBundle();
    bundle.messages[0]!.text = `token ${fakeOpenAiKey}`;
    renderDialog();
    openReceive();
    paste(JSON.stringify(bundle));
    expect(screen.getByRole("alert").textContent).toContain("must not contain credentials");
  });

  it("validates, previews and continues from a good bundle", async () => {
    const onContinue = vi.fn();
    renderDialog({ onContinue });
    openReceive();
    paste(serializeSessionHandoff(validBundle()));
    expect(screen.getByText("The redirect is fixed.")).toBeTruthy();
    const start = button("Start a Session from this handoff");
    fireEvent.click(start);
    await waitFor(() => expect(onContinue).toHaveBeenCalledOnce());
    expect(onContinue.mock.calls[0]?.[0]).toMatchObject({
      session: { threadId: "thread-1" },
      messages: expect.any(Array),
    });
  });

  it("loads and validates a chosen file", async () => {
    renderDialog();
    openReceive();
    fireEvent.change(screen.getByLabelText("Handoff bundle file"), {
      target: {
        files: [
          new File([serializeSessionHandoff(validBundle())], "handoff.json", {
            type: "application/json",
          }),
        ],
      },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Start a Session from this handoff" }),
      ).toBeTruthy(),
    );
  });
});
