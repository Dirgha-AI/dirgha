import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { initI18n } from "../../app/i18n";
import type { TraceVerification } from "../controlplane/controlPlaneContract";
import { ControlPlaneError } from "../controlplane/controlPlaneClient";
import { VerifyPanelView } from "./VerifyPanel";
import type { BundleVerifier } from "./useBundleVerifier";

initI18n();

function bundle(): string {
  return JSON.stringify({
    id: "trace-1",
    publicKeyPem: "-----BEGIN PUBLIC KEY-----\nabc\n-----END PUBLIC KEY-----",
    document: {
      schemaVersion: "dirgha.lokahi-trace.v1",
      entries: [
        { verdict: "ALLOW", reason: "inside the workspace" },
        { verdict: "REFUSE", reason: "outside the workspace" },
      ],
      entryCount: 2,
    },
  });
}

const VALID: TraceVerification = {
  valid: true,
  chainValid: true,
  signatureValid: true,
  checkedCount: 2,
};

function verifier(overrides: Partial<BundleVerifier> = {}): BundleVerifier {
  return {
    configured: true,
    running: false,
    result: null,
    tampered: null,
    error: null,
    verify: vi.fn(),
    verifyTampered: vi.fn(),
    reset: vi.fn(),
    ...overrides,
  };
}

function paste(text: string) {
  fireEvent.change(screen.getByLabelText("Bundle JSON"), {
    target: { value: text },
  });
}

describe("VerifyPanelView", () => {
  afterEach(cleanup);

  it("verifies a pasted record with the key the record carries", () => {
    const verify = vi.fn();
    render(<VerifyPanelView verifier={verifier({ verify })} />);

    paste(bundle());
    fireEvent.click(screen.getByRole("button", { name: "Verify bundle" }));

    expect(verify).toHaveBeenCalledTimes(1);
    const [document, key] = verify.mock.calls[0] as [
      Record<string, unknown>,
      string,
    ];
    expect(document.schemaVersion).toBe("dirgha.lokahi-trace.v1");
    expect(key).toContain("BEGIN PUBLIC KEY");
    expect(
      (screen.getByLabelText("Public key (PEM, optional)") as HTMLTextAreaElement)
        .value,
    ).toContain("BEGIN PUBLIC KEY");
  });

  it("refuses to send a paste that is not a bundle", () => {
    const verify = vi.fn();
    render(<VerifyPanelView verifier={verifier({ verify })} />);

    paste("{ nope");
    fireEvent.click(screen.getByRole("button", { name: "Verify bundle" }));

    expect(verify).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain("That is not JSON");
  });

  it("drops the parse complaint as soon as the paste is edited", () => {
    const verify = vi.fn();
    render(<VerifyPanelView verifier={verifier({ verify })} />);

    paste("{ nope");
    fireEvent.click(screen.getByRole("button", { name: "Verify bundle" }));
    expect(screen.getByRole("alert").textContent).toContain("That is not JSON");

    // The complaint described the old text; it must not survive the edit.
    paste(bundle());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("reports chain, signature and the verdicts the bundle records", () => {
    render(<VerifyPanelView verifier={verifier({ result: VALID })} />);

    paste(bundle());
    fireEvent.click(screen.getByRole("button", { name: "Verify bundle" }));

    expect(screen.getByText("Chain and signature hold")).toBeTruthy();
    expect(screen.getByText("chain ok")).toBeTruthy();
    expect(screen.getByText("signature ok")).toBeTruthy();
    expect(screen.getByText("2 of 2 entries checked.")).toBeTruthy();
    expect(screen.getByText("Verdicts this bundle records")).toBeTruthy();
    expect(screen.getByText("ALLOW")).toBeTruthy();
    expect(screen.getByText("REFUSE")).toBeTruthy();
  });

  it("shows a broken chain at the entry that failed", () => {
    render(
      <VerifyPanelView
        verifier={verifier({
          result: {
            valid: false,
            chainValid: false,
            signatureValid: false,
            checkedCount: 1,
            failedIndex: 0,
            reason: "chain_broken_at_entry_1",
          },
        })}
      />,
    );

    paste(bundle());
    fireEvent.click(screen.getByRole("button", { name: "Verify bundle" }));

    expect(screen.getByText("This bundle does not verify")).toBeTruthy();
    expect(screen.getByText("chain broken at entry #1")).toBeTruthy();
    expect(screen.getByText("signature not proven")).toBeTruthy();
  });

  it("says the answer is for a tampered copy, and names the change", () => {
    render(
      <VerifyPanelView
        verifier={verifier({
          result: { ...VALID, valid: false, chainValid: false },
          tampered: {
            document: {},
            entryIndex: 0,
            field: "reason",
            before: "inside the workspace",
            after: "inside the workspace — altered after signing",
          },
        })}
      />,
    );

    paste(bundle());
    fireEvent.click(screen.getByRole("button", { name: "Verify a tampered copy" }));

    expect(screen.getByText(/deliberately mutated copy/)).toBeTruthy();
    expect(screen.getByText(/“reason”/)).toBeTruthy();
    expect(screen.getByText(/inside the workspace — altered after signing/)).toBeTruthy();
  });

  it("passes the tamper request to the verifier", () => {
    const verifyTampered = vi.fn();
    render(<VerifyPanelView verifier={verifier({ verifyTampered })} />);

    paste(bundle());
    fireEvent.click(screen.getByRole("button", { name: "Verify a tampered copy" }));

    expect(verifyTampered).toHaveBeenCalledTimes(1);
  });

  it("explains that no connection is configured instead of offering a dead button", () => {
    render(<VerifyPanelView verifier={verifier({ configured: false })} />);

    expect(screen.getByRole("status").textContent).toContain(
      "no connection configured",
    );
    expect(
      (screen.getByRole("button", { name: "Verify bundle" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("surfaces the control plane's answer when verification fails", () => {
    render(
      <VerifyPanelView
        verifier={verifier({
          error: new ControlPlaneError("unreachable", "Nothing is listening.", undefined),
        })}
      />,
    );

    expect(screen.getByRole("alert").textContent).toBe("Nothing is listening.");
  });
});
