import { describe, expect, it } from "vitest";

import {
  attachmentsFromDroppedFiles,
  attachmentsFromDroppedPaths,
  attachmentsFromDropTransfer,
  isInsideWorkspace,
  withContextFiles,
} from "./droppedAttachments";

const WORKSPACE = "/repo";

describe("dropped file attachments", () => {
  it("maps a browser File to a workspace-relative attachment", () => {
    const mapped = attachmentsFromDroppedFiles(
      [{ name: "dropped.txt", type: "text/plain" }],
      WORKSPACE,
    );
    expect(mapped).toEqual({
      accepted: ["/repo/dropped.txt"],
      rejected: [],
    });
    expect(withContextFiles("summarize", mapped.accepted, WORKSPACE)).toBe(
      "summarize\n\nAttached workspace context:\n- dropped.txt",
    );
  });

  it("accepts dropped text/plain files from the transfer and rejects text-only drops", () => {
    const file = { name: "dropped.txt", type: "text/plain" };
    const withFile = attachmentsFromDropTransfer(
      {
        items: [
          {
            kind: "file",
            type: "text/plain",
            getAsFile: () => file,
          },
        ],
      },
      WORKSPACE,
    );
    expect(withFile).toEqual({
      accepted: ["/repo/dropped.txt"],
      rejected: [],
    });

    const textOnly = attachmentsFromDropTransfer(
      { items: [{ kind: "string", type: "text/plain" }] },
      WORKSPACE,
    );
    expect(textOnly).toEqual({ accepted: [], rejected: ["text/plain"] });
  });

  it("maps dropped host paths from the Tauri drag-drop payload", () => {
    const mapped = attachmentsFromDroppedPaths(
      ["/repo/notes.txt", "/repo/src/app.ts"],
      WORKSPACE,
    );
    expect(mapped).toEqual({
      accepted: ["/repo/notes.txt", "/repo/src/app.ts"],
      rejected: [],
    });
  });

  it("keeps multiple dropped items in order and drops duplicates", () => {
    const mapped = attachmentsFromDroppedFiles(
      [
        { name: "one.txt" },
        { name: "two.md", type: "text/markdown" },
        { name: "one.txt" },
      ],
      WORKSPACE,
    );
    expect(mapped.accepted).toEqual(["/repo/one.txt", "/repo/two.md"]);
    expect(mapped.rejected).toEqual([]);
  });

  it("rejects outside-workspace paths, nameless files and non-file payloads", () => {
    expect(
      attachmentsFromDroppedPaths(
        ["/repo/ok.txt", "/etc/passwd", "/repo/../secrets.txt"],
        WORKSPACE,
      ),
    ).toEqual({
      accepted: ["/repo/ok.txt"],
      rejected: ["/etc/passwd", "/repo/../secrets.txt"],
    });

    expect(
      attachmentsFromDroppedFiles(
        [{ name: "" }, { name: "../escape.txt" }, { path: "/repo/host.txt" }],
        WORKSPACE,
      ),
    ).toEqual({
      accepted: ["/repo/host.txt"],
      rejected: ["(unnamed file)", "../escape.txt"],
    });

    expect(
      attachmentsFromDropTransfer(
        { items: [{ kind: "string", type: "text/uri-list" }, { kind: "file", type: "image/png", getAsFile: () => null }] },
        WORKSPACE,
      ),
    ).toEqual({ accepted: [], rejected: ["text/uri-list", "image/png"] });

    expect(isInsideWorkspace("/repo", "/repo")).toBe(true);
    expect(isInsideWorkspace("/repo-two/a.txt", "/repo")).toBe(false);
  });
});
