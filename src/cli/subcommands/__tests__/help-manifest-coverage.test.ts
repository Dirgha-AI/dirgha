import { describe, expect, it } from "vitest";
import { CLI_HELP } from "../../help-text.js";
import { SUBCOMMAND_MANIFEST } from "../index.js";

const named = (token: string): boolean =>
  new RegExp(`(^|[^a-z0-9_-])${token}([^a-z0-9_-]|$)`, "m").test(CLI_HELP);

describe("top-level help covers the command manifest", () => {
  it("names every manifest verb in CLI_HELP", () => {
    const missing = SUBCOMMAND_MANIFEST.map((entry) => entry.name).filter((name) => !named(name));
    expect(missing).toEqual([]);
  });

  it("names every manifest alias in CLI_HELP", () => {
    const missing = SUBCOMMAND_MANIFEST.flatMap((entry) => entry.aliases ?? []).filter((alias) => !named(alias));
    expect(missing).toEqual([]);
  });
});
