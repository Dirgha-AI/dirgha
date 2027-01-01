import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { COLD_START_BUDGET_MS, WORKFLOWS, finalizeWorkflow } from "./metrics.mjs";
import { MAIN_PROMPT, MAIN_REPLY } from "./scenario.mjs";

const EMPTY_PROBE = { latency: [], frameDrops: 0, dropGaps: [], maxFrameGap: 0, rejections: [], errors: [] };
async function waitForShell(page) {
  await page.locator("#turn-prompt").waitFor({ timeout: 25000 });
  await page.getByRole("region", { name: "Conversation" }).waitFor({ timeout: 25000 });
}
async function typePrompt(page, ctx, text) {
  const composer = page.locator("#turn-prompt");
  await composer.click(); await ctx.startFrames();
  await page.keyboard.type(text, { delay: 25 });
  await ctx.stopFrames(); await composer.press("Enter");
}
async function openGeneralSettings(page) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Settings" });
  await dialog.waitFor({ timeout: 10000 });
  await dialog.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "General", exact: true }).click();
  await dialog.getByRole("heading", { name: "Application updates" }).waitFor({ timeout: 10000 });
  return dialog;
}
const captureCalls = (page) => page.evaluate(() => window.__captureRuntime?.calls ?? []);
const captureDecisions = (page) => page.evaluate(() => window.__captureRuntime?.approvalDecisions ?? []);

