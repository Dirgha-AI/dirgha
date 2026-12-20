import { describe, expect, it } from "vitest";

import {
  buildWikiIndex,
  findPage,
  firstPageId,
  parseSourceHref,
  resolveSourcePath,
  searchWiki,
  slugifyHeading,
  sourceHref,
  type WikiPage,
} from "../wikiModel";
import { sampleWikiModel } from "./fixture";

function pagesOf(): WikiPage[] {
  return buildWikiIndex(sampleWikiModel()).pages;
}

describe("repo wiki model", () => {
  it("groups pages in a deterministic order", () => {
    const { groups, pages } = buildWikiIndex(sampleWikiModel());
    expect(groups.map((group) => group.id)).toEqual([
      "start",
      "modules",
      "reference",
    ]);
    expect(groups[0].pages[0].title).toBe("Overview");
    expect(groups[1].pages.map((page) => page.title)).toEqual([
      "src/auth",
      "src/cli",
    ]);
    expect(groups[2].pages[0].title).toBe("Dependencies");
    expect(pages).toHaveLength(4);
  });

  it("derives stable heading anchors from plain heading text", () => {
    const overview = pagesOf().find((page) => page.id === "overview");
    expect(overview?.headings.map((heading) => heading.id)).toEqual([
      slugifyHeading("Tech stack"),
      slugifyHeading("Architecture"),
      slugifyHeading("Dependency edges"),
    ]);
    expect(slugifyHeading("src/auth/login.ts")).toBe("src-auth-login-ts");
  });

  it("renders a source link for every module file", () => {
    const auth = pagesOf().find((page) => page.id === "module:src/auth");
    expect(auth?.sourcePaths).toEqual(["src/auth/login.ts"]);
    expect(auth?.markdown).toContain(sourceHref("src/auth/login.ts"));
    expect(auth?.markdown).toContain("## src/auth/login.ts");
  });

  it("skips the dependency-edge section when there are no edges", () => {
    const model = sampleWikiModel();
    model.architecture.dependencyEdges = [];
    const overview = buildWikiIndex(model).pages.find(
      (page) => page.id === "overview",
    );
    expect(overview?.headings.map((heading) => heading.text)).not.toContain(
      "Dependency edges",
    );
  });

  it("returns every page for an empty query", () => {
    const { groups } = buildWikiIndex(sampleWikiModel());
    const result = searchWiki(groups, "   ");
    expect(result.pageCount).toBe(4);
    expect(result.query).toBe("");
  });

  it("narrows a page to the headings that match", () => {
    const { groups } = buildWikiIndex(sampleWikiModel());
    const result = searchWiki(groups, "architecture");
    expect(result.pageCount).toBe(1);
    const [group] = result.groups;
    expect(group.group.id).toBe("start");
    expect(group.pages[0].page.id).toBe("overview");
    expect(group.pages[0].headings.map((heading) => heading.text)).toEqual([
      "Architecture",
    ]);
  });

  it("matches source file paths and page titles", () => {
    const { groups } = buildWikiIndex(sampleWikiModel());

    const byFile = searchWiki(groups, "login");
    expect(byFile.groups[0].pages[0].page.id).toBe("module:src/auth");

    const byTitle = searchWiki(groups, "dependencies");
    expect(byTitle.groups[0].pages[0].page.id).toBe("dependencies");
    expect(byTitle.groups[0].pages[0].headings).toHaveLength(3);
  });

  it("reports no matches honestly", () => {
    const { groups } = buildWikiIndex(sampleWikiModel());
    const result = searchWiki(groups, "zzz-not-present");
    expect(result.pageCount).toBe(0);
    expect(result.groups).toEqual([]);
  });

  it("round-trips source links and rejects foreign URLs", () => {
    expect(parseSourceHref(sourceHref("src/auth/login.ts"))).toBe(
      "src/auth/login.ts",
    );
    expect(parseSourceHref("https://example.com")).toBeNull();
    expect(parseSourceHref(undefined)).toBeNull();
    expect(parseSourceHref("dirgha-source:")).toBeNull();
  });

  it("joins source paths with the root's separator style", () => {
    expect(resolveSourcePath("/repo", "src/main.ts")).toBe("/repo/src/main.ts");
    expect(resolveSourcePath("/repo/", "/src/main.ts")).toBe("/repo/src/main.ts");
    expect(resolveSourcePath("C:\\repo", "src\\main.ts")).toBe(
      "C:\\repo\\src\\main.ts",
    );
  });

  it("selects the first page and finds pages by id", () => {
    const { groups, pages } = buildWikiIndex(sampleWikiModel());
    const first = firstPageId(groups);
    expect(first).toBe("overview");
    expect(findPage(pages, first)?.title).toBe("Overview");
    expect(findPage(pages, "missing")).toBeNull();
    expect(findPage(pages, null)).toBeNull();
  });
});
