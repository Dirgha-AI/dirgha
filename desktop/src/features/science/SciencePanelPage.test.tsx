/**
 * Panel tests (dirgha-M37): a FakeScienceTransport drives every visible state.
 * The proof points are the truthful ones — no default root, a verified badge
 * only after a real verify answer, and named errors quoted verbatim.
 */

import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __setLocaleForTests, initI18n } from "../../app/i18n";
import {
  ScienceBridgeError,
  type ScienceEvidence,
  type ScienceRunDetail,
  type ScienceRunEntry,
  type ScienceTransport,
  type ScienceVerifyResult,
} from "./scienceTransport";
import { SciencePanelPage } from "./SciencePanelPage";

const ROOT = "/workspace/packages/science-kit/science-runs";
const TASK = "qft";
const RUN = "20261201T120000-abc123";

function runRow(overrides: Partial<ScienceRunEntry> = {}): ScienceRunEntry {
  return {
    task: TASK,
    run: RUN,
    scheme: "unsigned-dev",
    head: "dda5a4a2deadbeef",
    error: null,
    ...overrides,
  };
}

function detailFixture(): ScienceRunDetail {
  return {
    manifest: {
      task_id: TASK,
      task_sha256: "task-hash-abc",
      evaluator_sha256: "eval-hash-123",
      spec_sha256: "spec-hash-xyz",
      agent: "none/baseline",
      model: "none",
      science_kit_version: "0.1.0",
    },
    receipt: {
      scheme: "unsigned-dev",
      head_hash: "dda5a4a2deadbeef",
      last_seq: 1,
      issued_at: "2026-12-01T12:00:00+00:00",
      signature: null,
    },
    events: [
      { seq: 0, type: "task_loaded", payload: { task_id: TASK } },
      { seq: 1, type: "budget", payload: { tokens: 0, usd: 0 } },
    ],
  };
}

/**
 * Synthetic evidence fixture mirroring the shapes the science-kit actually
 * writes: `evidence/solver-result.json` and `posthoc.json` from
 * `science_kit/loop.py`, and the external VeriQ pack from
 * `science_kit/evidence.py` / `examples/quantum-pack/evidence.json`.
 * Values are illustrative, not a real run.
 */
function evidenceFixture(): ScienceEvidence {
  return {
    dirStatus: "present",
    files: [
      {
        file: "solver-result.json",
        status: "present",
        json: {
          task_id: TASK,
          worker: "deterministic-cpu",
          baseline_score: 0.5,
          best_score: 0.75,
          steps: 3,
          budget_exceeded: null,
        },
      },
      { file: "ablations.json", status: "absent" },
      {
        file: "posthoc.json",
        status: "present",
        json: { attempts: 3, delta_vs_baseline: 0.25, best_step: 2 },
      },
      {
        file: "evidence.json",
        status: "present",
        json: {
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
          ],
        },
      },
      { file: "robin-summary.json", status: "absent" },
    ],
  };
}

class FakeScienceTransport implements ScienceTransport {
  entries: ScienceRunEntry[] = [runRow()];
  detail: ScienceRunDetail = detailFixture();
  evidence: ScienceEvidence = evidenceFixture();
  listError: unknown = null;
  detailError: unknown = null;
  evidenceError: unknown = null;
  verifyResult: ScienceVerifyResult = {
    ok: true,
    errors: [],
    headHash: "dda5a4a2deadbeef",
  };
  verifyError: unknown = null;
  listed: string[] = [];
  read: Array<[string, string, string]> = [];
  evidenced: Array<[string, string, string]> = [];
  verified: Array<[string, string, string]> = [];

  async listRuns(root: string): Promise<ScienceRunEntry[]> {
    this.listed.push(root);
    if (this.listError) throw this.listError;
    return this.entries;
  }