const RUNNERS = {
  "cold-start": async (page, ctx) => {
    await ctx.open("cold-start");
    await page.getByText("Get to your first chat").waitFor({ timeout: 15000 });
    await page.getByRole("heading", { name: /Connect a model or Ollama/ }).waitFor({ timeout: 15000 });
    const readyAt = await page.evaluate(() => window.__captureProbe?.firstReadyAt ?? null);
    const interactive = await page.getByRole("button", { name: "Set up a model", exact: true }).first().isEnabled().catch(() => false);
    await ctx.shot("onboarding");
    ctx.assert("cold_start_under_3s", typeof readyAt === "number" && readyAt < COLD_START_BUDGET_MS && interactive, { firstReadyAtMs: readyAt, budgetMs: COLD_START_BUDGET_MS, interactive });
  },
  "model-switch": async (page, ctx) => {
    await ctx.open("model-switch"); await waitForShell(page);
    const trigger = page.getByRole("button", { name: /Model for this chat/ });
    await trigger.click(); await page.getByRole("option", { name: /fake-reasoner/ }).click();
    await page.getByRole("button", { name: "Apply", exact: true }).click();
    await page.getByRole("button", { name: /Model for this chat: fake-reasoner/ }).waitFor({ timeout: 10000 });
    const label = await trigger.getAttribute("aria-label");
    ctx.assert("model_switch_applied", Boolean(label?.includes("fake-reasoner")), { label });
    await ctx.shot("model-switched");
    await typePrompt(page, ctx, "hello from the switched model");
    await page.getByText(/FAKEMODEL\[fake-reasoner\]/).waitFor({ timeout: 10000 });
    const calls = await captureCalls(page);
    ctx.assert("fake_endpoint_received_model", Boolean(calls.find((call) => call.kind === "turn" && call.model === "fake-reasoner" && call.prompt.includes("hello from the switched model"))), { calls });
    await ctx.shot("reply");
  },
  "file-drop": async (page, ctx) => {
    await ctx.open("file-drop"); await waitForShell(page);
    await page.getByRole("button", { name: "Attach workspace files" }).click();
    const chip = page.getByLabel("Attached context files");
    await chip.waitFor({ timeout: 10000 }); const chipText = await chip.innerText();
    ctx.assert("attachment_chip_visible", chipText.includes("notes.txt"), { chipText });
    await ctx.shot("attached");
    await typePrompt(page, ctx, "summarize notes.txt");
    await page.getByText(/FAKEMODEL\[fake-fast\] saw attached file notes\.txt/).waitFor({ timeout: 10000 });
    const calls = await captureCalls(page);
    ctx.assert("fake_endpoint_received_attachment", Boolean(calls.find((call) => call.kind === "turn" && call.prompt.includes("Attached workspace context") && call.prompt.includes("notes.txt"))), { calls });
    await page.evaluate(() => { const target = document.querySelector("#turn-prompt")?.closest("form, section, div") ?? document.body; const transfer = new DataTransfer(); transfer.items.add(new File(["dropped"], "dropped.txt", { type: "text/plain" })); for (const type of ["dragenter", "dragover", "drop"]) target.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer })); });
    await page.waitForTimeout(300);
    const droppedText = await page.evaluate(() => document.querySelector('[aria-label="Attached context files"]')?.textContent ?? "");
    ctx.assert("file_drop_handler_present", droppedText.includes("dropped.txt"), { droppedText, note: "Desktop shell has no drag/drop handler; the attach-workspace-files control is the shipped path." });
    await ctx.shot("reply");
  },
  "approval-drawer": async (page, ctx) => {
    await ctx.open("approval-drawer"); await waitForShell(page);
    const card = page.locator('[aria-label="Approval required"][data-state="pending"]');
    await card.waitFor({ timeout: 10000 }); const cardText = await card.innerText();
    ctx.assert("approval_drawer_fires", cardText.includes("rm -rf build") && cardText.includes("Remove the build directory"), { cardText });
    await ctx.shot("pending");
    await card.getByRole("button", { name: "Allow once" }).click();
    await page.getByText("Allowed once").first().waitFor({ timeout: 10000 });
    const decisions = await captureDecisions(page);
    ctx.assert("approval_decision_recorded", decisions.includes("approved_once"), { decisions });
    await ctx.shot("allowed");
  },
  "diff-view": async (page, ctx) => {
    await ctx.open("diff-view"); await waitForShell(page);
    await page.getByRole("button", { name: "Review", exact: true }).click();
    const review = page.getByRole("region", { name: "Diff review" });
    await review.waitFor({ timeout: 15000 }); await review.getByText(/alpha hunk 1 line/).first().waitFor({ timeout: 10000 });
    const hunks = await page.locator("[data-hunk-key]").count();
    ctx.assert("diff_renders_hunks", hunks >= 6 && (await page.getByText("src/app.ts").count()) >= 1, { hunks });
    await ctx.shot("diff");
    await review.hover(); await ctx.startFrames();
    for (let index = 0; index < 14; index += 1) { await page.mouse.wheel(0, 80); await page.waitForTimeout(20); }
    await ctx.stopFrames(); await page.waitForTimeout(60);
    const scrollTop = await page.evaluate(() => Math.max(0, ...[...document.querySelectorAll("*")].map((element) => element.scrollTop)));
    ctx.assert("diff_scrolled", scrollTop > 0, { scrollTop });
    await ctx.shot("scrolled");
  },
  "transcript-export": async (page, ctx) => {
    await ctx.open("transcript-export"); await waitForShell(page);
    const download = await ctx.download("transcript.md", () => page.getByRole("button", { name: "Export", exact: true }).click());
    const markdown = readFileSync(download.file, "utf8");
    ctx.assert("transcript_md_valid", download.suggestedFilename.endsWith(".md") && markdown.includes("**Prompt**") && markdown.includes(MAIN_PROMPT) && markdown.includes(MAIN_REPLY) && markdown.includes("### assistant_message"), { filename: download.suggestedFilename, bytes: markdown.length });
    await ctx.shot("exported");
  },
  "update-toggle": async (page, ctx) => {
    await ctx.open("update-toggle"); await waitForShell(page);
    await page.evaluate(() => localStorage.removeItem("dirgha.desktop.updates.autoCheck.v1"));
    await ctx.open("update-toggle"); await waitForShell(page);
    let dialog = await openGeneralSettings(page);
    const checkbox = dialog.getByRole("checkbox", { name: /Check for updates automatically once a day/ });
    await checkbox.waitFor({ timeout: 10000 }); const offByDefault = !(await checkbox.isChecked());
    ctx.assert("update_toggle_off_by_default", offByDefault, { checked: !offByDefault });
    await checkbox.scrollIntoViewIfNeeded(); await ctx.shot("off");
    await checkbox.check();
    await page.waitForFunction(() => { const raw = localStorage.getItem("dirgha.desktop.updates.autoCheck.v1"); return raw ? JSON.parse(raw).enabled === true : false; }, undefined, { timeout: 10000 });
    await ctx.open("update-toggle"); await waitForShell(page);
    dialog = await openGeneralSettings(page);
    const persistedBox = dialog.getByRole("checkbox", { name: /Check for updates automatically once a day/ });
    await persistedBox.waitFor({ timeout: 10000 }); const persisted = await persistedBox.isChecked();
    ctx.assert("update_toggle_persists", persisted, { persisted });
    await persistedBox.scrollIntoViewIfNeeded(); await ctx.shot("persisted");
  },
  "session-sidebar": async (page, ctx) => {
    await ctx.open("session-sidebar"); await waitForShell(page);
    const history = page.getByRole("navigation", { name: "Session history" });
    const rows = history.getByRole("button", { name: /Open Session / });
    await rows.first().waitFor({ timeout: 10000 }); const listed = await rows.count();
    ctx.assert("sidebar_lists_sessions", listed >= 2, { listed });
    await ctx.shot("listed");
    await history.getByRole("button", { name: "Open Session Second session" }).click();
    await page.getByRole("heading", { name: "Second session" }).waitFor({ timeout: 10000 });
    const conversation = page.getByRole("region", { name: "Conversation" });
    await conversation.getByText("Reply from the second session.").waitFor({ timeout: 10000 });
    ctx.assert("session_switch_renders", (await conversation.innerText()).includes("Reply from the second session."));
    await ctx.shot("switched");
  },
  "subagent-tree": async (page, ctx) => {
    await ctx.open("subagent-tree"); await waitForShell(page);
    const tree = page.getByRole("region", { name: "Subagents" });
    await tree.waitFor({ timeout: 10000 }); const text = await tree.innerText();
    const child = tree.getByRole("button", { name: /Subagent: scan fixtures/ });
    ctx.assert("tree_renders_cleanly", text.includes("2 child Sessions") && (await child.isVisible()) && (await tree.getByRole("button", { name: /Subagent: verify capture/ }).isVisible()), { text });
    await ctx.shot("tree");
    await child.click();
    await page.getByRole("heading", { name: "Subagent: scan fixtures" }).waitFor({ timeout: 10000 });
    await page.getByRole("region", { name: "Conversation" }).getByText("Child session reply.").waitFor({ timeout: 10000 });
    ctx.assert("subagent_click_opens_child", true, { opened: "thread-child" });
    await ctx.shot("child");
  },
  "export-json": async (page, ctx) => {
    await ctx.open("export-json"); await waitForShell(page);
    await page.keyboard.press("Control+k");
    const search = page.locator('input[aria-label="Search commands"]');
    await search.waitFor({ timeout: 10000 }); await search.fill("Export transcript as JSON");
    const option = page.getByRole("option", { name: /Export transcript as JSON/ });
    await option.waitFor({ timeout: 10000 });
    const download = await ctx.download("transcript.json", () => option.click());
    const parsed = JSON.parse(readFileSync(download.file, "utf8"));
    ctx.assert("transcript_json_valid", download.suggestedFilename.endsWith(".json") && Array.isArray(parsed.turns) && parsed.turns.some((turn) => turn.prompt === MAIN_PROMPT && turn.items.some((item) => item.summary === MAIN_REPLY)), { filename: download.suggestedFilename, turns: parsed.turns?.length ?? null });
    await ctx.shot("exported");
  },
};

