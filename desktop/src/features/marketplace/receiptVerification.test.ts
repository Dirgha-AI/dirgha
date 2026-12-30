import { describe, expect, it } from "vitest";

import { verifyReceiptOffline } from "./receiptVerification";
import { makeReceipts } from "./__tests__/fixtures";

describe("offline receipt verification", () => {
  it("reports legacy-unchecked without a trust store instead of a green check", () => {
    const receipt = makeReceipts().receipts[0]!;
    const result = verifyReceiptOffline(receipt);
    expect(result.status).toBe("legacy-unchecked");
    expect(result.errors).toEqual([]);
    expect(result.note).toContain("not checked");
  });

  it("verifies only when a trust store names the signer key and a digest exists", () => {
    const receipt = makeReceipts().receipts[0]!;
    const result = verifyReceiptOffline(receipt, { trustedKeyIds: ["key_1"] });
    expect(result.status).toBe("verified");
    expect(result.note).toContain("key_1");
    const untrusted = verifyReceiptOffline(receipt, { trustedKeyIds: ["other"] });
    expect(untrusted.status).toBe("legacy-unchecked");
  });

  it("fails a receipt the service marked failed or that is structurally broken", () => {
    const failed = { ...makeReceipts().receipts[0]!, status: "failed" as const };
    expect(verifyReceiptOffline(failed).status).toBe("failed");
    const broken = { ...makeReceipts().receipts[0]!, receiptId: "" };
    const result = verifyReceiptOffline(broken);
    expect(result.status).toBe("failed");
    expect(result.errors).toContain("Receipt id is missing.");
  });
});
