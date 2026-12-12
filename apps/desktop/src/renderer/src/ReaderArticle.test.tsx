// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord, MaterialViewContent } from "../../shared/contracts";

vi.mock("./api", () => ({ read: {}, isPreview: false }));

import { ReaderArticle } from "./ReaderArticle";
import { QualityBanner } from "./RebuildBanner";
import { TextViewBanner } from "./TextViewBanner";
import { qualityLabel } from "./qualityLabel";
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
  it("sets the document language and respects the user's line spacing", () => {
    const props = { material: { ...material, lang: "zh-Hans" }, content, resolveImage: vi.fn(), onOpenLink: vi.fn() };
    const { container, rerender } = render(<ReaderArticle {...props} prefs={DEFAULT_PREFS} />);
    expect(container.querySelector("article")?.lang).toBe("zh-Hans");
    const leading = () => container.querySelector<HTMLElement>(".reader-viewport")?.style.getPropertyValue("--reading-cjk-leading");
    const initial = Number(leading());
    rerender(<ReaderArticle {...props} prefs={{ ...DEFAULT_PREFS, lineHeight: "loose" }} />);
    expect(Number(leading())).toBeGreaterThan(initial);
  });

  it("does not promise a preview or show a reading time when there is no text", () => {
    const quality: MaterialRecord["quality"] = { completeness: "none", conformance: "recoverable", safety: "degraded_plaintext", identityConfidence: "derived", warnings: [] };
    const empty: MaterialRecord = { ...material, plain: "", quality, problems: [{ code: "SOURCE_ARTICLE_TOO_LARGE", severity: "fatal", scope: "capture", recoverBy: "none" }] };
    const banner = <QualityBanner material={empty} low onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} onReport={vi.fn()} rebuild="idle" />;
    const { container } = render(<ReaderArticle material={empty} content={{ ...content, reader: undefined, plain: "" }} prefs={DEFAULT_PREFS} banner={banner} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.textContent).toContain("too large");
    expect(container.textContent).not.toMatch(/preview follows|1 min/);
    expect(container.querySelector("a")?.getAttribute("href")).toBe(material.finalUrl);
  });

  it("surfaces omitted media even on a previously saved platform extract", () => {
    const quality: MaterialRecord["quality"] = { completeness: "declared_full", conformance: "conformant", safety: "safe", identityConfidence: "strong", warnings: [{ code: "SOURCE_EMBEDDED_CONTENT_OMITTED", severity: "warning", scope: "representation", recoverBy: "none" }] };
    expect(qualityLabel({ ...material, extraction: { origin: "platform_adapter", key: "test" } }, { ...content, quality }).low).toBe(true);
  });

  it("distinguishes a preserved equation from a missing page", () => {
    const open = vi.fn();
    const report = { pages: 3, columns: 1, furnitureLines: 0, headings: 1, paragraphs: 7, figures: 1, degradedPages: [] };
    const { getByRole } = render(<TextViewBanner report={report} equationsAsImages onOpenPdf={open} />);
    expect(getByRole("status").textContent).toContain("equations are shown as images");
    expect(getByRole("status").textContent).not.toContain("could not be reflowed");
    getByRole("button").click();
    expect(open).toHaveBeenCalledOnce();
  });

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

  it("keeps a local link to a repeated Markdown title without rendering the heading twice", () => {
    const file: MaterialRecord = { ...material, origin: "file", url: "file:///C%2B%2B+%E7%AC%94%E8%AE%B0.md", title: "C++ 笔记.md" };
    const heading = { type: "heading", depth: 1, anchor: "begin", children: [{ type: "text", value: file.title }] };
    const link = { type: "link", title: null, url: "https://file.local/notes.md#begin", targetAnchor: "begin", children: [{ type: "text", value: "Back to top" }] };
    const body: MaterialViewContent = {
      ...content, view: "markdown", mediaType: "text/markdown",
      reader: { schema: "reader.document.v2", payload: JSON.stringify({ type: "root", losses: [], children: [heading, { type: "paragraph", children: [link] }] }) },
    };
    const { container, rerender } = render(<ReaderArticle material={file} content={body} prefs={DEFAULT_PREFS} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector("h1")?.textContent).toBe(file.title);
    const anchorId = container.querySelector('[data-reader-anchor="begin"]')?.id;
    expect(anchorId).toBeTruthy();
    expect(container.querySelector("a")?.getAttribute("href")).toBe(`#${anchorId}`);
    rerender(<ReaderArticle material={{ ...file, title: "Edited" }} content={body} prefs={DEFAULT_PREFS} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.querySelectorAll('[data-reader-anchor="begin"]')).toHaveLength(1);
    expect(container.querySelector("h1[data-reader-anchor]")?.id).toBe(anchorId);
  });

  it("preserves a leading Markdown heading that links to the original article", () => {
    const file: MaterialRecord = { ...material, origin: "file", url: "file:///Charts.md" };
    const markdown = "# [Charts](https://example.org/charts)";
    const body: MaterialViewContent = { ...content, view: "markdown", mediaType: "text/markdown", markdown, reader: markdownParts(markdown, file.url).reader };
    const { container } = render(<ReaderArticle material={file} content={body} prefs={DEFAULT_PREFS} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.querySelector("h1 a")?.getAttribute("href")).toBe("https://example.org/charts");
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