export async function runWorkflows({ page, baseUrl, modelBase, outDir, errors, only, videoStartedMs = Date.now() }) {
  const defs = only?.length ? WORKFLOWS.filter((workflow) => only.includes(workflow.id)) : WORKFLOWS;
  const results = [];
  for (const def of defs) {
    const startedAt = new Date().toISOString(); const startedMs = Date.now();
    const consoleStart = errors.console.length; const pageErrorStart = errors.pageErrors.length;
    const shots = []; const assertions = {}; let failure = null;
    const shot = async (step) => {
      const file = path.join(outDir, "screenshots", def.id, `${String(shots.length + 1).padStart(2, "0")}-${step}.png`);
      mkdirSync(path.dirname(file), { recursive: true }); await page.screenshot({ path: file }); shots.push(path.relative(outDir, file)); return file;
    };
    const ctx = {
      open: (scenario) => page.goto(`${baseUrl}/harness/desktop-capture/index.html?scenario=${scenario}&modelBase=${encodeURIComponent(modelBase)}`, { waitUntil: "domcontentloaded" }),
      shot, assert: (name, pass, detail) => { assertions[name] = { pass: Boolean(pass), ...(detail !== undefined ? { detail } : {}) }; },
      startFrames: () => page.evaluate(() => window.__captureProbe?.startFrames()), stopFrames: () => page.evaluate(() => window.__captureProbe?.stopFrames()),
      download: async (name, action) => {
        const [download] = await Promise.all([page.waitForEvent("download"), action()]);
        const file = path.join(outDir, "downloads", name); mkdirSync(path.dirname(file), { recursive: true }); await download.saveAs(file);
        return { file, suggestedFilename: download.suggestedFilename() };
      },
    };
    try { await RUNNERS[def.id](page, ctx); }
    catch (error) { failure = error instanceof Error ? error.message : String(error); try { await shot("failure"); } catch { /* page may be gone */ } }
    let probe = EMPTY_PROBE;
    try { probe = await page.evaluate(() => { const state = window.__captureProbe; return state ? { latency: state.latency ?? [], frameDrops: state.frameDrops ?? 0, dropGaps: state.dropGaps ?? [], maxFrameGap: state.maxFrameGap ?? 0, rejections: state.rejections ?? [], errors: state.errors ?? [] } : null; }) ?? EMPTY_PROBE; } catch { /* keep empty probe */ }
    const consoleErrors = [...errors.console.slice(consoleStart), ...(probe.errors ?? []).map((text) => ({ kind: "window-error", text: String(text) }))];
    const rejections = [...(probe.rejections ?? []), ...errors.pageErrors.slice(pageErrorStart)];
    const result = finalizeWorkflow(def, { assertions, latency: probe.latency, frameDrops: probe.frameDrops, dropGaps: probe.dropGaps, maxFrameGap: probe.maxFrameGap, consoleErrors, rejections, screenshots: shots, startedAt, durationMs: Date.now() - startedMs, failure });
    result.videoOffsetMs = startedMs - videoStartedMs;
    results.push(result);
    mkdirSync(path.join(outDir, "workflows"), { recursive: true });
    writeFileSync(path.join(outDir, "workflows", `${def.id}.json`), JSON.stringify(result, null, 2));
    console.log(`[capture] ${result.status.toUpperCase()} ${def.id} (${result.durationMs} ms)${failure ? ` — ${failure}` : ""}`);
  }
  return results;
}
