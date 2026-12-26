// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MaterialRecord, MaterialViewContent } from "../../shared/contracts";

vi.mock("./api", () => ({ read: {}, isPreview: false }));

import { ReaderArticle } from "./ReaderArticle";
import { QualityBanner } from "./RebuildBanner";
import { qualityLabel } from "./qualityLabel";
import { annotationsMarkdown, citationFor } from "./annotations";
import { DEFAULT_PREFS } from "./readingPrefs";
import type { Block, Resource } from "@read/content";
import { prepareReaderOutput } from "../../shared/reader-output";
import articleSample from "./dev/sample-material.json";
import noteSample from "./dev/sample-plaintext.json";
import { readerFor, readerText } from "./testContent";
import { deferred, flush } from "./testApi";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const KEY = "c".repeat(64);
const material = { id: "0123456789abcdef", title: "Charts", finalUrl: "https://example.org/a", url: "https://example.org/a", origin: "web", meta: { kind: "webpage", title: "Charts" } } as unknown as MaterialRecord;
const content = { view: "web", mediaType: "text/html", readingMinutes: 1, problems: [] } as unknown as MaterialViewContent;
const base = { material, content, resolveImage: vi.fn(), onOpenLink: vi.fn(), prefs: DEFAULT_PREFS };
const outputFor = (...args: Parameters<typeof readerFor>) => prepareReaderOutput(readerFor(...args));

function systemScheme(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    addEventListener(type: string, fn: () => void) { if (type === "change") listeners.add(fn); },
    removeEventListener(type: string, fn: () => void) { if (type === "change") listeners.delete(fn); },
  };
  const original = window.matchMedia.bind(window);
  vi.stubGlobal("matchMedia", (name: string) => name === "(prefers-color-scheme: dark)" ? query : original(name));
  return {
    listeners,
    change(matches: boolean) {
      act(() => {
        query.matches = matches;
        for (const listener of listeners) listener();
      });
    },
  };
}

// The filenames deliberately contradict the declared resource variants.
const lightUrl = "https://example.org/dark.png";
const darkUrl = "https://example.org/light.png";
const lightImage = "quire-image://cache/" + KEY;
const darkImage = "quire-image://cache/" + "d".repeat(64);
function themedOutput() {
  return outputFor([
    { func: "par", id: "p", body: [{ id: "chart", func: "image", source: "r", role: "photo", alt: "Dark chart" }] },
    { func: "q.disclosure", id: "more", summary: [{ func: "text", id: "summary", text: "Data" }],
      body: [{ func: "par", id: "row", body: [{ func: "text", id: "t", text: "Selected row" }] }] },
  ], { resources: [{ id: "r", kind: "image", variants: [
    { id: "a", theme: "dark", mime: "image/png", locator: { kind: "remote", url: darkUrl } },
    { id: "b", theme: "light", mime: "image/png", locator: { kind: "remote", url: lightUrl } },
  ] }] });
}

