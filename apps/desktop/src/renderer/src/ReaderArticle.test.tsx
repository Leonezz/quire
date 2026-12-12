// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord, MaterialViewContent } from "../../shared/contracts";

vi.mock("./api", () => ({ read: {}, isPreview: false }));

import { ReaderArticle } from "./ReaderArticle";
import { annotationsMarkdown, citationFor } from "./annotations";
import { DEFAULT_PREFS } from "./readingPrefs";
import { markdownParts } from "../../normalizer/material-content";

afterEach(() => { cleanup(); });

const KEY = "c".repeat(64);
const image = (url: string) => ({ type: "image", url, alt: url, title: null });
const payload = { type: "root", losses: [], children: [{ type: "paragraph", children: [image("https://example.org/chart.png"), image("quire-figure://0123456789abcdef/1.png"), image("https://example.org/hotlink.png")] }] };
const material = { id: "0123456789abcdef", title: "Charts", finalUrl: "https://example.org/a", url: "https://example.org/a", origin: "web", meta: { kind: "webpage", title: "Charts" } } as unknown as MaterialRecord;
const content = { view: "web", mediaType: "text/html", reader: { schema: "reader.document.v2", payload: JSON.stringify(payload) }, readingMinutes: 1, quality: undefined, problems: [] } as unknown as MaterialViewContent;

describe("ReaderArticle", () => {
  it("only links local citations when the file has an actual source URL", () => {
    const file: MaterialRecord = { ...material, origin: "file", finalUrl: "https://file.local/Charts.md", url: "file:///Charts.md" };
    expect(citationFor(file, { quote: "Use the data." })).toBe("> Use the data.\n\n— Charts");
    expect(annotationsMarkdown(file, [])).not.toContain("file.local");
    expect(citationFor({ ...file, meta: { url: "https://example.org/chart" } }, { quote: "Use the data." })).toContain("(https://example.org/chart)");
  });

  it.each([true, false])("omits just the repeated file title in the sample article (structured: %s)", (structured) => {
    const file: MaterialRecord = { ...material, origin: "file", url: "file:///Reading+in+Quire.md", title: "Reading in Quire" };
    const markdown = "# Reading in Quire\n\nLeave a trail.\n\n## Reading in Quire\n\n# Another chapter";
    const parts = markdownParts(markdown, "https://file.local/Reading+in+Quire.md");
    if (structured) expect(parts.reader).toBeDefined();
    const body: MaterialViewContent = { ...content, view: "markdown", mediaType: "text/markdown", markdown, reader: structured ? parts.reader : undefined };
    const { container, rerender } = render(<ReaderArticle material={file} content={body} prefs={DEFAULT_PREFS} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.textContent).toContain("Reading in Quire.md");
    expect(Array.from(container.querySelectorAll("h1"), (el) => el.textContent)).toEqual(["Reading in Quire", "Another chapter"]);
    expect(container.querySelector("h2")?.textContent).toBe("Reading in Quire");
    rerender(<ReaderArticle material={{ ...file, title: "Edited", url: "file:///C%2B%2B%20Notes.md" }} content={body} prefs={DEFAULT_PREFS} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.textContent).toContain("C++ Notes.md");
    expect(Array.from(container.querySelectorAll("h1"), (el) => el.textContent)).toEqual(["Edited", "Reading in Quire", "Another chapter"]);
  });

  it("shows the images main serves on quire-image, and never a remote URL a resolver hands back", async () => {
    const answers: Record<string, string> = {
      "https://example.org/chart.png": `quire-image://cache/${KEY}`,
      "quire-figure://0123456789abcdef/1.png": "quire-image://figure/0123456789abcdef/1.png",
      "https://example.org/hotlink.png": "https://example.org/hotlink.png",
    };
    const resolveImage = vi.fn(async (url: string) => answers[url]);
    const { container } = render(<ReaderArticle material={material} content={content} prefs={DEFAULT_PREFS} resolveImage={resolveImage} onOpenLink={() => undefined} />);
    await waitFor(() => expect(container.querySelectorAll('img[data-reader-image="resolved"]')).toHaveLength(2));
    expect(Array.from(container.querySelectorAll('img[data-reader-image="resolved"]'), (img) => img.getAttribute("src"))).toEqual([`quire-image://cache/${KEY}`, "quire-image://figure/0123456789abcdef/1.png"]);
    expect(container.querySelectorAll('[data-reader-image="unresolved"]')).toHaveLength(1);
  });
});
