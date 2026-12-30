/** SPDX-License-Identifier: Apache-2.0 */
import { useEffect, useMemo } from "react";
import { App } from "../App";
import type { ClientRuntime, RpcMethod } from "../rpc/contracts";
import type { MethodParams, MethodResults } from "../generated/app-server";
import { createScreenshotRuntime } from "../screenshot/fixtures";
import { isScreenshotScene, thread } from "../screenshot/sceneData";

/**
 * Round4's evidence-only runtime wrapper. All rendering, interaction handling,
 * reducer selection, and non-fixture operations stay in production <App>. The
 * checked-in fixtures supply every response. No UI component is substituted.
 * Extra Session rows use unique deterministic copies solely to exercise the
 * existing Session-tree overflow and roving keyboard actions in a real browser.
 */
export function Round4KeyboardFixture() {
  const requested = new URLSearchParams(window.location.search).get("screen");
  const scene =
    requested === "round4-overflow"
      ? "round4-overflow"
      : isScreenshotScene(requested)
        ? requested
        : "onboarding";
  useEffect(() => {
    document.documentElement.dataset.theme = "light";
    document.documentElement.dataset.round4Fixture = scene;
  }, [scene]);
  const base = useMemo(
    () =>
      createScreenshotRuntime(
        scene === "onboarding" ? "onboarding" : "artifacts",
      ),
    [scene],
  );
  const sessions = useMemo(
    () =>
      Array.from({ length: 8 }, (_, index) => ({
        ...thread,
        id: `keyboard-${String(index + 1).padStart(2, "0")}`,
        title: `Keyboard Session ${String(index + 1).padStart(2, "0")}`,
        projectId: thread.projectId,
        updatedAt: new Date(Date.UTC(2026, 11, 20, 5 + index)).toISOString(),
      })),
    [],
  );
  const request = useMemo(
    () =>
      async <M extends RpcMethod>(
        method: M,
        params: MethodParams[M],
      ): Promise<MethodResults[M]> => {
        const respond = (value: unknown) => value as MethodResults[M];
        if (scene === "round4-overflow" && method === "thread/list") {
          const result: MethodResults["thread/list"] = { threads: sessions };
          return respond(result);
        }
        if (scene === "round4-overflow" && method === "thread/resume") {
          const id = (params as MethodParams["thread/resume"]).sessionId;
          const result: MethodResults["thread/resume"] = {
            thread:
              sessions.find(({ id: candidate }) => candidate === id) ??
              sessions[0],
          };
          return respond(result);
        }
        if (method === "provider/list") {
          // The base screenshot runtime has no catalog templates. Supply the
          // standard custom-template shape so the real empty-provider recovery
          // path can mount its real Dialog. No save, credential or probe is used.
          const catalog = await base.request("provider/list", {});
          return {
            ...catalog,
            templates: [
              {
                name: "custom",
                label: "Custom provider",
                adapter: "openai_compat",
                defaultApiBase: "",
                apiKeyEnv: null,
                requiresApiBase: true,
                local: false,
              },
            ],
          } as MethodResults[M];
        }
        return base.request(method, params);
      },
    [base, scene, sessions],
  );
  const runtime: ClientRuntime = useMemo(
    () => ({ ...base, request }),
    [base, request],
  );
  return <App runtime={runtime} />;
}
