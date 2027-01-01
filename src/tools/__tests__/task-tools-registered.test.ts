import { describe, expect, it } from "vitest";

import { builtInTools } from "../index.js";

describe("task management tools", () => {
  it("are exposed in the built-in tool set", () => {
    const names = builtInTools.map((tool) => tool.name);
    for (const name of ["task_create", "task_update", "task_list", "task_delete", "task_summary"]) {
      expect(names).toContain(name);
    }
  });
});
