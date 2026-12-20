/**
 * Task manager view tests (DESK-14): lifecycle over a fake runner
 * (spawn/status/stop/attach), grouping by root, per-task persistence across
 * remounts, honest error/empty states, and 3-width DOM coverage.
 */

import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import {
  TASK_MANAGER_STORAGE_KEY,
  type ManagedTask,
  type TaskRoot,
  type TaskStorage,
} from "./taskManagerModel";
import type {
  SpawnTaskInput,
  TaskAttachment,
  TaskManagerRunner,
} from "./taskRunner";
import { TaskManagerPage } from "./TaskManagerPage";

const NOW = 1_700_000_000_000;

const roots: TaskRoot[] = [
  { id: "root-a", name: "Repo A", path: "/work/a" },
  { id: "root-b", name: "Repo B", path: "/work/b" },
];

function memoryStorage(initial: Record<string, string> = {}): TaskStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
  };
}

function managedTask(overrides: Partial<ManagedTask> = {}): ManagedTask {
  return {
    id: "task-1",
    rootId: "root-a",
    rootPath: "/work/a",
    title: "Refactor API",
    status: "running",
    rawStatus: "working",
    worktreePath: "/work/a/.worktrees/task-1",
    branch: "task/api",
    model: "model-a",
    tokens: 1234,
    lastActivityAt: NOW,
    sessionId: "sess-1",
    attachedAt: null,
    error: null,
    ...overrides,
  };
}

class FakeTaskRunner implements TaskManagerRunner {
  byRoot = new Map<string, ManagedTask[]>();
  spawnInputs: SpawnTaskInput[] = [];
  stopIds: string[] = [];
  attachIds: string[] = [];
  listedRoots: string[] = [];
  listError: unknown = null;
  spawnError: unknown = null;
  stopError: unknown = null;
  attachError: unknown = null;
  private serial = 0;
  private clock = NOW;

  seed(task: ManagedTask): ManagedTask {
    const bucket = this.byRoot.get(task.rootId) ?? [];
    bucket.push(task);
    this.byRoot.set(task.rootId, bucket);
    return task;
  }

  mutate(id: string, patch: Partial<ManagedTask>): void {
    for (const bucket of this.byRoot.values()) {
      const index = bucket.findIndex((task) => task.id === id);
      if (index !== -1) bucket[index] = { ...bucket[index], ...patch };
    }
  }

  async listTasks(root: TaskRoot): Promise<ManagedTask[]> {
    this.listedRoots.push(root.id);
    if (this.listError) throw this.listError;
    return (this.byRoot.get(root.id) ?? []).map((task) => ({ ...task }));
  }

  async spawnTask(input: SpawnTaskInput): Promise<ManagedTask> {
    this.spawnInputs.push(input);
    if (this.spawnError) throw this.spawnError;
    const serial = ++this.serial;
    this.clock += 1000;
    const created: ManagedTask = {
      id: `spawned-${serial}`,
      rootId: input.root.id,
      rootPath: input.root.path,
      title: input.title,
      prompt: input.prompt,
      status: "queued",
      rawStatus: "submitted",
      worktreePath: `${input.root.path}/.worktrees/spawned-${serial}`,
      branch: `task/spawned-${serial}`,
      model: input.model ?? "default-model",
      tokens: 0,
      lastActivityAt: this.clock,
      sessionId: `sess-spawned-${serial}`,
      attachedAt: null,
      error: null,
    };
    this.seed(created);
    return { ...created };
  }

  async stopTask(task: ManagedTask): Promise<ManagedTask> {
    this.stopIds.push(task.id);
    if (this.stopError) throw this.stopError;
    this.clock += 1000;
    const updated: ManagedTask = {
      ...task,
      status: "stopped",
      rawStatus: "canceled",
      lastActivityAt: this.clock,
    };
    this.mutate(task.id, updated);
    return { ...updated };
  }

  async attachTask(task: ManagedTask): Promise<TaskAttachment> {
    this.attachIds.push(task.id);
    if (this.attachError) throw this.attachError;
    this.clock += 1000;
    return {
      taskId: task.id,
      sessionId: task.sessionId ?? `sess-${task.id}`,
      attachedAt: this.clock,
      logPath: null,
    };
  }
}

function sectionFor(rootId: string): HTMLElement {
  const section = document.querySelector<HTMLElement>(
    `[data-root-id="${rootId}"]`,
  );
  if (!section) throw new Error(`root group ${rootId} not found`);
  return section;
}

