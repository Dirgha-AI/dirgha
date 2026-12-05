/**
 * Transport tests (dirgha-M37): fixture bridge answers drive the science
 * transport. The invoke function is a recording fake, so the exact command
 * and payload are pinned — including the argv array handed to the verify
 * runner, which is one array element per token and never a shell string.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: mocks.invoke }));

import {
  InvokeScienceTransport,
  ScienceBridgeError,
  ScienceCliExitedError,
  ScienceMalformedOutputError,
  createDesktopScienceTransport,
  joinRunPath,
  normalizeScienceError,
  parseEvidence,
  parseEvidencePack,
  parseRunDetail,
  parseRunList,
  parseVerifyJson,
  scienceErrorText,
  verifyArgv,
} from "./scienceTransport";

const ROOT = "/workspace/packages/science-kit/science-runs";
const TASK = "qft";
const RUN = "20261201T120000-abc123";
const RUN_PATH = `${ROOT}/${TASK}/${RUN}`;

function cliResult(overrides: Record<string, unknown> = {}) {
  return {
    exitCode: 0,
    stdout: "",
    stderr: "",
    ...overrides,
  };
}

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    task: TASK,
    run: RUN,
    scheme: "unsigned-dev",
    head: "dda5a4a2deadbeef",
    error: null,
    ...overrides,
  };
}

function fixtureDetail() {
  return {
    manifest: {
      task_id: TASK,
      task_sha256: "t",
      evaluator_sha256: "e",
      spec_sha256: "s",
    },
    receipt: { scheme: "unsigned-dev", head_hash: "dda5a4a2deadbeef" },
    events: [
      { seq: 0, type: "task_loaded", payload: { task_id: TASK } },
      { seq: 1, type: "budget", payload: { tokens: 0 } },
    ],
  };
}

afterEach(() => {
  mocks.invoke.mockReset();
  delete (window as unknown as { __TAURI_INTERNALS__?: unknown })
    .__TAURI_INTERNALS__;
});

describe("argv construction", () => {
  it("builds one absolute run path as a single argv element", () => {
    expect(joinRunPath(`${ROOT}/`, TASK, RUN)).toBe(RUN_PATH);
    expect(verifyArgv(ROOT, TASK, RUN)).toEqual([
      "science",
      "verify",
      RUN_PATH,
    ]);
  });
});

describe("InvokeScienceTransport", () => {
  it("lists runs with the exact command payload and parses every field", async () => {
    mocks.invoke.mockResolvedValue([
      runRow(),
      runRow({
        run: "broken",
        scheme: null,
        head: null,
        error: "SCIENCE_MALFORMED_JSON",
      }),
    ]);
    const transport = new InvokeScienceTransport(mocks.invoke);

    const rows = await transport.listRuns(ROOT);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ task: TASK, scheme: "unsigned-dev" });
    expect(rows[1].error).toBe("SCIENCE_MALFORMED_JSON");
    expect(mocks.invoke).toHaveBeenCalledWith("science_runs_list", {
      root: ROOT,
    });
  });

  it("reads a run detail and passes the ids through unchanged", async () => {
    mocks.invoke.mockResolvedValue(fixtureDetail());
    const transport = new InvokeScienceTransport(mocks.invoke);

    const detail = await transport.readRun(ROOT, TASK, RUN);
    expect(detail.manifest["evaluator_sha256"]).toBe("e");
    expect(detail.events.map((event) => event.seq)).toEqual([0, 1]);
    expect(mocks.invoke).toHaveBeenCalledWith("science_runs_detail", {
      root: ROOT,
      task: TASK,
      run: RUN,
    });
  });

  it("verifies with the allowlisted argv and returns the CLI verdict", async () => {
    mocks.invoke.mockResolvedValue(
      cliResult({
        stdout: JSON.stringify({
          ok: true,
          errors: [],
          head_hash: "dda5a4a2deadbeef",
        }),
      }),
    );
    const transport = new InvokeScienceTransport(mocks.invoke);

    const result = await transport.verifyRun(ROOT, TASK, RUN);
    expect(result).toEqual({
      ok: true,
      errors: [],
      headHash: "dda5a4a2deadbeef",
    });
    expect(mocks.invoke).toHaveBeenCalledWith("science_cli", {
      root: ROOT,
      argv: ["science", "verify", RUN_PATH],
    });
  });

  it("keeps a failing verdict and quotes its named errors instead of throwing", async () => {
    const named = "event 2: hash mismatch (tampered)";
    mocks.invoke.mockResolvedValue(
      cliResult({
        exitCode: 1,
        stdout: JSON.stringify({ ok: false, errors: [named], head_hash: "abc" }),
      }),
    );
    const transport = new InvokeScienceTransport(mocks.invoke);

    const result = await transport.verifyRun(ROOT, TASK, RUN);
    expect(result.ok).toBe(false);
    expect(result.errors).toEqual([named]);
  });

  it("throws the CLI's stderr only when no report was printed", async () => {
    mocks.invoke.mockResolvedValue(
      cliResult({ exitCode: 2, stdout: "Traceback…", stderr: "missing receipt.json" }),
    );
    const transport = new InvokeScienceTransport(mocks.invoke);

    const error = await transport
      .verifyRun(ROOT, TASK, RUN)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScienceCliExitedError);
    expect((error as ScienceCliExitedError).exitCode).toBe(2);
    expect((error as ScienceCliExitedError).stderr).toContain("missing receipt.json");
  });

  it("surfaces a named bridge refusal verbatim", async () => {
    mocks.invoke.mockRejectedValue({
      code: "SCIENCE_PATH_ESCAPE",
      message: "the run resolves outside the chosen runs folder",
      retryable: false,
    });
    const transport = new InvokeScienceTransport(mocks.invoke);

    const error = await transport
      .readRun(ROOT, TASK, RUN)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ScienceBridgeError);
    expect((error as ScienceBridgeError).code).toBe("SCIENCE_PATH_ESCAPE");
    expect(scienceErrorText(error)).toBe(
      "SCIENCE_PATH_ESCAPE: the run resolves outside the chosen runs folder",
    );
  });

  it("refuses separator-bearing names before invoking anything", async () => {
    const transport = new InvokeScienceTransport(mocks.invoke);
    await expect(transport.readRun(ROOT, "../etc", RUN)).rejects.toMatchObject({
      code: "SCIENCE_INVALID_COMPONENT",
    });
    await expect(
      transport.verifyRun(ROOT, TASK, "../../etc"),
    ).rejects.toMatchObject({ code: "SCIENCE_INVALID_COMPONENT" });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });
});

describe("defensive parsing (never a fake empty answer)", () => {  it("rejects a non-array list and an incomplete row", () => {
    expect(() => parseRunList({ runs: [] })).toThrow(ScienceMalformedOutputError);
    const error = (() => {
      try {
        parseRunList([{ task: TASK }]);
        return null;
      } catch (caught) {
        return caught as ScienceMalformedOutputError;
      }
    })();
    expect(error).toBeInstanceOf(ScienceMalformedOutputError);
    expect(error?.detail).toContain("runs[0].run");
  });

  it("rejects a detail whose events are not an array", () => {
    expect(() =>
      parseRunDetail({ manifest: {}, receipt: {}, events: "nope" }),
    ).toThrow(ScienceMalformedOutputError);
  });

  it("rejects malformed and incomplete verify output", () => {
    expect(() => parseVerifyJson("not json")).toThrow(ScienceMalformedOutputError);
    expect(() => parseVerifyJson(JSON.stringify({ ok: "yes", errors: [] }))).toThrow(
      ScienceMalformedOutputError,
    );
    expect(() =>
      parseVerifyJson(JSON.stringify({ ok: true, errors: [1] })),
    ).toThrow(ScienceMalformedOutputError);
  });

  it("normalizes unknown thrown values to a named bridge error", () => {
    expect(normalizeScienceError(new Error("boom")).code).toBe(
      "SCIENCE_BRIDGE_FAILED",
    );
    expect(normalizeScienceError("boom").message).toBe("boom");
  });
});

describe("evidence parsing", () => {
  it("reads evidence with the exact command payload and every presence state", async () => {
    mocks.invoke.mockResolvedValue({
      dirStatus: "present",
      files: [
        { file: "solver-result.json", status: "present", json: { best_score: 0.75 } },
        { file: "ablations.json", status: "absent" },
        {
          file: "posthoc.json",
          status: "malformed",
          error: "SCIENCE_MALFORMED_JSON",
        },
        {
          file: "evidence.json",
          status: "escaped",
          error: "SCIENCE_PATH_ESCAPE",
        },
        { file: "robin-summary.json", status: "absent" },
      ],
    });
    const transport = new InvokeScienceTransport(mocks.invoke);

    const evidence = await transport.readEvidence(ROOT, TASK, RUN);
    expect(evidence.dirStatus).toBe("present");
    expect(evidence.files.map((row) => row.status)).toEqual([
      "present",
      "absent",
      "malformed",
      "escaped",
      "absent",
    ]);
    expect(evidence.files[2].error).toBe("SCIENCE_MALFORMED_JSON");
    expect(mocks.invoke).toHaveBeenCalledWith("science_runs_evidence", {
      root: ROOT,
      task: TASK,
      run: RUN,
    });
  });

  it("refuses separator-bearing names before invoking anything", async () => {
    const transport = new InvokeScienceTransport(mocks.invoke);
    await expect(
      transport.readEvidence(ROOT, TASK, "../etc"),
    ).rejects.toMatchObject({ code: "SCIENCE_INVALID_COMPONENT" });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("rejects an unknown status and a present row that carries no json", () => {
    expect(() =>
      parseEvidence({ dirStatus: "present", files: [] }),
    ).not.toThrow();

    expect(() =>
      parseEvidence({
        dirStatus: "maybe",
        files: [],
      }),
    ).toThrow(ScienceMalformedOutputError);

    const unknown = (() => {
      try {
        parseEvidence({
          dirStatus: "present",
          files: [{ file: "solver-result.json", status: "chmod" }],
        });
        return null;
      } catch (caught) {
        return caught as ScienceMalformedOutputError;
      }
    })();
    expect(unknown).toBeInstanceOf(ScienceMalformedOutputError);
    expect(unknown?.detail).toContain("evidence.files[0].status");

    const missingJson = (() => {
      try {
        parseEvidence({
          dirStatus: "present",
          files: [{ file: "solver-result.json", status: "present" }],
        });
        return null;
      } catch (caught) {
        return caught as ScienceMalformedOutputError;
      }
    })();
    expect(missingJson).toBeInstanceOf(ScienceMalformedOutputError);
    expect(missingJson?.detail).toContain("evidence.files[0].json");
  });

  it("recognises the VeriQ pack and keeps each claim's evidence refs", () => {
    const pack = parseEvidencePack({
      task_id: "quantum-evidence-pack",
      assumptions: [
        {
          name: "precision_epsilon",
          value: 0.0016,
          source: "chemical-accuracy scale",
          sensitivity: [0.0001, 0.01],
        },
      ],
      limitations: ["STO-3G minimal basis."],
      claims: [
        {
          text: "Qubitization walk needs 2090 T gates.",
          evidence_refs: ["resources"],
        },
        { text: "No refs here." },
      ],
    });

    expect(pack).not.toBeNull();
    expect(pack?.taskId).toBe("quantum-evidence-pack");
    expect(pack?.assumptions[0]).toEqual({
      name: "precision_epsilon",
      value: "0.0016",
      source: "chemical-accuracy scale",
      sensitivity: "[0.0001, 0.01]",
    });
    expect(pack?.limitations).toEqual(["STO-3G minimal basis."]);
    expect(pack?.claims[0].refs).toEqual(["resources"]);
    expect(pack?.claims[1].refs).toEqual([]);
  });

  it("returns null for a JSON value that is not a pack, so the panel can show raw JSON", () => {
    expect(parseEvidencePack(null)).toBeNull();
    expect(parseEvidencePack([1, 2, 3])).toBeNull();
    expect(parseEvidencePack({ solver: { best_k: 15 } })).toBeNull();
  });
});

describe("desktop factory", () => {
  it("refuses to pretend a browser page can read local runs", async () => {
    const transport = createDesktopScienceTransport();
    await expect(transport.listRuns(ROOT)).rejects.toMatchObject({
      code: "SCIENCE_DESKTOP_ONLY",
    });
    expect(mocks.invoke).not.toHaveBeenCalled();
  });

  it("uses @tauri-apps/api/core on a desktop host", async () => {
    (window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ =
      {};
    mocks.invoke.mockResolvedValue([]);
    const transport = createDesktopScienceTransport();

    await expect(transport.listRuns(ROOT)).resolves.toEqual([]);
    expect(mocks.invoke).toHaveBeenCalledWith("science_runs_list", {
      root: ROOT,
    });
  });
});