  async readRun(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceRunDetail> {
    this.read.push([root, task, run]);
    if (this.detailError) throw this.detailError;
    return this.detail;
  }

  async readEvidence(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceEvidence> {
    this.evidenced.push([root, task, run]);
    if (this.evidenceError) throw this.evidenceError;
    return this.evidence;
  }

  async verifyRun(
    root: string,
    task: string,
    run: string,
  ): Promise<ScienceVerifyResult> {
    this.verified.push([root, task, run]);
    if (this.verifyError) throw this.verifyError;
    return this.verifyResult;
  }
}

function renderPanel(transport: FakeScienceTransport) {
  return render(
    <SciencePanelPage transport={transport} pickRoot={async () => ROOT} />,
  );
}

async function chooseRoot() {
  fireEvent.click(screen.getByRole("button", { name: /Choose runs folder/ }));
  return screen.findByText(RUN);
}

async function openDetail() {
  fireEvent.click((await chooseRoot()).closest("button")!);
  return screen.findByText("task_loaded");
}

beforeEach(() => {
  initI18n();
  __setLocaleForTests("en");
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("science panel states", () => {
  it("requires a picked root and invents no default path", () => {
    const transport = new FakeScienceTransport();
    renderPanel(transport);

    expect(screen.getByText("Choose a runs folder")).toBeTruthy();
    expect(
      screen.getByText(/There is no default path/),
    ).toBeTruthy();
    expect(transport.listed).toEqual([]);
  });

  it("renders a run row, then its detail, and only verifies on request", async () => {
    const transport = new FakeScienceTransport();
    renderPanel(transport);

    const runLabel = await chooseRoot();
    expect(transport.listed).toEqual([ROOT]);
    expect(screen.getByText(TASK)).toBeTruthy();
    expect(screen.getByText(/unsigned-dev · dda5a4a2dead…/)).toBeTruthy();
    // No verify answer yet: the badge must say Unknown, not Verified.
    expect(screen.getAllByText("Unknown").length).toBeGreaterThan(0);
    expect(screen.queryByText("Verified")).toBeNull();
    expect(transport.verified).toEqual([]);

    fireEvent.click(runLabel.closest("button")!);
    expect(await screen.findByText("task_loaded")).toBeTruthy();
    expect(transport.read).toEqual([[ROOT, TASK, RUN]]);
    expect(screen.getByText("eval-hash-123")).toBeTruthy();
    expect(screen.getByText("tokens")).toBeTruthy();
    // Timeline order is the seq order the bridge returned.
    const events = screen.getAllByText(/^(task_loaded|budget)$/);
    expect(events.map((node) => node.textContent)).toEqual([
      "task_loaded",
      "budget",
    ]);
    // The evidence viewer is live in this slice: the pack's assumption renders.
    expect(await screen.findByText("precision_epsilon")).toBeTruthy();
    expect(transport.evidenced).toEqual([[ROOT, TASK, RUN]]);

    fireEvent.click(screen.getByRole("button", { name: /Verify run/ }));
    expect(await screen.findByText(/Verified: the chain and receipt agree/)).toBeTruthy();
    expect(transport.verified).toEqual([[ROOT, TASK, RUN]]);
    expect(screen.getAllByText("Verified").length).toBeGreaterThan(0);
    expect(screen.queryAllByText("Unknown").length).toBe(0);
  });

  it("quotes the verifier's named errors verbatim", async () => {
    const transport = new FakeScienceTransport();
    transport.verifyResult = {
      ok: false,
      errors: ["event 2: prev_hash chain broken", "chain head mismatch vs receipt"],
      headHash: "abc123",
    };
    renderPanel(transport);
    await openDetail();

    fireEvent.click(screen.getByRole("button", { name: /Verify run/ }));

    expect(await screen.findByText("Verification failed.")).toBeTruthy();
    expect(screen.getByText("event 2: prev_hash chain broken")).toBeTruthy();
    expect(screen.getByText("chain head mismatch vs receipt")).toBeTruthy();
  });

  it("renders a refused verify as its named code and sentence", async () => {
    const transport = new FakeScienceTransport();
    transport.verifyError = new ScienceBridgeError(
      "SCIENCE_PATH_ESCAPE",
      "the verify target resolves outside the chosen runs folder",
    );
    renderPanel(transport);
    await openDetail();

    fireEvent.click(screen.getByRole("button", { name: /Verify run/ }));

    expect(
      await screen.findByText(
        "SCIENCE_PATH_ESCAPE: the verify target resolves outside the chosen runs folder",
      ),
    ).toBeTruthy();
  });

  it("renders an empty runs folder as a designed empty state", async () => {
    const transport = new FakeScienceTransport();
    transport.entries = [];
    renderPanel(transport);

    fireEvent.click(screen.getByRole("button", { name: /Choose runs folder/ }));
    expect(await screen.findByText("No runs in this folder")).toBeTruthy();
    expect(screen.getByText(/receipt.json/)).toBeTruthy();
  });

  it("renders a refused list as the named error, not an empty folder", async () => {
    const transport = new FakeScienceTransport();
    transport.listError = new ScienceBridgeError(
      "SCIENCE_ROOT_NOT_FOUND",
      "the chosen runs folder could not be opened",
    );
    renderPanel(transport);

    fireEvent.click(screen.getByRole("button", { name: /Choose runs folder/ }));
    expect(await screen.findByText("The runs folder was refused")).toBeTruthy();
    expect(
      screen.getByText(
        "SCIENCE_ROOT_NOT_FOUND: the chosen runs folder could not be opened",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("No runs in this folder")).toBeNull();
  });

  it("renders an unreadable run detail with its named error", async () => {
    const transport = new FakeScienceTransport();
    transport.detailError = new ScienceBridgeError(
      "SCIENCE_MALFORMED_JSON",
      "events.jsonl line 2 is not valid JSON",
    );
    renderPanel(transport);
    await chooseRoot();
    fireEvent.click(screen.getByText(RUN).closest("button")!);

    expect(await screen.findByText("This run could not be read")).toBeTruthy();
    expect(
      screen.getByText("SCIENCE_MALFORMED_JSON: events.jsonl line 2 is not valid JSON"),
    ).toBeTruthy();
  });

  it("renders assumptions, limitations, claims and their evidence refs", async () => {
    const transport = new FakeScienceTransport();
    renderPanel(transport);
    await openDetail();

    expect(await screen.findByText("precision_epsilon")).toBeTruthy();
    expect(screen.getByText("value: 0.0016")).toBeTruthy();
    expect(screen.getByText("sensitivity: [0.0001, 0.01]")).toBeTruthy();
    expect(screen.getByText("source: chemical-accuracy scale")).toBeTruthy();
    expect(screen.getByText("STO-3G minimal basis.")).toBeTruthy();
    expect(
      screen.getByText("Qubitization walk needs 2090 T gates."),
    ).toBeTruthy();
    // The claim's ref is link-styled text, not a fake navigation target.
    expect(screen.getByText("resources")).toBeTruthy();
    expect(screen.getByText("refs:")).toBeTruthy();
    // Presence is spelled out for every fixed file.
    expect(screen.getAllByText("present").length).toBeGreaterThan(0);
    expect(screen.getAllByText("absent").length).toBeGreaterThan(0);
    expect(transport.evidenced).toEqual([[ROOT, TASK, RUN]]);
  });

  it("shows a malformed evidence file's named error while the others still render", async () => {
    const transport = new FakeScienceTransport();
    transport.evidence.files[2] = {
      file: "posthoc.json",
      status: "malformed",
      error: "SCIENCE_MALFORMED_JSON",
    };
    renderPanel(transport);
    await openDetail();

    expect(await screen.findByText("SCIENCE_MALFORMED_JSON")).toBeTruthy();
    // The neighbouring pack still renders its real fields.
    expect(screen.getByText("STO-3G minimal basis.")).toBeTruthy();
    expect(screen.getByText("malformed")).toBeTruthy();
  });

  it("renders a named empty state when no evidence file is present", async () => {
    const transport = new FakeScienceTransport();
    transport.evidence = {
      dirStatus: "absent",
      files: [
        { file: "solver-result.json", status: "absent" },
        { file: "ablations.json", status: "absent" },
        { file: "posthoc.json", status: "absent" },
        { file: "evidence.json", status: "absent" },
        { file: "robin-summary.json", status: "absent" },
      ],
    };
    renderPanel(transport);
    await openDetail();

    expect(
      await screen.findByText(/No fixed evidence file is present in this run/),
    ).toBeTruthy();
    expect(screen.queryByText("Assumptions")).toBeNull();
  });

  it("falls back to labelled raw JSON for an unrecognised pack shape", async () => {
    const transport = new FakeScienceTransport();
    transport.evidence.files[3] = {
      file: "evidence.json",
      status: "present",
      json: { solver: { best_k: 15 } },
    };
    renderPanel(transport);
    await openDetail();

    expect(
      (await screen.findAllByText(/unrecognised fields are not interpreted/))
        .length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText(/best_k/).length).toBeGreaterThan(0);
    // No invented assumptions/claims from a shape the kit does not emit.
    expect(screen.queryByText("Assumptions")).toBeNull();
  });
});
