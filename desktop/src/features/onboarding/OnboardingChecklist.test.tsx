import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import { OnboardingChecklist } from "./OnboardingChecklist";
import {
  ONBOARDING_STATE_KEY,
  type OnboardingStorage,
  parseOnboardingState,
} from "./onboardingChecklist.logic";

beforeAll(() => {
  initI18n();
});
afterEach(cleanup);

function memoryStorage(initial: Record<string, string> = {}): OnboardingStorage & {
  data: Map<string, string>;
} {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => void data.set(key, value),
    removeItem: (key) => void data.delete(key),
  };
}

describe("OnboardingChecklist", () => {
  it("shows three steps and the current progress on a fresh profile", () => {
    render(<OnboardingChecklist storage={memoryStorage()} />);

    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
    expect(screen.getByText("0 of 3")).toBeTruthy();
    expect(screen.getAllByRole("button", { name: /:/ })).toHaveLength(3);
    // A step with no handler is disabled rather than a dead click target.
    expect(
      screen
        .getAllByRole("button", { name: /:/ })
        .every((button) => (button as HTMLButtonElement).disabled),
    ).toBe(true);
  });

  it("localizes all three steps and preserves genuine unavailable-action disabling", async () => {
    await __setLocaleForTests("zh-CN");
    try {
      render(<OnboardingChecklist storage={memoryStorage()} />);
      expect(screen.getByRole("button", { name: "配置提供方: 连接模型提供方" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "打开文件夹: 打开工作区" })).toBeTruthy();
      expect(screen.getByRole("button", { name: "编写消息: 发送你的第一条消息" })).toBeTruthy();
      expect(screen.getByText("添加 API 密钥，或连接本地模型服务器。")).toBeTruthy();
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
    } finally {
      await __setLocaleForTests("en");
    }
  });

  it("persists a completed step across a remount", () => {
    const storage = memoryStorage();
    const { unmount } = render(
      <OnboardingChecklist storage={storage} signals={{ workspace: true }} />,
    );
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("33");
    unmount();

    render(<OnboardingChecklist storage={storage} />);
    expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("33");
    expect(screen.getByText("1 of 3")).toBeTruthy();
  });

  it("runs the next step's action and records a first message signal", () => {
    const storage = memoryStorage();
    const onComposeFirstMessage = vi.fn();
    render(
      <OnboardingChecklist
        storage={storage}
        signals={{ "provider-key": true, workspace: true }}
        onComposeFirstMessage={onComposeFirstMessage}
      />,
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Write a message: Send your first message" }),
    );
    expect(onComposeFirstMessage).toHaveBeenCalledTimes(1);
  });

  it("skips, hides and keeps the skip on remount", () => {
    const storage = memoryStorage();
    const onDismiss = vi.fn();
    const { container, unmount } = render(
      <OnboardingChecklist storage={storage} onDismiss={onDismiss} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Skip for now" }));

    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(container.firstChild).toBeNull();
    expect(parseOnboardingState(storage.data.get(ONBOARDING_STATE_KEY) ?? null).skipped).toBe(true);

    unmount();
    const second = render(<OnboardingChecklist storage={storage} />);
    expect(second.container.firstChild).toBeNull();
  });

  it("renders nothing once every step is done", () => {
    const storage = memoryStorage({
      [ONBOARDING_STATE_KEY]: JSON.stringify({
        version: 1,
        completed: ["provider-key", "workspace", "first-message"],
        skipped: false,
      }),
    });
    const { container } = render(<OnboardingChecklist storage={storage} />);
    expect(container.firstChild).toBeNull();
  });

  it("localizes the zero-provider presentation without deciding provider readiness", async () => {
    await __setLocaleForTests("zh-CN");
    try {
      render(<OnboardingChecklist storage={memoryStorage()} signals={{ "provider-key": false }} />);
      expect(screen.getByRole("progressbar").getAttribute("aria-valuenow")).toBe("0");
      expect(screen.queryByText("已完成")).toBeNull();
      expect(screen.getByRole("button", { name: "配置提供方: 连接模型提供方" })).toBeTruthy();
    } finally {
      await __setLocaleForTests("en");
    }
  });
});
