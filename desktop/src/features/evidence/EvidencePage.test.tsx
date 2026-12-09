// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { EvidenceVerification } from "./evidenceBundle";
import { EvidencePage } from "./EvidencePage";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (_key: string, fallback: string) => fallback }),
}));

afterEach(cleanup);

const bundle = {
  schema: "dirgha.evidence-bundle/1",
  bundleId: "bundle-ui",
  createdAt: "2026-12-08T00:00:00.000Z",
  scope: "workspace/ui",
  limitations: ["Outcome not checked"],
  receipts: [
    {
      schema: "dirgha.decision-receipt/1",
      actionId: "action-ui",
      decision: "ALLOW",
      reasonCode: "ui_allow",
      issuedAt: "2026-12-08T00:00:00.000Z",
      issuer: "key:sha256:test",
      signature: { alg: "Ed25519", kid: "ui-key", value: "signature" },
    },
  ],
};

async function loadBundle() {
  const file = new File([JSON.stringify(bundle)], "evidence.json", {
    type: "application/json",
  });
  fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), {
    target: { files: [file] },
  });
  await screen.findByText("bundle-ui");
}

describe("EvidencePage", () => {
  it("starts with an explicit empty state and requires a key", () => {
    render(<EvidencePage />);
    expect(screen.getByText("No evidence bundle loaded")).toBeTruthy();
    expect(screen.getByText("No file selected")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Verify offline" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("shows a loaded bundle as unverified until offline verification succeeds", async () => {
    const verifier = vi.fn(async (): Promise<EvidenceVerification> => ({
      ok: true,
      errors: [],
      verified: 1,
    }));
    render(<EvidencePage verifier={verifier} />);
    await loadBundle();

    expect(screen.getByText("Unverified")).toBeTruthy();
    expect(screen.getByText("workspace/ui")).toBeTruthy();
    expect(screen.getByText("Outcome not checked")).toBeTruthy();
    expect(screen.getByText("action-ui")).toBeTruthy();
    expect(screen.getByText("ui_allow")).toBeTruthy();
    expect(screen.getAllByText("2026-12-08T00:00:00.000Z")).toHaveLength(2);
    expect(verifier).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Pinned Ed25519 public key"), {
      target: { value: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));

    expect(await screen.findByText("Verified")).toBeTruthy();
    expect(
      screen.getByText(
        "Bundle metadata and limitations: unsigned — not authenticated by receipt verification.",
      ),
    ).toBeTruthy();
    expect(screen.getByText("bundle-ui")).toBeTruthy();
    expect(screen.getByText("Outcome not checked")).toBeTruthy();
    expect(verifier).toHaveBeenCalledOnce();
  });

  it("shows verification failure instead of verified when the verifier refuses", async () => {
    const verifier = vi.fn(async (): Promise<EvidenceVerification> => ({
      ok: false,
      errors: [{ index: 0, errors: ["signature verification failed"] }],
      verified: 0,
    }));
    render(<EvidencePage verifier={verifier} />);
    await loadBundle();
    fireEvent.change(screen.getByLabelText("Pinned Ed25519 public key"), {
      target: { value: "-----BEGIN PUBLIC KEY-----\ntest\n-----END PUBLIC KEY-----" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Verify offline" }));

    expect(
      await screen.findByText("Not verified — verification failed"),
    ).toBeTruthy();
    expect(screen.getByText(/Receipt #1: signature verification failed/)).toBeTruthy();
    expect(screen.queryByText("Verified")).toBeNull();
  });

  it("reports malformed JSON without displaying a loaded bundle", async () => {
    render(<EvidencePage />);
    const file = new File(["{ Broken"], "broken.json", { type: "application/json" });
    fireEvent.change(screen.getByLabelText("Evidence bundle JSON file"), {
      target: { files: [file] },
    });
    await waitFor(() =>
      expect(screen.getByRole("alert").textContent).toContain("Malformed JSON"),
    );
    expect(screen.getByText("No evidence bundle loaded")).toBeTruthy();
  });
});
