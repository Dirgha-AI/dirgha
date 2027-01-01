/**
 * useSessionTabs — mounts the persisted SessionTabs model into a component:
 * current session gets a tab, Ctrl+Shift+T-style new tabs, cycling and
 * closing the active tab all return the tab that became active.
 *
 * Licensed under the Apache License, Version 2.0.
 */

import { describe, expect, it } from "vitest";
import * as React from "react";
import { render, Text } from "ink";
import { useSessionTabs, type SessionTabsController } from "../use-session-tabs.js";
import { CaptureStream, FakeStdin, settle, stripAnsi } from "../components/__tests__/fake-terminal.js";

function Harness(props: { api: { current: SessionTabsController | null } }): React.ReactElement {
  const controller = useSessionTabs("sess-main");
  props.api.current = controller;
  return React.createElement(Text, null, controller.strip);
}

describe("useSessionTabs", () => {
  it("opens a tab for the current session, adds new tabs, cycles and closes", async () => {
    const api: { current: SessionTabsController | null } = { current: null };
    const stdout = new CaptureStream();
    const ink = render(React.createElement(Harness, { api }), {
      stdout: stdout as unknown as NodeJS.WriteStream,
      stdin: new FakeStdin() as unknown as NodeJS.ReadStream,
      exitOnCtrlC: false,
      patchConsole: false,
      debug: true,
    });
    try {
      await settle(80);
      expect(api.current?.tabs).toHaveLength(1);
      expect(api.current?.tabs[0]?.sessionId).toBe("sess-main");
      expect(api.current?.strip).toContain("main");

      const fresh = api.current?.openNew("review");
      expect(fresh?.name).toBe("review");
      expect(fresh?.sessionId).not.toBe("sess-main");
      await settle(30);
      expect(api.current?.tabs).toHaveLength(2);
      expect(api.current?.activeId).toBe(fresh?.id);
      expect(stripAnsi(stdout.frames.at(-1) ?? "")).toContain("review");

      const cycled = api.current?.cycle(1);
      expect(cycled?.sessionId).toBe("sess-main");

      const child = api.current?.openSession("child x", "sess-child");
      expect(child?.sessionId).toBe("sess-child");
      await settle(30);
      expect(api.current?.tabs).toHaveLength(3);

      const afterClose = api.current?.closeActive();
      expect(afterClose).not.toBeNull();
      await settle(30);
      expect(api.current?.tabs.some((t) => t.sessionId === "sess-child")).toBe(false);
      expect(api.current?.tabs).toHaveLength(2);
    } finally {
      ink.unmount();
      await settle(10);
    }
  });
});