function cardFor(taskId: string): HTMLElement {
  const card = document.querySelector<HTMLElement>(
    `[data-task-id="${taskId}"]`,
  );
  if (!card) throw new Error(`task card ${taskId} not found`);
  return card;
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("task manager lifecycle", () => {
  it("lists, groups by root, refreshes status and runs spawn/stop/attach through the runner", async () => {
    const runner = new FakeTaskRunner();
    runner.seed(managedTask());
    const storage = memoryStorage();
    const onAttach = vi.fn();
    render(
      <TaskManagerPage
        roots={roots}
        runner={runner}
        storage={storage}
        onAttach={onAttach}
      />,
    );

    expect(await screen.findByText("Refactor API")).toBeTruthy();
    await waitFor(() => expect(runner.listedRoots).toEqual(["root-a", "root-b"]));

    const groupA = sectionFor("root-a");
    expect(within(groupA).getByRole("heading", { name: "Repo A" })).toBeTruthy();
    expect(within(groupA).getByText("/work/a")).toBeTruthy();
    const card = cardFor("task-1");
    expect(within(card).getByText("Running")).toBeTruthy();
    expect(within(card).getByText("/work/a/.worktrees/task-1")).toBeTruthy();
    expect(within(card).getByText("task/api")).toBeTruthy();
    expect(within(card).getByText("model-a")).toBeTruthy();
    expect(within(card).getByText("1,234")).toBeTruthy();
    const time = card.querySelector("time");
    expect(time?.getAttribute("datetime")).toBe(new Date(NOW).toISOString());
    expect(within(sectionFor("root-b")).getByText("No tasks in this root yet.")).toBeTruthy();

    // A runner-side status change appears after refresh.
    runner.mutate("task-1", {
      status: "completed",
      rawStatus: "completed",
      tokens: 9000,
      lastActivityAt: NOW + 5000,
    });
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() =>
      expect(within(cardFor("task-1")).getByText("Completed")).toBeTruthy(),
    );
    expect(within(cardFor("task-1")).getByText("9,000")).toBeTruthy();

    // Spawn into the second root.
    fireEvent.change(screen.getByLabelText("Root"), {
      target: { value: "root-b" },
    });
    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Add changelog" },
    });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "Write the release notes" },
    });
    fireEvent.change(screen.getByLabelText("Model"), {
      target: { value: "model-z" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn task" }));

    expect(await screen.findByText("Add changelog")).toBeTruthy();
    expect(runner.spawnInputs).toEqual([
      {
        root: roots[1],
        title: "Add changelog",
        prompt: "Write the release notes",
        model: "model-z",
      },
    ]);
    const spawnedCard = cardFor("spawned-1");
    expect(within(sectionFor("root-b")).getByText("Add changelog")).toBeTruthy();
    expect(within(spawnedCard).getByText("Queued")).toBeTruthy();
    expect(within(spawnedCard).getByText("model-z")).toBeTruthy();
    expect(within(spawnedCard).getByText("0")).toBeTruthy();

    // Stop it.
    fireEvent.click(screen.getByRole("button", { name: "Stop Add changelog" }));
    await waitFor(() =>
      expect(within(cardFor("spawned-1")).getByText("Stopped")).toBeTruthy(),
    );
    expect(runner.stopIds).toEqual(["spawned-1"]);
    expect(
      screen.getByRole("button", { name: "Stop Add changelog" }),
    ).toHaveProperty("disabled", true);

    // Attach and invoke the callback.
    fireEvent.click(screen.getByRole("button", { name: "Attach Add changelog" }));
    expect(
      await screen.findByText(
        "Attached Add changelog to session sess-spawned-1.",
      ),
    ).toBeTruthy();
    expect(runner.attachIds).toEqual(["spawned-1"]);
    expect(within(cardFor("spawned-1")).getByText("Attached")).toBeTruthy();
    expect(onAttach).toHaveBeenCalledTimes(1);
    expect(onAttach.mock.calls[0][1]).toMatchObject({
      taskId: "spawned-1",
      sessionId: "sess-spawned-1",
    });

    const stored = JSON.parse(
      storage.data.get(TASK_MANAGER_STORAGE_KEY) ?? "{}",
    ) as { version: number; tasks: ManagedTask[] };
    expect(stored.version).toBe(1);
    expect(stored.tasks.find((task) => task.id === "spawned-1")).toMatchObject({
      status: "stopped",
      attachedAt: expect.any(Number),
      sessionId: "sess-spawned-1",
    });
  });

  it("persists per-task state and restores it after remount", async () => {
    const storage = memoryStorage();
    const first = new FakeTaskRunner();
    first.seed(managedTask());
    const view = render(
      <TaskManagerPage roots={roots} runner={first} storage={storage} />,
    );

    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Persisted task" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn task" }));
    expect(await screen.findByText("Persisted task")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Attach Persisted task" }),
    );
    await waitFor(() =>
      expect(
        within(cardFor("spawned-1")).getByText("Attached"),
      ).toBeTruthy(),
    );
    view.unmount();

    // A fresh runner reports nothing; the persisted rows are still shown.
    const second = new FakeTaskRunner();
    render(<TaskManagerPage roots={roots} runner={second} storage={storage} />);
    const restored = await screen.findByText("Persisted task");
    expect(restored).toBeTruthy();
    expect(screen.getByText("Refactor API")).toBeTruthy();
    const persistedCard = cardFor("spawned-1");
    expect(within(persistedCard).getByText("Queued")).toBeTruthy();
    expect(within(persistedCard).getByText("Attached")).toBeTruthy();
    expect(within(persistedCard).getByText("default-model")).toBeTruthy();
  });
});

