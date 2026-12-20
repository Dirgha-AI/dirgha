import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { WikiMarkdown, safeHref } from "../WikiMarkdown";
import { sourceHref } from "../wikiModel";

afterEach(cleanup);

describe("WikiMarkdown", () => {
  it("gives headings stable ids derived from their text", () => {
    const { container } = render(
      <WikiMarkdown markdown={"# Repo wiki\n\n## Tech stack\n\n### src/auth/login.ts"} />,
    );
    expect(container.querySelector("h1")?.id).toBe("repo-wiki");
    expect(container.querySelector("h2")?.id).toBe("tech-stack");
    expect(container.querySelector("h3")?.id).toBe("src-auth-login-ts");
  });

  it("routes source links through the callback instead of navigation", () => {
    const onOpenSource = vi.fn();
    render(
      <WikiMarkdown
        markdown={`[Open \`src/auth/login.ts\`](${sourceHref("src/auth/login.ts")})`}
        onOpenSource={onOpenSource}
      />,
    );
    const button = screen.getByRole("button", { name: "Open src/auth/login.ts" });
    fireEvent.click(button);
    expect(onOpenSource).toHaveBeenCalledWith("src/auth/login.ts");
    expect(button.getAttribute("href")).toBeNull();
  });

  it("neutralizes raw HTML and script vectors", () => {
    const payload = [
      "# Safe heading",
      "",
      '<script>window.__wikiXss = "script"</script>',
      "",
      '<img src="x" onerror="window.__wikiXss = \'img\'" />',
      "",
      "[click me](javascript:alert(1))",
      "",
      '<a href="javascript:alert(2)">raw link</a>',
    ].join("\n");
    const { container } = render(<WikiMarkdown markdown={payload} />);

    expect(container.querySelector("script")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("[onerror]")).toBeNull();
    const anchors = Array.from(container.querySelectorAll("a"));
    for (const anchor of anchors) {
      expect(anchor.getAttribute("href")?.toLowerCase() ?? "").not.toContain(
        "javascript:",
      );
    }
    // The markdown link is reduced to its text; the raw HTML link is dropped.
    expect(screen.getByText("click me")).toBeTruthy();
    expect(container.textContent).not.toContain("window.__wikiXss");
    expect((window as unknown as { __wikiXss?: string }).__wikiXss).toBeUndefined();
  });

  it("does not load remote images", () => {
    const { container } = render(
      <WikiMarkdown markdown={"![tracking pixel](https://evil.example/p.png)"} />,
    );
    expect(container.querySelector("img")).toBeNull();
  });

  it("keeps ordinary external links safe", () => {
    render(<WikiMarkdown markdown={"[docs](https://example.com/docs)"} />);
    const link = screen.getByRole("link", { name: "docs" });
    expect(link.getAttribute("href")).toBe("https://example.com/docs");
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noreferrer noopener");
  });

  it("allows only safe URL schemes", () => {
    expect(safeHref("https://example.com")).toBe("https://example.com");
    expect(safeHref("mailto:a@example.com")).toBe("mailto:a@example.com");
    expect(safeHref("#heading")).toBe("#heading");
    expect(safeHref("javascript:alert(1)")).toBeNull();
    expect(safeHref("data:text/html,<script>")).toBeNull();
    expect(safeHref("vbscript:msgbox(1)")).toBeNull();
    expect(safeHref(undefined)).toBeNull();
  });
});