describe("ReaderArticle", () => {
  it("updates the declared poster without replacing the playing video", async () => {
    const system = systemScheme(false);
    const output = outputFor([{ id: "player", func: "q.media", name: "Talk", source: "recording", poster: "poster" }], {
      meta: { id: "meta", extent: "full", primaryMedia: "recording" },
      resources: [
        { id: "recording", kind: "video", variants: [{ id: "stream", mime: "video/mp4", locator: { kind: "missing", reason: "host" } }] },
        { id: "poster", kind: "image", variants: [
          { id: "coverA", theme: "dark", mime: "image/png", locator: { kind: "remote", url: darkUrl } },
          { id: "coverB", theme: "light", mime: "image/png", locator: { kind: "remote", url: lightUrl } },
        ] },
      ],
    });
    const videoMaterial: MaterialRecord = {
      ...material, media: { kind: "video", provider: "web", streamUrl: "https://example.org/talk", transcriptOrigin: "official" },
    };
    const view = render(<ReaderArticle {...base} material={videoMaterial} output={output}
      resolveImage={async (url) => url === lightUrl ? lightImage : darkImage} />);
    const video = () => view.container.querySelector("video");
    await waitFor(() => expect(video()?.getAttribute("poster")).toBe(lightImage));
    const playing = video()!;
    playing.currentTime = 27;
    system.change(true);
    await waitFor(() => expect(video()?.getAttribute("poster")).toBe(darkImage));
    expect(video()).toBe(playing);
    expect(playing.currentTime).toBe(27);
  });

  it("replaces cached variants on system appearance changes without restarting the article", async () => {
    const system = systemScheme(false);
    const resolveImage = vi.fn(async (url: string) => url === lightUrl ? lightImage : darkImage);
    const complete = vi.fn();
    const view = render(<ReaderArticle {...base} output={themedOutput()} resolveImage={resolveImage} onContentComplete={complete} />);
    const image = () => view.container.querySelector(".reader-plan img")?.getAttribute("src");
    await waitFor(() => expect(image()).toBe(lightImage));
    const viewport = view.container.querySelector<HTMLElement>(".reader-viewport")!;
    const fold = view.container.querySelector("details")!;
    fireEvent.click(view.getByText("Data"));
    await act(flush);
    viewport.scrollTop = 340;
    window.getSelection()!.selectAllChildren(view.getByText("Selected row"));

    system.change(true);
    await waitFor(() => expect(image()).toBe(darkImage));
    system.change(false);
    await waitFor(() => expect(image()).toBe(lightImage));
    expect(resolveImage.mock.calls.map(([url]) => url)).toEqual([lightUrl, darkUrl, lightUrl]);
    expect(view.container.querySelector("details")).toBe(fold);
    expect(fold.open).toBe(true);
    expect(view.container.querySelector(".reader-viewport")?.scrollTop).toBe(340);
    expect(window.getSelection()?.toString()).toBe("Selected row");
    expect(complete).toHaveBeenCalledOnce();
    view.unmount();
    expect(system.listeners.size).toBe(0);
  });

  it("aborts the previous scheme's request and ignores a late reply", async () => {
    const system = systemScheme(true);
    const slow = deferred<string>();
    const resolveImage = vi.fn(async (url: string, _signal: AbortSignal) => url === darkUrl ? slow.promise : lightImage);
    const view = render(<ReaderArticle {...base} output={themedOutput()} resolveImage={resolveImage} />);
    const [first, signal] = resolveImage.mock.calls[0];
    expect(first).toBe(darkUrl);
    expect(signal.aborted).toBe(false);
    system.change(false);
    expect(signal.aborted).toBe(true);
    await waitFor(() => expect(view.getByAltText("Dark chart").getAttribute("src")).toBe(lightImage));
    await act(async () => { slow.resolve(darkImage); await flush(); });
    expect(view.getByAltText("Dark chart").getAttribute("src")).toBe(lightImage);
    expect(resolveImage).toHaveBeenCalledTimes(2);
  });

  it("only tracks system changes in automatic mode and keeps the pool when the effective theme matches", async () => {
    const system = systemScheme(true);
    const resolveImage = vi.fn(async (url: string) => url === lightUrl ? lightImage : darkImage);
    const props = { ...base, output: themedOutput(), resolveImage };
    const view = render(<ReaderArticle {...props} />);
    await act(flush);
    expect(system.listeners.size).toBe(1);
    for (const theme of ["dark", "light", "sepia"] as const) {
      view.rerender(<ReaderArticle {...props} prefs={{ ...DEFAULT_PREFS, theme }} />);
      expect(system.listeners.size).toBe(0);
      system.change(false);
      system.change(true);
      await act(flush);
      expect(view.getByAltText("Dark chart").getAttribute("src")).toBe(theme === "dark" ? darkImage : lightImage);
    }
    view.rerender(<ReaderArticle {...props} />);
    await act(flush);
    expect(system.listeners.size).toBe(1);
    expect(resolveImage.mock.calls.map(([url]) => url)).toEqual([darkUrl, lightUrl, darkUrl]);
  });

  it("opens the static web and degraded capture samples through the same planner with one title", () => {
    for (const fixture of [articleSample, noteSample]) {
      const output = prepareReaderOutput(fixture.reader as MaterialRecord["reader"]);
      if (!output.ok) throw new Error(output.reason);
      const view = render(<ReaderArticle {...base} eager output={output} material={{ ...material, title: fixture.title }} />);
      expect(view.getAllByRole("heading", { name: fixture.title })).toHaveLength(1);
      expect(view.container.querySelector("[data-reader-plan]")).toBeTruthy();
      if (fixture === articleSample) {
        expect(output.plan.outline).toHaveLength(18);
        expect(view.container.querySelectorAll("pre")).toHaveLength(9);
        expect(view.container.textContent).toContain("styling arbitrary text ranges on a document by using JavaScript to create the ranges");
      } else {
        expect(view.container.textContent).toContain("Most reading tools optimise for collecting.");
      }
      view.unmount();
    }
  });

  it("opens only a declared companion in the native PDF view", () => {
    const url = "https://example.org/paper.pdf";
    const doc = outputFor([{ func: "par", id: "p", body: [
      { func: "link", id: "link", purpose: "navigate", name: "Related", dest: { kind: "url", url },
        body: [{ func: "text", id: "t", text: "Related" }] },
    ] }], { meta: { id: "meta", extent: "abstract", workKind: "paper",
      companions: [{ kind: "pdf", name: "Read PDF", dest: { kind: "url", url } }] } });
    const pdfAction = { disabled: false, downloading: false, failed: false, read: vi.fn() };
    const onReadLink = vi.fn();
    const onOpenLink = vi.fn();
    const props = { ...base, output: doc, pdfAction, onReadLink, onOpenLink, bylineExtra: <a href={url}>Open original</a> };
    const view = render(<ReaderArticle {...props} />);
    expect(view.getByRole("link", { name: "Open original" })).toBeTruthy();
    expect(view.getByText("Cite")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Read PDF" }));
    expect(pdfAction.read).toHaveBeenCalledOnce();
    fireEvent.click(view.getByText("Related"));
    expect(onReadLink).toHaveBeenCalledExactlyOnceWith(url);
    fireEvent.click(view.getByText("Related"), { metaKey: true });
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith(url);
    expect(pdfAction.read).toHaveBeenCalledOnce();
    view.rerender(<ReaderArticle {...props} pdfAction={{ ...pdfAction, disabled: true, downloading: true }} />);
    expect(view.getByText("Downloading PDF…")).toBeTruthy();
    fireEvent.click(view.getByRole("button", { name: "Read PDF" }));
    expect(pdfAction.read).toHaveBeenCalledOnce();
  });

  it("keeps reading preferences for full HTML and never infers an abstract from a URL or adapter", () => {
    const prefs = { ...DEFAULT_PREFS, font: "serif" as const, measure: "wide" as const, lineHeight: "loose" as const };
    const output = prepareReaderOutput(readerText("Abstract"));
    const paper = { ...material, finalUrl: "https://arxiv.org/abs/abc",
      extraction: { key: "arxiv-abs", origin: "platform_adapter" as const } };
    const pdfAction = { disabled: false, downloading: false, failed: false, read: vi.fn() };
    const view = render(<ReaderArticle {...base} prefs={prefs} output={output} material={paper} pdfAction={pdfAction} />);
    const typography = view.container.querySelector(".reader-viewport")?.getAttribute("style");
    expect(typography).toContain("var(--font-serif)");
    expect(typography).toContain("820px");
    expect(view.queryByText(/PDF|Cite/)).toBeNull();
    expect(view.getByText("Abstract")).toBeTruthy();
  });

  it("sets the document language and respects the user's line spacing", () => {
    const props = { ...base, material: { ...material, lang: "zh-Hans" }, output: prepareReaderOutput(readerText("中文")) };
    const { container, rerender } = render(<ReaderArticle {...props} prefs={DEFAULT_PREFS} />);
    expect(container.querySelector("article")?.lang).toBe("zh-Hans");
    const leading = () => container.querySelector<HTMLElement>(".reader-viewport")?.style.getPropertyValue("--reading-cjk-leading");
    const initial = Number(leading());
    rerender(<ReaderArticle {...props} prefs={{ ...DEFAULT_PREFS, lineHeight: "loose" }} />);
    expect(Number(leading())).toBeGreaterThan(initial);
  });

  it.each(["", "Stale search index"])("does not promise a preview when the reader is missing (plain export %j)", (plain) => {
    const quality: MaterialRecord["quality"] = { completeness: "none", conformance: "recoverable", safety: "degraded_plaintext", identityConfidence: "derived", warnings: [] };
    const empty: MaterialRecord = { ...material, plain, quality, problems: [{ code: "SOURCE_ARTICLE_TOO_LARGE", severity: "fatal", scope: "capture", recoverBy: "none" }] };
    const banner = <QualityBanner material={empty} low onOpenLink={vi.fn()} onOpenMaterial={vi.fn()} onReport={vi.fn()} rebuild="idle" />;
    const { container } = render(<ReaderArticle material={empty} content={content} output={prepareReaderOutput(undefined)} prefs={DEFAULT_PREFS} banner={banner} resolveImage={vi.fn()} onOpenLink={vi.fn()} />);
    expect(container.textContent).toContain("too large");
    expect(container.querySelector('[data-reader-error="missing"]')).toBeTruthy();
    expect(container.textContent).not.toMatch(/preview follows|1 min|Stale search index/);
    expect(container.querySelector("a")?.getAttribute("href")).toBe(material.finalUrl);
  });

  it("surfaces omitted media even on a previously saved platform extract", () => {
    const quality: MaterialRecord["quality"] = { completeness: "declared_full", conformance: "conformant", safety: "safe", identityConfidence: "strong", warnings: [{ code: "SOURCE_EMBEDDED_CONTENT_OMITTED", severity: "warning", scope: "representation", recoverBy: "none" }] };
    expect(qualityLabel({ ...material, extraction: { origin: "platform_adapter", key: "test" } }, { ...content, quality }).low).toBe(true);
  });

  it("only links local citations when the file has an actual source URL", () => {
    const file: MaterialRecord = { ...material, origin: "file", finalUrl: "https://file.local/Charts.md", url: "file:///Charts.md" };
    expect(citationFor(file, { quote: "Use the data." })).toBe("> Use the data.\n\n— Charts");
    expect(annotationsMarkdown(file, [])).not.toContain("file.local");
    expect(citationFor({ ...file, meta: { url: "https://example.org/chart" } }, { quote: "Use the data." })).toContain("(https://example.org/chart)");
  });

  it("uses titleNode once, retains links and respects other identical headings", () => {
    const body: Block[] = [
      { id: "title", func: "heading", level: 1, body: [
        { func: "link", id: "source", dest: { kind: "url", url: "https://example.org/a" }, purpose: "navigate",
          name: "Title", body: [{ id: "headingText", func: "text", text: "Charts" }] },
      ] },
      { id: "next", func: "heading", level: 2, body: [{ func: "text", id: "sub", text: "Charts" }] },
      { id: "return", func: "par", body: [
        { func: "link", id: "back", name: "Back", purpose: "navigate", dest: { kind: "node", target: "title" },
          body: [{ id: "backText", func: "text", text: "Back" }] },
      ] },
    ];
    const output = outputFor(body, { meta: { id: "meta", extent: "full", titleNode: "title" } });
    const onOpenLink = vi.fn();
    const view = render(<ReaderArticle {...base} output={output} material={{ ...material, title: "Edited" }} onOpenLink={onOpenLink} />);
    expect(view.container.querySelectorAll("h1")).toHaveLength(1);
    expect(view.queryByText("Edited")).toBeNull();
    expect(view.container.querySelector("h2")?.textContent).toBe("Charts");
    fireEvent.click(view.getByRole("link", { name: "Title" }));
    expect(onOpenLink).toHaveBeenCalledExactlyOnceWith("https://example.org/a");
    fireEvent.click(view.getByText("Back"));
    expect(document.activeElement).toBe(view.container.querySelector("h1"));
    view.rerender(<ReaderArticle {...base} output={outputFor(body)} />);
    expect(view.container.querySelectorAll("h1")).toHaveLength(2);
  });

  it("shows an explicit diagnostic for missing or invalid content, with no secondary text path", () => {
    const raw = { ...content, markdown: "# Do not show this", plain: "Do not show this" };
    const view = render(<ReaderArticle {...base} content={raw} output={prepareReaderOutput(undefined)} />);
    expect(view.getByRole("alert").getAttribute("data-reader-error")).toBe("missing");
    view.rerender(<ReaderArticle {...base} content={raw} output={prepareReaderOutput({ ...readerText("ok"), payload: "{}" })} />);
    expect(view.getByRole("alert").getAttribute("data-reader-error")).toBe("invalid");
    expect(view.container.textContent).not.toMatch(/Do not show this|1 min/);
  });

  it("uses the primary media clock and refuses to derive playback from visible text", () => {
    const resources: Resource[] = ["main", "other"].map((id) => ({
      id, kind: "audio", variants: [{ id: id + "Track", mime: "audio/mpeg", locator: { kind: "missing", reason: "Host" } }],
    }));
    const output = outputFor([{
      id: "turn", func: "q.utterance", speaker: "Speaker", body: [{ id: "p", func: "par", body: [
        { id: "t", func: "text", text: "00:31 is not actionable" },
        { id: "otherMoment", func: "link", purpose: "play", name: "Other", dest: { kind: "moment", media: "other", atMs: 50 },
          body: [{ func: "text", id: "otherText", text: "Other" }] },
      ] }],
    }], {
      profiles: ["transcript"], resources, meta: { id: "meta", extent: "full", primaryMedia: "main" },
      relations: [
        { kind: "timed", from: "turn", media: "main", startMs: 11100, endMs: 12100 },
        { kind: "timed", from: "t", media: "other", startMs: 0, endMs: 500 },
      ],
    });
    const seek = vi.fn();
    const view = render(<ReaderArticle {...base} output={output} onSeekTime={seek} />);
    expect(output.ok && output.cues).toHaveLength(1);
    expect(view.container.querySelector('[data-plan-style="speaker"]')?.textContent).toBe("Speaker");
    fireEvent.click(view.getByText("00:31 is not actionable"));
    fireEvent.click(view.getByRole("button", { name: "Other" }));
    expect(seek).not.toHaveBeenCalled();
    fireEvent.click(view.getByRole("button", { name: "00:11" }));
    expect(seek).toHaveBeenCalledExactlyOnceWith(11.1);
  });

  it("shows the images main serves on quire-image, and never a remote URL a resolver hands back", async () => {
    const answers: Record<string, string> = {
      "https://example.org/chart.png": `quire-image://cache/${KEY}`,
      "quire-figure://0123456789abcdef/1.png": "quire-image://figure/0123456789abcdef/1.png",
      "https://example.org/hotlink.png": "https://example.org/hotlink.png",
    };
    const resolveImage = vi.fn(async (url: string) => answers[url]);
    const resources: Resource[] = Object.keys(answers).map((url, index) => ({
      id: "source" + index, kind: "image", variants: [{ id: "v" + index, mime: "image/png",
        locator: index === 1 ? { kind: "figure", url } : { kind: "remote", url } }],
    }));
    const output = outputFor([{ func: "par", id: "p", body: resources.map(({ id }) => ({
      id: "use" + id, func: "image" as const, source: id, role: "photo" as const, alt: id,
    })) }], { resources });
    const { container } = render(<ReaderArticle {...base} output={output} resolveImage={resolveImage} />);
    await waitFor(() => expect(container.querySelectorAll('img[data-reader-image="resolved"]')).toHaveLength(2));
    expect(Array.from(container.querySelectorAll('img[data-reader-image="resolved"]'), (img) => img.getAttribute("src"))).toEqual([`quire-image://cache/${KEY}`, "quire-image://figure/0123456789abcdef/1.png"]);
    expect(container.querySelectorAll('[data-reader-image="unresolved"]')).toHaveLength(1);
  });
});
