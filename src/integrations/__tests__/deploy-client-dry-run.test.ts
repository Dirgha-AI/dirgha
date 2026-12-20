/**
 * Deploy client dry-run: mutating calls return a plan and never reach the
 * transport; under DRY_RUN an explicit real run is refused.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createDeployClient,
  isDeployPlan,
} from "../deploy-client.js";
import { DryRunRefusalError, DRY_RUN_ENV, DRY_RUN_OVERRIDE_ENV } from "../../safety/dry-run.js";
import type { ConnectorFn } from "../../utils/safe-fetch.js";

const savedDryRun = process.env[DRY_RUN_ENV];
const savedOverride = process.env[DRY_RUN_OVERRIDE_ENV];

beforeEach(() => {
  delete process.env[DRY_RUN_ENV];
  delete process.env[DRY_RUN_OVERRIDE_ENV];
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedDryRun === undefined) delete process.env[DRY_RUN_ENV];
  else process.env[DRY_RUN_ENV] = savedDryRun;
  if (savedOverride === undefined) delete process.env[DRY_RUN_OVERRIDE_ENV];
  else process.env[DRY_RUN_OVERRIDE_ENV] = savedOverride;
});

function throwingConnector(): ConnectorFn {
  return vi.fn(async () => {
    throw new Error("the transport must not be dialled by a dry-run");
  }) as unknown as ConnectorFn;
}

describe("deploy client dry-run", () => {
  it("plans every mutating call with zero transport calls", async () => {
    const connector = throwingConnector();
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const client = createDeployClient({
      baseUrl: "http://127.0.0.1:1",
      dryRun: true,
      connector,
    });

    const created = await client.projects.create({ name: "demo" }, "token");
    const updated = await client.projects.update("p1", { name: "renamed" }, "token");
    const removed = await client.projects.remove("p1", "token");
    const triggered = await client.deployments.trigger(
      "p1",
      { commitSha: "abc", commitMessage: "ship" },
      "token",
    );
    const rolled = await client.deployments.rollback("p1", "d1", "token");
    // The tarball does not exist: a dry-run must not stat or read it.
    const uploaded = await client.cli.upload("p1", "/definitely/missing.tar.gz", "token");

    for (const result of [created, updated, removed, triggered, rolled, uploaded]) {
      expect(isDeployPlan(result)).toBe(true);
    }
    expect(triggered).toMatchObject({ dryRun: true, method: "POST" });
    expect(connector).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("plans by default while DRY_RUN is set", async () => {
    process.env[DRY_RUN_ENV] = "1";
    const connector = throwingConnector();
    const client = createDeployClient({ baseUrl: "http://127.0.0.1:1", connector });
    const triggered = await client.deployments.trigger(
      "p1",
      { commitSha: "abc", commitMessage: "ship" },
      "token",
    );
    expect(isDeployPlan(triggered)).toBe(true);
    expect(connector).not.toHaveBeenCalled();
  });

  it("refuses an explicit real run under DRY_RUN", async () => {
    process.env[DRY_RUN_ENV] = "1";
    const connector = throwingConnector();
    const client = createDeployClient({
      baseUrl: "http://127.0.0.1:1",
      dryRun: false,
      connector,
    });
    await expect(
      client.deployments.trigger("p1", { commitSha: "abc", commitMessage: "ship" }, "token"),
    ).rejects.toBeInstanceOf(DryRunRefusalError);
    expect(connector).not.toHaveBeenCalled();
  });
});
