// Markdown summary + scoreboard for agent-bench rows.
import fs from "node:fs";

function pct(n, d) {
  return d === 0 ? "0%" : `${Math.round((100 * n) / d)}%`;
}

export function summarize(rows, outFile, opts = {}) {
  const arms = [...new Set(rows.map((r) => r.arm))];
  const tasks = [...new Set(rows.map((r) => r.task))];
  const lines = [];
  const title = opts.title ?? "Agent bench — CLI summary";
  lines.push(`# ${title}`, "");
  lines.push(
    `Runs: ${rows.length} · tasks: ${tasks.length} · arms: ${arms.length} · generated ${new Date().toISOString()}`,
    "",
  );
  if (opts.suite) lines.push(`Suite: ${opts.suite}`, "");
  lines.push(
    "## Pass rate per model",
    "",
    "| model | passes | runs | pass rate | avg wall s | avg turns | tool errors | crashes | max_turns exits | tokens in | tokens out | cost USD |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
  );
  for (const arm of arms) {
    const rs = rows.filter((r) => r.arm === arm);
    const pass = rs.filter((r) => r.pass).length;
    const avg = (f) => (rs.reduce((s, r) => s + (f(r) ?? 0), 0) / Math.max(rs.length, 1)).toFixed(1);
    const cost = rs.reduce((s, r) => s + (r.cost_usd ?? 0), 0);
    lines.push(
      `| ${arm} | ${pass} | ${rs.length} | ${pct(pass, rs.length)} | ${avg((r) => r.wall_s)} | ${avg((r) => r.turns)} | ` +
        `${rs.reduce((s, r) => s + (r.tool_errors ?? 0), 0)} | ${rs.filter((r) => r.crash).length} | ` +
        `${rs.filter((r) => r.exit_code === 75 || r.stop_reason === "max_turns").length} | ` +
        `${rs.reduce((s, r) => s + (r.input_tokens ?? 0), 0)} | ${rs.reduce((s, r) => s + (r.output_tokens ?? 0), 0)} | ` +
        `${cost.toFixed(4)} |`,
    );
  }
  lines.push("", "## Pass rate per task kind", "", "| kind | " + arms.join(" | ") + " |", `|---|${arms.map(() => "---").join("|")}|`);
  for (const kind of [...new Set(rows.map((r) => r.kind))]) {
    const cells = arms.map((arm) => {
      const rs = rows.filter((r) => r.kind === kind && r.arm === arm);
      return `${rs.filter((r) => r.pass).length}/${rs.length}`;
    });
    lines.push(`| ${kind} | ${cells.join(" | ")} |`);
  }
  lines.push("", "## Per-task scoreboard (model × config)", "", "| task | kind | " + arms.join(" | ") + " |", `|---|---|${arms.map(() => "---").join("|")}|`);
  for (const task of tasks) {
    const kind = rows.find((r) => r.task === task).kind;
    const cells = arms.map((arm) => {
      const rs = rows.filter((r) => r.task === task && r.arm === arm);
      if (rs.length === 0) return "—";
      return rs.every((r) => r.pass) ? `pass (${rs[0].turns ?? 0}t)` : `FAIL (${rs[0].failure})`;
    });
    lines.push(`| ${task} | ${kind} | ${cells.join(" | ")} |`);
  }
  lines.push("", "## Failure categories", "", "| category | count | tasks |", "|---|---|---|");
  const cats = {};
  for (const r of rows.filter((x) => !x.pass)) {
    cats[r.failure] ??= [];
    cats[r.failure].push(`${r.arm}/${r.task}`);
  }
  for (const [cat, list] of Object.entries(cats).sort((a, b) => b[1].length - a[1].length)) {
    lines.push(`| ${cat} | ${list.length} | ${list.slice(0, 6).join(", ")}${list.length > 6 ? ", …" : ""} |`);
  }
  lines.push("", "## Contract anomalies observed", "");
  const inv = rows.filter((r) => r.exit_code === 75 && (r.final_text_chars ?? 0) > 0);
  const empty = rows.filter((r) => r.status === "ok" && r.exit_code === 0 && (r.final_text_chars ?? 0) === 0);
  const dup = rows.filter((r) => (r.session_duplicate_pairs ?? 0) > 0);
  const order = rows.filter((r) => (r.session_order_violations ?? 0) > 0);
  const aborted = rows.filter((r) => r.stop_reason === "aborted");
  lines.push(`- stopReason inversion (answer present but exit 75 / max_turns): ${inv.length} runs`);
  lines.push(`- empty success (status ok, exit 0, no answer text): ${empty.length} runs`);
  lines.push(`- session message duplication: ${dup.length} runs`);
  lines.push(`- session order violations: ${order.length} runs`);
  lines.push(`- runs ending aborted: ${aborted.length} runs`);
  lines.push(`- crashes (signal/SIGABRT): ${rows.filter((r) => r.crash).length} runs`);
  lines.push(`- timeouts: ${rows.filter((r) => r.timeout).length} runs`);
  lines.push("");
  fs.writeFileSync(outFile, lines.join("\n"));
}

export function scoreboard(rows, outFile) {
  const clean = rows.map((r) => ({
    task: r.task,
    kind: r.kind,
    arm: r.arm,
    model: r.model,
    provider: r.provider ?? null,
    base_url: r.base_url ?? null,
    repeat: r.repeat ?? 1,
    pass: r.pass,
    failure: r.failure ?? null,
    turns: r.turns ?? 0,
    wall_s: r.wall_s ?? null,
    input_tokens: r.input_tokens ?? 0,
    output_tokens: r.output_tokens ?? 0,
    cost_usd: r.cost_usd ?? null,
    exit_code: r.exit_code ?? null,
    stop_reason: r.stop_reason ?? null,
  }));
  fs.writeFileSync(outFile, `${JSON.stringify(clean, null, 2)}\n`);
}