describe("task manager honest states", () => {
  it("quotes a load failure, keeps local tasks and retries", async () => {
    const runner = new FakeTaskRunner();
    runner.seed(managedTask());
    runner.listError = new Error("runner offline");
    const storage = memoryStorage({
      [TASK_MANAGER_STORAGE_KEY]: JSON.stringify({
        version: 1,
        tasks: [managedTask({ id: "local", title: "Local task" })],
      }),
    });
    render(<TaskManagerPage roots={roots} runner={runner} storage={storage} />);
    expect(
      await screen.findByText(/Tasks could not be refreshed: runner offline/),
    ).toBeTruthy();
    expect(screen.getByText("Local task")).toBeTruthy();

    runner.listError = null;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("Refactor API")).toBeTruthy();
    await waitFor(() =>
      expect(screen.queryByText(/runner offline/)).toBeNull(),
    );
  });

  it("shows the missing-runner state for a missing CLI error", async () => {
    const runner = new FakeTaskRunner();
    runner.listError = Object.assign(new Error("dirgha not found"), {
      code: "AGENT_CLI_NOT_FOUND",
    });
    render(
      <TaskManagerPage
        roots={roots}
        runner={runner}
        storage={memoryStorage()}
      />,
    );
    expect(
      await screen.findByText(/The Dirgha CLI runner is not reachable/),
    ).toBeTruthy();
  });

  it("reports spawn, stop and attach failures without corrupting the rows", async () => {
    const runner = new FakeTaskRunner();
    runner.seed(managedTask());
    runner.spawnError = new Error("spawn refused");
    runner.stopError = new Error("stop refused");
    runner.attachError = new Error("attach refused");
    render(
      <TaskManagerPage
        roots={roots}
        runner={runner}
        storage={memoryStorage()}
      />,
    );
    expect(await screen.findByText("Refactor API")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Title"), {
      target: { value: "Broken spawn" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Spawn task" }));
    expect(await screen.findByText(/Spawning failed: spawn refused/)).toBeTruthy();
    expect(screen.queryByText("Broken spawn")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Stop Refactor API" }));
    expect(await screen.findByText(/Stopping Refactor API failed: stop refused/)).toBeTruthy();
    expect(within(cardFor("task-1")).getByText("Running")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Attach Refactor API" }));
    expect(
      await screen.findByText(/Attaching Refactor API failed: attach refused/),
    ).toBeTruthy();
    expect(within(cardFor("task-1")).queryByText("Attached")).toBeNull();
  });

  it("renders an unknown runner status with its raw value", async () => {
    const runner = new FakeTaskRunner();
    runner.seed(
      managedTask({
        id: "odd",
        title: "Odd task",
        status: "unknown",
        rawStatus: "paused",
      }),
    );
    render(
      <TaskManagerPage roots={roots} runner={runner} storage={memoryStorage()} />,
    );
    expect(await screen.findByText("Odd task")).toBeTruthy();
    expect(within(cardFor("odd")).getByText("Unknown (paused)")).toBeTruthy();
  });

  it("shows an honest empty state when there are no open roots", () => {
    render(
      <TaskManagerPage
        roots={[]}
        runner={new FakeTaskRunner()}
        storage={memoryStorage()}
      />,
    );
    expect(screen.getByText("No open workspace roots")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Spawn task" })).toHaveProperty(
      "disabled",
      true,
    );
  });
});

const WIDTHS = [320, 768, 1440] as const;

function installViewport(width: number): void {
  Object.defineProperty(window, "innerWidth", {
    configurable: true,
    writable: true,
    value: width,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn((query: string) => {
      const max = /max-width:\s*(\d+)px/.exec(query);
      const min = /min-width:\s*(\d+)px/.exec(query);
      const matches = max
        ? width <= Number(max[1])
        : min
          ? width >= Number(min[1])
          : false;
      return {
        matches,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      };
    }),
  });
}

describe.each(WIDTHS)("task manager DOM at %ipx", (width) => {
  beforeEach(() => {
    installViewport(width);
  });

  afterEach(() => {
    Reflect.deleteProperty(window, "matchMedia");
  });

  it("keeps grouping, spawn, fields and actions in the DOM at every width", async () => {
    expect(window.innerWidth).toBe(width);
    const runner = new FakeTaskRunner();
    runner.seed(managedTask());
    render(
      <TaskManagerPage roots={roots} runner={runner} storage={memoryStorage()} />,
    );

    expect(await screen.findByText("Refactor API")).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Task manager" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Repo A" })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Repo B" })).toBeTruthy();
    for (const label of ["Root", "Model", "Title", "Prompt"]) {
      expect(screen.getByLabelText(label)).toBeTruthy();
    }
    expect(screen.getByRole("button", { name: "Spawn task" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop Refactor API" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Attach Refactor API" })).toBeTruthy();
    const card = cardFor("task-1");
    for (const field of [
      "worktree",
      "branch",
      "model",
      "tokens",
      "last-activity",
    ]) {
      expect(card.querySelector(`[data-field="${field}"]`)?.textContent).toBeTruthy();
    }
  });
});
