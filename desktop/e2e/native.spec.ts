import { test, expect } from "@playwright/test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { requiredHarnessEnv } from "./harnessEnv";
import {
  actionDigest,
  NATIVE_ARTIFACT_NAME,
  NATIVE_PROMPT,
  NATIVE_RECEIPT_SCHEMA,
  WebDriverClient,
} from "./nativeHarness";

function requiredEnv(name: Parameters<typeof requiredHarnessEnv>[0]): string {
  return requiredHarnessEnv(name, process.env, "run scripts/run-native-e2e.mjs");
}

test("native launch to approved receipt", async ({}, testInfo) => {
  test.setTimeout(120_000);
  const driver = new WebDriverClient({
    baseUrl: requiredEnv("DIRGHA_NATIVE_DRIVER_URL"),
    application: requiredEnv("DIRGHA_NATIVE_APP_BINARY"),
  });
  const statePath = requiredEnv("DIRGHA_NATIVE_STUB_STATE");
  const workspace = requiredEnv("DIRGHA_NATIVE_WORKSPACE");

  try {
    await driver.createSession();
    await driver.waitForReady();
    const native = await driver.execute<{
      tauri: boolean;
      webdriver: boolean;
      title: string;
      userAgent: string;
    }>(`return {
      tauri: typeof window !== "undefined" && "__TAURI_INTERNALS__" in window,
      webdriver: navigator.webdriver === true,
      title: document.title,
      userAgent: navigator.userAgent,
    };`);
    expect(native.tauri, "the window must expose Tauri IPC").toBe(true);
    expect(native.webdriver, "the window must be WebDriver-controlled").toBe(true);
    // WebKitWebDriver on this host reports an empty native title; the smoke
    // contract is Tauri IPC + controlled UI + receipt, not the window chrome.
    expect(typeof (await driver.title())).toBe("string");

    const initialBody = await driver.execute<string>(
      "return document.body ? document.body.innerText : '';",
    );
    const initialLocation = await driver.execute<string>("return location.href;");
    await writeFileSync(testInfo.outputPath("native-initial-body.txt"), initialBody);
    await writeFileSync(testInfo.outputPath("native-initial-location.txt"), initialLocation);
    await writeFileSync(
      testInfo.outputPath("native-initial.png"),
      await driver.screenshot(),
    );

    await driver.waitForText("Native smoke workspace");
    await driver.waitForText("Desktop host");
    await writeFileSync(
      testInfo.outputPath("native-ready.png"),
      await driver.screenshot(),
    );

    // The harness gives the app a fresh HOME, so a first launch has no
    // telemetry answer and the consent dialog covers the shell. Answer it as
    // a user would (the default-off choice) instead of seeding a consent
    // record behind the app.
    const consentDismiss = await driver.waitForElementOrNull(
      "xpath",
      `//button[normalize-space(.)='Keep usage data off']`,
      15_000,
    );
    if (consentDismiss) {
      await driver.waitEnabled(consentDismiss);
      await driver.click(consentDismiss);
      await writeFileSync(
        testInfo.outputPath("native-consent-dismissed.png"),
        await driver.screenshot(),
      );
    }

    await driver.clickButton("New Session");
    const composer = await driver.waitForElement("css selector", "#turn-prompt");
    await driver.waitEnabled(composer);
    await driver.clearAndType(composer, NATIVE_PROMPT);
    const run = await driver.waitForElement(
      "css selector",
      `button[aria-label='Run turn']`,
    );
    await driver.waitEnabled(run);
    await driver.click(run);

    const allow = await driver.waitForElement(
      "xpath",
      `//button[normalize-space(.)='Allow once']`,
    );
    await driver.waitEnabled(allow);
    await writeFileSync(
      testInfo.outputPath("native-approval.png"),
      await driver.screenshot(),
    );
    await driver.click(allow);

    await driver.waitForElement(
      "css selector",
      `[data-receipt='recorded']`,
    );
    await writeFileSync(
      testInfo.outputPath("native-approved.png"),
      await driver.screenshot(),
    );

    const state = JSON.parse(readFileSync(statePath, "utf8"));
    expect(state.source).toBe("native-e2e-stub");
    expect(state.simulated).toBe(true);
    expect(state.threads).toHaveLength(1);
    expect(state.turns[0].status).toBe("completed");
    expect(state.approvals[0].status).toBe("approved_once");
    expect(state.artifacts).toHaveLength(1);
    expect(state.artifacts[0].name).toBe(NATIVE_ARTIFACT_NAME);
    expect(state.receiptPath).toBe(
      join(requiredEnv("DIRGHA_NATIVE_STUB_ARTIFACT_DIR"), NATIVE_ARTIFACT_NAME),
    );

    const receipt = JSON.parse(readFileSync(state.receiptPath, "utf8"));
    expect(receipt.schema).toBe(NATIVE_RECEIPT_SCHEMA);
    expect(receipt.simulated).toBe(true);
    expect(receipt.source).toBe("native-e2e-stub");
    expect(receipt.approvalId).toBe(state.approvals[0].id);
    expect(receipt.threadId).toBe(state.threads[0].id);
    expect(receipt.turnId).toBe(state.turns[0].id);
    expect(receipt.decision).toBe("ALLOW");
    expect(receipt.actionDigest).toBe(actionDigest(receipt.action));

    const evidence = {
      schema: "dirgha.native-e2e-evidence/1",
      native,
      workspace,
      statePath,
      receiptPath: state.receiptPath,
      receipt,
      thread: state.threads[0],
      turn: state.turns[0],
      approval: state.approvals[0],
      artifact: state.artifacts[0],
      limitations: [
        "The control plane and model are deterministic local stubs.",
        "The receipt is simulated test evidence, not a production signature.",
        "No real model, network, or product tool execution is proven.",
      ],
    };
    const evidenceText = `${JSON.stringify(evidence, null, 2)}\n`;
    writeFileSync(testInfo.outputPath("native-evidence.json"), evidenceText);
    await testInfo.attach("native-evidence", {
      body: evidenceText,
      contentType: "application/json",
    });
  } finally {
    await driver.quit();
  }
});
