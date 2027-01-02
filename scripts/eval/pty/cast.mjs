// Licensed under the Apache License, Version 2.0.
// Asciinema v2 cast parsing, a small VT screen emulator, 5 fps frame rendering
// (text + SVG) and metrics: redraw spikes, broken borders, layout thrash, raw
// escape leaks and debug stdout.
const ESC = "\x1b";
const H_RUN = /[─━═]{3,}/g;
const JUNCTION = /[┌┐└┘├┤┬┴┼╭╮╰╯╔╗╚╝╠╣╦╩╬╟╢╤╧╪]/;
const H_BORDER = /[─━═]/;
const ESCAPE_LEAK = /\\x1b|\^\[\[|\u001b|\[(?:\?[0-9;]*|\d+(?:;\d+)*)[A-Za-z]/;
export function parseCast(text) {
  const lines = String(text).split(/\r?\n/).filter((line) => line.trim() !== "");
  if (lines.length === 0) throw new Error("empty cast");
  const header = JSON.parse(lines[0]);
  if (header.version !== 2) throw new Error(`unsupported cast version: ${String(header.version)}`);
  const events = [];
  for (let i = 1; i < lines.length; i++) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { continue; }
    if (Array.isArray(entry) && typeof entry[0] === "number" && typeof entry[1] === "string") events.push({ time: entry[0], type: entry[1], data: typeof entry[2] === "string" ? entry[2] : "" });
  }
  return { header, events };
}
function scrollUp(screen) { screen.grid.shift(); screen.grid.push(Array(screen.cols).fill(" ")); screen.row = screen.rows - 1; }
function put(screen, ch) {
  if (screen.col >= screen.cols) { screen.col = 0; screen.row++; if (screen.row >= screen.rows) scrollUp(screen); }
  if (screen.row < 0) screen.row = 0;
  if (screen.row >= screen.rows) scrollUp(screen);
  screen.grid[screen.row][screen.col] = ch;
  screen.col++;
}
function applyData(screen, data) {
  const { cols, rows } = screen;
  for (let i = 0; i < data.length; i++) {
    const ch = data[i];
    if (ch === ESC) {
      const next = data[i + 1];
      if (next === "[") {
        let j = i + 2;
        while (j < data.length && !/[@-~]/.test(data[j])) j++;
        if (j >= data.length) break;
        const final = data[j], body = data.slice(i + 2, j), priv = body[0] === "?";
        const nums = body.replace(/^[?<=>]/, "").split(";").map((n) => (n === "" ? NaN : Number(n)));
        const n = (k, d) => (Number.isFinite(nums[k]) ? nums[k] : d);
        if (final === "A") screen.row = Math.max(0, screen.row - n(0, 1));
        else if (final === "B") screen.row = Math.min(rows - 1, screen.row + n(0, 1));
        else if (final === "C") screen.col = Math.min(cols - 1, screen.col + n(0, 1));
        else if (final === "D") screen.col = Math.max(0, screen.col - n(0, 1));
        else if (final === "E") { screen.row = Math.min(rows - 1, screen.row + n(0, 1)); screen.col = 0; }
        else if (final === "F") { screen.row = Math.max(0, screen.row - n(0, 1)); screen.col = 0; }
        else if (final === "G") screen.col = Math.min(cols - 1, Math.max(0, n(0, 1) - 1));
        else if (final === "d") screen.row = Math.min(rows - 1, Math.max(0, n(0, 1) - 1));
        else if (final === "H" || final === "f") { screen.row = Math.min(rows - 1, Math.max(0, n(0, 1) - 1)); screen.col = Math.min(cols - 1, Math.max(0, n(1, 1) - 1)); }
        else if (final === "J") {
          const mode = n(0, 0);
          if (mode === 2 || mode === 3) for (const row of screen.grid) row.fill(" ");
          else if (mode === 0) { for (let c = screen.col; c < cols; c++) screen.grid[screen.row][c] = " "; for (let r = screen.row + 1; r < rows; r++) screen.grid[r].fill(" "); }
        } else if (final === "K") {
          const mode = n(0, 0), row = screen.grid[screen.row];
          if (mode === 2) row.fill(" ");
          else if (mode === 0) for (let c = screen.col; c < cols; c++) row[c] = " ";
          else if (mode === 1) for (let c = 0; c <= screen.col && c < cols; c++) row[c] = " ";
        } else if (priv && nums.includes(1049) && final === "h") { for (const row of screen.grid) row.fill(" "); screen.row = 0; screen.col = 0; }
        i = j;
      } else if (next === "]") {
        let j = i + 2;
        while (j < data.length && data[j] !== "\x07" && !(data[j] === ESC && data[j + 1] === "\\")) j++;
        i = data[j] === ESC ? j + 1 : j;
      } else i += next === "(" || next === ")" || next === "*" || next === "+" ? 2 : 1;
      continue;
    }
    if (ch === "\r") screen.col = 0;
    else if (ch === "\n") { screen.row++; if (screen.row >= rows) scrollUp(screen); }
    else if (ch === "\b") screen.col = Math.max(0, screen.col - 1);
    else if (ch === "\t") screen.col = Math.min(cols - 1, (Math.floor(screen.col / 8) + 1) * 8);
    else if (ch >= " ") put(screen, ch);
  }
}
export function renderFrames(cast, fps = 5) {
  const cols = Number(cast.header.width) || 120, rows = Number(cast.header.height) || 40;
  const screen = { cols, rows, grid: Array.from({ length: rows }, () => Array(cols).fill(" ")), row: 0, col: 0 };
  const events = cast.events.filter((event) => event.type === "o");
  const duration = events.reduce((max, event) => Math.max(max, event.time), 0), count = Math.max(1, Math.floor(duration * fps) + 1), frames = [];
  let cursor = 0;
  for (let k = 0; k < count; k++) {
    const t = k / fps;
    while (cursor < events.length && events[cursor].time <= t + 1e-9) applyData(screen, events[cursor++].data);
    const lines = screen.grid.map((row) => row.join("").replace(/\s+$/, ""));
    frames.push({ index: k, t: Number(t.toFixed(3)), lines, text: lines.join("\n") });
  }
  return { cols, rows, duration, frames };
}
function frameDiff(a, b, cols) {
  let changed = 0;
  for (let r = 0; r < a.length; r++) {
    const left = (a[r] ?? "").padEnd(cols).slice(0, cols), right = (b[r] ?? "").padEnd(cols).slice(0, cols);
    for (let c = 0; c < cols; c++) if (left[c] !== right[c]) changed++;
  }
  return changed / (cols * Math.max(1, a.length));
}
export function findRawEscapeLeaks(text) {
  const leaks = [];
  for (const line of String(text).split("\n")) { const match = ESCAPE_LEAK.exec(line); if (match) leaks.push({ match: match[0], sample: line.trim().slice(0, 120) }); }
  return leaks;
}
export function findBrokenBorders(lines, cols) {
  const broken = [];
  for (let r = 0; r < lines.length; r++) {
    const line = (lines[r] ?? "").padEnd(cols).slice(0, cols);
    H_RUN.lastIndex = 0;
    let match;
    while ((match = H_RUN.exec(line)) !== null) {
      const start = match.index, end = start + match[0].length - 1;
      if (start === 0 && end === cols - 1) continue;
      const leftOk = start === 0 || JUNCTION.test(line[start - 1]) || H_BORDER.test(line[start - 1]);
      const rightOk = end === cols - 1 || JUNCTION.test(line[end + 1]) || H_BORDER.test(line[end + 1]);
      if (!(leftOk && rightOk)) broken.push({ row: r, col: start, sample: line.trim().slice(0, 120) });
    }
  }
  return broken;
}
export function renderFrameSvg(frame, cols, rows) {
  const cw = 7.2, lh = 16, pad = 8, width = Math.ceil(cols * cw + pad * 2), height = rows * lh + pad * 2;
  const escapeXml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const body = frame.lines.map((line, r) => (line ? `<text x="${pad}" y="${pad + (r + 1) * lh - 4}" xml:space="preserve">${escapeXml(line)}</text>` : "")).join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="100%" height="100%" fill="#0b1020"/><g font-family="DejaVu Sans Mono, Menlo, Consolas, monospace" font-size="13" fill="#d7dce5">${body}</g></svg>`;
}
export function analyzeCast(cast, options = {}) {
  const fps = options.fps ?? 5, maxSpikesPerMin = options.maxRedrawSpikesPerMin ?? 2, fullRatio = options.fullRedrawRatio ?? 0.6, shiftRatio = options.layoutShiftRatio ?? 0.25;
  const { cols, rows, duration, frames } = renderFrames(cast, fps);
  const rich = (frame) => frame.lines.filter((line) => line.trim() !== "").length >= 5;
  const redrawTimes = [];
  let consecutiveShifts = 0, maxConsecutiveShifts = 0, shiftFrames = 0;
  for (let k = 1; k < frames.length; k++) {
    const prev = frames[k - 1], cur = frames[k], ratio = frameDiff(prev.lines, cur.lines, cols);
    cur.changeRatio = Number(ratio.toFixed(4));
    if (rich(prev) && rich(cur) && ratio >= fullRatio) redrawTimes.push(cur.t);
    if (ratio >= shiftRatio) { shiftFrames++; consecutiveShifts++; maxConsecutiveShifts = Math.max(maxConsecutiveShifts, consecutiveShifts); } else consecutiveShifts = 0;
  }
  let spikesPerMin = redrawTimes.length;
  if (duration > 60) { spikesPerMin = 0; for (const t of redrawTimes) spikesPerMin = Math.max(spikesPerMin, redrawTimes.filter((u) => u >= t && u < t + 60).length); }
  const brokenBorders = [], leaks = [];
  for (const frame of frames) {
    for (const hit of findBrokenBorders(frame.lines, cols)) brokenBorders.push({ t: frame.t, ...hit });
    for (const hit of findRawEscapeLeaks(frame.text)) leaks.push({ t: frame.t, ...hit });
  }
  const raw = cast.events.filter((event) => event.type === "o").map((event) => event.data).join("");
  const debugSamples = raw.includes("[slash dispatch]") ? (raw.match(/\[slash dispatch\][^\n]*/g) ?? ["[slash dispatch]"]).slice(0, 3).map((s) => s.slice(0, 140)) : [];
  return {
    cols, rows, fps, duration_s: Number(duration.toFixed(2)), frame_count: frames.length,
    redraw_spikes: { count: redrawTimes.length, per_min: spikesPerMin, max_per_min: maxSpikesPerMin, flagged: spikesPerMin > maxSpikesPerMin, timestamps: redrawTimes.map((t) => Number(t.toFixed(2))) },
    broken_borders: { count: brokenBorders.length, samples: brokenBorders.slice(0, 5) },
    layout_thrash: { flagged: maxConsecutiveShifts >= 3, max_consecutive_shifts: maxConsecutiveShifts, shift_frames: shiftFrames },
    raw_escape_leaks: { count: leaks.length, samples: leaks.slice(0, 5) },
    debug_stdout: { found: debugSamples.length > 0, samples: debugSamples },
  };
}
