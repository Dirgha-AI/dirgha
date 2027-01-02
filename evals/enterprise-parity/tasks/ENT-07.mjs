#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { task } from "../lib/harness.mjs";

task("ENT-07", "desktop_file_drop_and_diff_scroll", ["input_to_paint_under_100ms", "zero_frame_drops"], async (t) => {
  const artifact = t.artifact("ENT-07/result.json");
  if (!artifact || !existsSync(artifact)) return { blocked: "desktop capture artifacts missing: expected ENT-07/result.json from the Swarm 2 harness" };
  const r = JSON.parse(readFileSync(artifact, "utf8"));
  const drops = r.frame_drops ?? r.dropped_frames;
  return {
    results: {
      input_to_paint_under_100ms: [typeof r.input_to_paint_ms === "number" && r.input_to_paint_ms < 100, `input_to_paint_ms=${r.input_to_paint_ms}`],
      zero_frame_drops: [drops === 0, `frame_drops=${drops}`],
    },
  };
});
