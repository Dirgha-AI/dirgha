import { describe, expect, it } from "vitest";
import { fileURLToPath } from "node:url";
import { analyzeCast, findBrokenBorders, findRawEscapeLeaks, parseCast, renderFrames } from "../../scripts/eval/pty/cast.mjs";
import { fakeReply } from "../../scripts/eval/pty/fake-model.mjs";
import { extractPromptBuffer, latencyMs, parseStepResult } from "../../scripts/eval/pty/runner.mjs";
import { loadSpec, parseAssertions, parseYaml } from "../../scripts/eval/pty/spec.mjs";
const SPEC_PATH = fileURLToPath(new URL("../../specs/eval-enterprise-parity.yaml", import.meta.url));
const castOf = (events: Array<[number, string]>, cols = 20, rows = 6) =>
  [JSON.stringify({ version: 2, width: cols, height: rows }), ...events.map(([t, data]) => JSON.stringify([t, "o", data]))].join("\n") + "\n";
describe("eval-enterprise-parity spec", () => {
  it("loads all 15 tasks, CLI capture geometry and placeholder reference arms", () => {
    const spec = loadSpec(SPEC_PATH);
    expect(spec.schema).toBe("dirgha.eval.enterprise-parity/v1");
    expect(spec.tasks.map((task) => task.id)).toEqual(Array.from({ length: 15 }, (_, i) => `ENT-${String(i + 1).padStart(2, "0")}`));
    expect(spec.capture.cli).toMatchObject({ pty_geometry: "120x40", geometry: { cols: 120, rows: 40 }, recorder: "asciinema", jitter_fps: 5, max_redraw_spikes_per_min: 2, forbid_raw_escape_leaks: true });
    const byId = new Map(spec.tasks.map((task) => [task.id, task.assertions]));
    expect(byId.get("ENT-03")).toEqual(["exit_0", "valid_json", "no_kernel_verb_trap"]);
    expect(byId.get("ENT-04")).toEqual(["terminal_receives_input", "no_debug_stdout", "ctrl_b_clean"]);
    expect(byId.get("ENT-05")).toEqual(["resume_accepts_8char_id", "state_restored"]);
    expect(spec.arms.map((arm) => arm.binary)).toEqual(["dirgha", "dirgha", "reference-cli", "reference-desktop"]);
    expect(spec.arms.filter((arm) => !arm.public_export).map((arm) => arm.id)).toEqual(["ref_cli", "ref_desktop"]);
  });
  it("parses inline and array assertions and rejects malformed values", () => {
    expect(parseAssertions("[exit_0, valid_json, no_kernel_verb_trap]")).toEqual(["exit_0", "valid_json", "no_kernel_verb_trap"]);
    expect(parseAssertions("resume_accepts_8char_id, state_restored")).toEqual(["resume_accepts_8char_id", "state_restored"]);
    expect(parseAssertions(["exit_0"])).toEqual(["exit_0"]);
    expect(() => parseAssertions("")).toThrow(/invalid assertions/);
    expect(() => parseAssertions("[bad name]")).toThrow(/invalid assertions/);
    expect(parseYaml("schema: x\ntasks:\n  - id: T-1\n    assertions: [a_b, c_d]\n").tasks[0]).toEqual({ id: "T-1", assertions: ["a_b", "c_d"] });
  });
});
describe("cast rendering and leak detection", () => {
  it("renders a synthetic cast at 5 fps and detects raw escape leaks", () => {
    const rendered = renderFrames(parseCast(castOf([[0, "hello"], [1, " world"]], 20, 4)), 5);
    expect(rendered.frames).toHaveLength(6);
    expect(rendered.frames[0].text).toContain("hello");
    expect(rendered.frames[5].text).toContain("hello world");
    const leaked = analyzeCast(parseCast(castOf([[0, "leak ^[[31m red"]], 20, 4)), { fps: 5 });
    expect(leaked.raw_escape_leaks.count).toBeGreaterThan(0);
    expect(leaked.raw_escape_leaks.samples[0].match).toBe("^[[");
    expect(analyzeCast(parseCast(castOf([[0, "plain text"]], 20, 4)), { fps: 5 }).raw_escape_leaks.count).toBe(0);
    expect(findRawEscapeLeaks("ok [0m leak")).toHaveLength(1);
  });
  it("flags truncated box borders but not closed or edge-to-edge rules", () => {
    expect(findBrokenBorders(["╭────────╮", "│ text   │", "╰────────╯"], 12)).toHaveLength(0);
    expect(findBrokenBorders(["────────────"], 12)).toHaveLength(0);
    expect(findBrokenBorders(["╭────────", "│ text   │"], 12).length).toBeGreaterThan(0);
    expect(analyzeCast(parseCast(castOf([[0, "╭──────\n│ x"]], 20, 4)), { fps: 5 }).broken_borders.count).toBeGreaterThan(0);
  });
  it("flags redraw spikes and layout thrash from frame diffs", () => {
    const block = (ch: string) => Array.from({ length: 6 }, () => ch.repeat(20)).join("\r\n");
    const metrics = analyzeCast(parseCast(castOf([[0, block("A")], [1.0, `\x1b[2J\x1b[H${block("B")}`], [1.2, `\x1b[2J\x1b[H${block("C")}`], [1.4, `\x1b[2J\x1b[H${block("D")}`]], 20, 6)), { fps: 5, maxRedrawSpikesPerMin: 2 });
    expect(metrics.redraw_spikes.count).toBe(3);
    expect(metrics.redraw_spikes.flagged).toBe(true);
    expect(metrics.layout_thrash.flagged).toBe(true);
  });
});
describe("runner helpers", () => {
  it("parses step result JSON into exit code and wall-clock latency", () => {
    const parsed = parseStepResult('{"exit":1,"start_ns":1000000000,"end_ns":2500000000}');
    expect(parsed.exit_code).toBe(1);
    expect(parsed.duration_ms).toBe(1500);
    expect(latencyMs(2_000_000_000, 3_250_000_000)).toBe(1250);
    expect(() => parseStepResult("not json")).toThrow();
    expect(() => parseStepResult('{"exit":0,"start_ns":5,"end_ns":4}')).toThrow(/invalid step result/);
  });
  it("extracts the live TUI prompt buffer from a pane snapshot", () => {
    expect(extractPromptBuffer("1:main*\n❯  Ask dirgha anything…\n▸ ACT · work")).toBe("");
    expect(extractPromptBuffer("❯ bb\n│ Sessions │\n▸ ACT")).toBe("bb");
    expect(extractPromptBuffer("❯  Ask dirgha anything…\n❯ keep\n│ Agents │")).toBe("keep");
    expect(extractPromptBuffer("bash-5.2$ ")).toBeNull();
  });
  it("builds deterministic fake-model replies", () => {
    expect(fakeReply([{ role: "user", content: "ENT05 seed prompt" }])).toBe("FAKEMODEL ok: ENT05 seed prompt");
    expect(fakeReply([])).toBe("FAKEMODEL ok");
  });
});
