import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EvidencePage } from "./EvidencePage";
import type { EvidenceBundle, EvidenceVerification } from "./evidenceBundle";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (_key: string, fallback: string, options?: Record<string, unknown>) =>
      fallback.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => String(options?.[name] ?? "")),
  }),
}));

function button(name: string | RegExp): HTMLButtonElement {
  return screen.getByRole("button", { name }) as HTMLButtonElement;
}

function status(): HTMLElement {
  return screen.getByRole("status");
}

function expectPresent(element: Element | null) {
  expect(element).not.toBeNull();
}

function expectAbsent(element: Element | null) {
  expect(element).toBeNull();
}

const bundle: EvidenceBundle = {
  schema: "dirgha.evidence-bundle/1",
  bundleId: "synthetic-test",
  createdAt: "2026-12-08T00:00:00.000Z",
  scope: null,
  limitations: [],
  receipts: [{
    schema: "dirgha.decision-receipt/1",
    actionId: "synthetic-action",
    decision: "ALLOW",
    reasonCode: "test",
    issuedAt: "2026-12-08T00:00:00.000Z",
    issuer: null,
    signature: null,
  }],
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

async function chooseFile(text = JSON.stringify(bundle), name = "synthetic.json") {
  fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), {
    target: { files: [new File([text], name, { type: "application/json" })] },
  });
  await waitFor(() => expect(button(/Export canonical JSON/).disabled).toBe(false));
}

function enterKey(value = "synthetic pinned public key") {
  fireEvent.change(screen.getByLabelText("Pinned Ed25519 public key"), {
    target: { value },
  });
}

afterEach(cleanup);

const baselineBundle = {
  schema: "dirgha.evidence-bundle/1",
  bundleId: "bundle-ui",
  createdAt: "2026-12-08T00:00:00.000Z",
  scope: "workspace/ui",
  limitations: ["Outcome not checked"],
  receipts: [{
    schema: "dirgha.decision-receipt/1",
    actionId: "action-ui",
    decision: "ALLOW",
    reasonCode: "ui_allow",
    issuedAt: "2026-12-08T00:00:00.000Z",
    issuer: "key:sha256:test",
    signature: { alg: "Ed25519", kid: "ui-key", value: "signature" },
  }],
};

async function loadBaselineBundle() {
  fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), {
    target: { files: [new File([JSON.stringify(baselineBundle)], "evidence.json", { type: "application/json" })] },
  });
  await screen.findByText("bundle-ui");
}

describe("EvidencePage", () => {
  it("starts with an explicit empty state and requires a key", () => {
    render(<EvidencePage />);
    expect(screen.getByText("No evidence bundle loaded")).toBeTruthy();
    expect(screen.getByText("No file selected")).toBeTruthy();
    expect(button("Verify offline").disabled).toBe(true);
  });

  it("shows a loaded bundle as unverified until offline verification succeeds", async () => {
    const verifier = vi.fn(async (): Promise<EvidenceVerification> => ({ ok: true, errors: [], verified: 1 }));
    render(<EvidencePage verifier={verifier} />);
    await loadBaselineBundle();
    expect(screen.getByText("Unverified")).toBeTruthy();
    expect(screen.getByText("workspace/ui")).toBeTruthy();
    expect(screen.getByText("Outcome not checked")).toBeTruthy();
    expect(screen.getByText("action-ui")).toBeTruthy();
    expect(screen.getByText("ui_allow")).toBeTruthy();
    expect(screen.getAllByText("2026-12-08T00:00:00.000Z")).toHaveLength(2);
    expect(verifier).not.toHaveBeenCalled();
    enterKey("-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----");
    fireEvent.click(button("Verify offline"));
    expect(await screen.findByText("Verified")).toBeTruthy();
    expectPresent(screen.getByText("Bundle metadata and limitations: unsigned — not authenticated by receipt verification."));
    expectPresent(screen.getByText("bundle-ui"));
    expectPresent(screen.getByText("Outcome not checked"));
    expect(verifier).toHaveBeenCalledOnce();
  });

  it("shows verification failure instead of verified when the verifier refuses", async () => {
    const verifier = vi.fn(async (): Promise<EvidenceVerification> => ({
      ok: false,
      errors: [{ index: 0, errors: ["signature verification failed"] }],
      verified: 0,
    }));
    render(<EvidencePage verifier={verifier} />);
    await loadBaselineBundle();
    enterKey("-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----");
    fireEvent.click(button("Verify offline"));
    expectPresent(await screen.findByText("Not verified — verification failed"));
    expectPresent(screen.getByText(/Receipt #1: signature verification failed/));
    expectAbsent(screen.queryByText("Verified"));
  });

  it("reports malformed JSON without displaying a loaded bundle", async () => {
    render(<EvidencePage />);
    fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), {
      target: { files: [new File(["{ Broken"], "broken.json", { type: "application/json" })] },
    });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Malformed JSON"));
    expectPresent(screen.getByText("No evidence bundle loaded"));
  });
});

