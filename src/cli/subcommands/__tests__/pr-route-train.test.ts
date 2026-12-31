import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { prSubcommand } from "../pr.js";

import { trainPr } from '../../../pr/__tests__/train-fixture.js';

async function cwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), "dirgha-pr-route-"));
}

function captureStdout(): string[] {
  const out: string[] = [];
  vi.spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
    out.push(String(chunk));
    return true;
  });
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("dirgha pr route / train", () => {
  it("routes files to reviewers as JSON", async () => {
    const dir = await cwd();
    const out = captureStdout();
    expect(
      await prSubcommand.run(
        ["route", "--files=src/safety/classifier.ts,docs/guide.md", "--author=alice", "--json"],
        { cwd: dir },
      ),
    ).toBe(0);
    const parsed = JSON.parse(out.join("")) as {
      schema: string;
      required: string[];
      requiredHuman: boolean;
      reviewers: string[];
    };
    expect(parsed.schema).toBe("dirgha.pr-routing.v1");
    expect(parsed.required).toEqual(["security-owner"]);
    expect(parsed.requiredHuman).toBe(true);
    expect(parsed.reviewers).toContain("security-team");
  });

  it("prints a non-executing merge-train plan from a file", async () => {
    const dir = await cwd();
    const planPath = join(dir, "train.json");
    await writeFile(
      planPath,
      JSON.stringify({
        prs: [trainPr(1), trainPr(2, { stackedOn: 1 }), trainPr(3, { gate: { checks: [{ name: 'ci', status: 'completed', conclusion: 'failure' }] } })],
      }),
    );
    const out = captureStdout();
    expect(await prSubcommand.run(["train", "--plan", planPath, "--json"], { cwd: dir })).toBe(1);
    const parsed = JSON.parse(out.join("")) as { ordered: number[]; blocked: number[]; mode: string; plan: Array<{ gate: { verdict: string } }> };
    expect(parsed.mode).toBe("plan");
    expect(parsed.plan.map((entry) => entry.gate.verdict)).toEqual(["allow", "allow", "refuse"]);
    expect(parsed.ordered).toEqual([1, 2]);
    expect(parsed.blocked).toEqual([3]);
  });

  it("returns a usage error without --files", async () => {
    const dir = await cwd();
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    expect(await prSubcommand.run(["route"], { cwd: dir })).toBe(1);
  });
});
