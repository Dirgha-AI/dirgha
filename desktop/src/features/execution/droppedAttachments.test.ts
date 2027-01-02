import { describe, expect, it } from "vitest";

import {
  attachmentsFromDroppedFiles,
  attachmentsFromDroppedPaths,
  attachmentsFromDropTransfer,
  isInsideWorkspace,
  transferHasFiles,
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
      ignored: [],
    });
    expect(withContextFiles("summarize", mapped.accepted, WORKSPACE)).toBe(
      "summarize\n\nAttached workspace context:\n- dropped.txt",
    );
  });

  it("accepts dropped text/plain files from the transfer and ignores text-only payloads", () => {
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
      ignored: [],
    });

    const textOnly = attachmentsFromDropTransfer(
      { items: [{ kind: "string", type: "text/plain" }] },
      WORKSPACE,
    );
    expect(textOnly).toEqual({ accepted: [], rejected: [], ignored: ["text/plain"] });
  });

  it("maps dropped host paths from the Tauri drag-drop payload", () => {
    const mapped = attachmentsFromDroppedPaths(
      ["/repo/notes.txt", "/repo/src/app.ts"],
      WORKSPACE,
    );
    expect(mapped).toEqual({
      accepted: ["/repo/notes.txt", "/repo/src/app.ts"],
      rejected: [],
      ignored: [],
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

  it("maps thousands of unique dropped files without dropping or duplicating any", () => {
    const files = Array.from({ length: 3000 }, (_, index) => ({
      name: `file-${index}.txt`,
      type: "text/plain",
    }));
    const mapped = attachmentsFromDroppedFiles(files, WORKSPACE);
    expect(mapped.accepted).toHaveLength(3000);
    expect(mapped.accepted[0]).toBe("/repo/file-0.txt");
    expect(mapped.accepted[2999]).toBe("/repo/file-2999.txt");
    expect(mapped.rejected).toEqual([]);
  });

  it("rejects outside-workspace paths, nameless files and missing file entries", () => {
    expect(
      attachmentsFromDroppedPaths(
        ["/repo/ok.txt", "/etc/passwd", "/repo/../secrets.txt"],
        WORKSPACE,
      ),
    ).toEqual({
      accepted: ["/repo/ok.txt"],
      rejected: ["/etc/passwd", "/repo/../secrets.txt"],
      ignored: [],
    });

    expect(
      attachmentsFromDroppedFiles(
        [{ name: "" }, { name: "../escape.txt" }, { path: "/repo/host.txt" }],
        WORKSPACE,
      ),
    ).toEqual({
      accepted: ["/repo/host.txt"],
      rejected: ["(unnamed file)", "../escape.txt"],
      ignored: [],
    });

    expect(
      attachmentsFromDropTransfer(
        {
          items: [
            { kind: "string", type: "text/uri-list" },
            { kind: "file", type: "image/png", getAsFile: () => null },
          ],
        },
        WORKSPACE,
      ),
    ).toEqual({ accepted: [], rejected: ["image/png"], ignored: ["text/uri-list"] });

    expect(isInsideWorkspace("/repo", "/repo")).toBe(true);
    expect(isInsideWorkspace("/repo-two/a.txt", "/repo")).toBe(false);
  });

  it("recognises file-carrying transfers and leaves text drags alone", () => {
    const file = { name: "a.txt", type: "text/plain" };
    expect(
      transferHasFiles({ items: [{ kind: "file", type: "text/plain", getAsFile: () => file }] }),
    ).toBe(true);
    expect(transferHasFiles({ files: [file] })).toBe(true);
    expect(transferHasFiles({ items: [{ kind: "string", type: "text/plain" }] })).toBe(false);
    expect(transferHasFiles({ items: [], files: [] })).toBe(false);
    expect(transferHasFiles(null)).toBe(false);
  });
});