describe("offline evidence verification states", () => {
  it("shows a clear alert for malformed JSON and does not enable verification", async () => {
    render(<EvidencePage />);
    fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), {
      target: { files: [new File(["{"], "broken.json")] },
    });
    expect((await screen.findByRole("alert")).textContent).toMatch(/Malformed JSON/);
    expect(status().getAttribute("data-state")).toBe("empty");
    expect(button("Verify offline").disabled).toBe(true);
    expectAbsent(screen.queryByText("Verified"));
  });

  it("never calls the verifier without a pinned key", () => {
    const verifier = vi.fn();
    render(<EvidencePage verifier={verifier} />);
    expect(button("Verify offline").disabled).toBe(true);
    expectPresent(screen.getByText("A pinned public key is required."));
    expect(verifier).not.toHaveBeenCalled();
  });

  it("announces busy state and disables verify and export while checking", async () => {
    const pending = deferred<EvidenceVerification>();
    const verifier = vi.fn(() => pending.promise);
    render(<EvidencePage verifier={verifier} />);
    await chooseFile();
    enterKey();
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));
    const currentStatus = status();
    expect(currentStatus.getAttribute("data-state")).toBe("checking");
    expect(currentStatus.getAttribute("aria-busy")).toBe("true");
    expect(button("Verifying…").disabled).toBe(true);
    expect(button(/Export canonical JSON/).disabled).toBe(true);
    await act(async () => pending.resolve({ ok: true, errors: [], verified: 1 }));
    await waitFor(() => expect(status().getAttribute("data-state")).toBe("verified"));
    expect(currentStatus.textContent).toContain("1 of 1 receipts passed offline verification.");
  });

  it("renders a partial verification as failed, never verified", async () => {
    const verifier = vi.fn(async () => ({
      ok: false,
      verified: 1,
      errors: ["checkpoint chainDigest mismatch", { index: 1, errors: ["signature verification failed"] }],
    }));
    render(<EvidencePage verifier={verifier} />);
    await chooseFile();
    enterKey();
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));
    const currentStatus = await screen.findByRole("status");
    await waitFor(() => expect(currentStatus.getAttribute("data-state")).toBe("failed"));
    expect(currentStatus.textContent).toContain("Not verified");
    expect(currentStatus.textContent).toContain("checkpoint chainDigest mismatch");
    expect(currentStatus.textContent).toContain("Receipt #2: signature verification failed");
    expectAbsent(screen.queryByText("Verified"));
  });

  it.each([
    ["inconsistent success", { ok: true, errors: [], verified: 0 }],
    ["success with errors", { ok: true, errors: ["incomplete"], verified: 1 }],
  ] as Array<[string, EvidenceVerification]>)("fails closed on an %s result", async (_name, result) => {
    render(<EvidencePage verifier={async () => result} />);
    await chooseFile();
    enterKey();
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));
    await waitFor(() => expect(status().getAttribute("data-state")).toBe("failed"));
    expectAbsent(screen.queryByText("Verified"));
  });

  it("ignores a stale verification after the pinned key changes", async () => {
    const pending = deferred<EvidenceVerification>();
    const verifier = vi.fn(() => pending.promise);
    render(<EvidencePage verifier={verifier} />);
    await chooseFile();
    enterKey();
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));
    enterKey("replacement synthetic key");
    expect(status().getAttribute("data-state")).toBe("unverified");
    await act(async () => pending.resolve({ ok: true, errors: [], verified: 1 }));
    expect(status().getAttribute("data-state")).toBe("unverified");
    expectAbsent(screen.queryByText("Verified"));
  });

  it("ignores a stale verification after importing another file", async () => {
    const pending = deferred<EvidenceVerification>();
    const verifier = vi.fn(() => pending.promise);
    render(<EvidencePage verifier={verifier} />);
    await chooseFile();
    enterKey();
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));
    await chooseFile(JSON.stringify({ ...bundle, bundleId: "replacement" }), "replacement.json");
    expectPresent(screen.getByText("replacement.json"));
    await act(async () => pending.resolve({ ok: true, errors: [], verified: 1 }));
    expect(status().getAttribute("data-state")).toBe("unverified");
    expectAbsent(screen.queryByText("Verified"));
  });

  it("ignores a stale file read after a newer file is selected", async () => {
    const first = deferred<string>();
    const firstFile = new File([], "old.json");
    Object.defineProperty(firstFile, "text", { value: () => first.promise });
    render(<EvidencePage />);
    fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), { target: { files: [firstFile] } });
    await chooseFile();
    await act(async () => first.resolve("{}"));
    expectPresent(screen.getByText("synthetic.json"));
    expectAbsent(screen.queryByRole("alert"));
    expect(button(/Export canonical JSON/).disabled).toBe(false);
  });

  it("surfaces a verifier exception as an accessible error without a success state", async () => {
    render(<EvidencePage verifier={async () => { throw new Error("local crypto unavailable"); }} />);
    await chooseFile();
    enterKey();
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));
    expect((await screen.findByRole("alert")).textContent).toContain("local crypto unavailable");
    expect(status().getAttribute("data-state")).toBe("unverified");
    expectAbsent(screen.queryByText("Verified"));
  });
});
