import { readerImageLimits } from "./ReaderDocumentSurface";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ReaderDocumentSurface, readerDocumentOverview } from "./index";
import { renderedTextQuoteSelection, resolveTextQuoteRange } from "./text-quote-selection";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const HOST_IMAGE_SCHEMES = ["quire-image:"] as const;

function renderSurface(
  props: React.ComponentProps<typeof ReaderDocumentSurface>,
) {
  document.body.innerHTML = renderToStaticMarkup(
    <ReaderDocumentSurface {...props} />,
  );
  return document.body;
}

describe("ReaderDocumentSurface", () => {
  it("lets the host render runs of document text, never code", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: [
              { type: "text", value: "claim [ref] " },
              { type: "inlineCode", value: "[ref]" },
            ],
          },
          { type: "code", lang: null, meta: null, value: "[ref]" },
        ],
      },
      renderText: (value) =>
        value.split("[ref]").flatMap((part, index) =>
          index === 0 ? [part] : [<sup key={index}>1</sup>, part],
        ),
      schema: "reader.document.v2",
    });

    expect(surface.querySelector("p")?.innerHTML).toBe(
      "claim <sup>1</sup> <code>[ref]</code>",
    );
    expect(surface.querySelector("pre")?.textContent).toBe("[ref]");
  });

  it("renders GFM alerts as titled callouts and marks tight lists", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "blockquote",
            children: [
              { type: "paragraph", children: [{ type: "text", value: "[!TIP] Key takeaways" }] },
              {
                type: "list",
                ordered: false,
                spread: false,
                start: null,
                children: [{ type: "listItem", spread: false, children: [{ type: "paragraph", children: [{ type: "text", value: "Rerank first." }] }] }],
              },
            ],
          },
          {
            type: "blockquote",
            children: [{ type: "paragraph", children: [{ type: "text", value: "[!WARNING]\nCalibrate the judge." }] }],
          },
          { type: "blockquote", children: [{ type: "paragraph", children: [{ type: "text", value: "A plain quote." }] }] },
        ],
      },
      schema: "reader.document.v2",
    });

    const [tip, warning] = [...surface.querySelectorAll("aside.reader-callout")];
    expect(tip?.getAttribute("data-callout")).toBe("tip");
    expect(tip?.querySelector(".reader-callout-title")?.textContent).toBe("Key takeaways");
    expect(tip?.querySelector("ul")?.hasAttribute("data-tight")).toBe(true);
    expect(warning?.getAttribute("data-callout")).toBe("warning");
    expect(warning?.querySelector(".reader-callout-title")?.textContent).toBe("Warning");
    expect(warning?.querySelector("p:not(.reader-callout-title)")?.textContent).toBe("Calibrate the judge.");
    expect(surface.querySelector("blockquote")?.textContent).toBe("A plain quote.");
  });

  it("renders a blockquote that carries a callout kind as a labelled callout", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "blockquote",
            callout: "key-point",
            children: [{ type: "paragraph", children: [{ type: "strong", children: [{ type: "text", value: "Key point:" }] }, { type: "text", value: " Stable metrics aren't permanent." }] }],
          },
          {
            type: "blockquote",
            callout: "note",
            children: [
              { type: "paragraph", children: [{ type: "text", value: "Read The Samples" }] },
              { type: "paragraph", children: [{ type: "text", value: "Note that the samples are uncurated." }] },
            ],
          },
          { type: "blockquote", callout: "warning", children: [{ type: "paragraph", children: [{ type: "text", value: "Warning: rate limits apply." }] }] },
        ],
      },
      schema: "reader.document.v2",
    });

    const [keyPoint, note, warning] = [...surface.querySelectorAll("aside.reader-callout")];
    expect(keyPoint?.getAttribute("data-callout")).toBe("key-point");
    expect(keyPoint?.querySelector(".reader-callout-title")?.textContent).toBe("Key point");
    // The source's own "Key point:" lead-in is what the title already says.
    expect(keyPoint?.querySelector("p:not(.reader-callout-title)")?.textContent).toBe("Stable metrics aren't permanent.");
    expect(note?.querySelector(".reader-callout-title")?.textContent).toBe("Note");
    expect([...(note?.querySelectorAll("p:not(.reader-callout-title)") ?? [])].map((p) => p.textContent)).toEqual(["Read The Samples", "Note that the samples are uncurated."]);
    expect(warning?.querySelector(".reader-callout-title")?.textContent).toBe("Warning");
    expect(warning?.querySelector("p:not(.reader-callout-title)")?.textContent).toBe("rate limits apply.");
    expect(surface.querySelector("blockquote")).toBeNull();
  });

  it("lets the host render text in the GFM fallback too", () => {
    const surface = renderSurface({
      fallback: { content: "claim [ref] and *more [ref]* `[ref]`", format: "gfm" },
      payload: "",
      renderText: (value) =>
        value.split("[ref]").flatMap((part, index) =>
          index === 0 ? [part] : [<sup key={index}>1</sup>, part],
        ),
      schema: "none",
      showFallbackNotice: false,
    });

    expect(surface.querySelector("p")?.innerHTML).toBe(
      "claim <sup>1</sup> and <em>more <sup>1</sup></em> <code>[ref]</code>",
    );
  });

  it("renders canonical document anchors with surface-local DOM identifiers", () => {
    const props: React.ComponentProps<typeof ReaderDocumentSurface> = {
      fallback: { content: "Fallback", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            anchor: "section-7.1",
            type: "section",
            children: [
              {
                anchor: "section-7.1-1",
                type: "heading",
                depth: 2,
                children: [{ type: "text", value: "Field Lines" }],
              },
              {
                type: "paragraph",
                children: [
                  {
                    type: "link",
                    url: "https://www.rfc-editor.org/rfc/rfc9110.html#section-7.1-1",
                    targetAnchor: "section-7.1-1",
                    title: null,
                    children: [{ type: "text", value: "the definition" }],
                  },
                ],
              },
            ],
          },
        ],
      },
      schema: "reader.document.v2",
    };

    document.body.innerHTML = renderToStaticMarkup(
      <>
        <ReaderDocumentSurface {...props} />
        <ReaderDocumentSurface {...props} />
      </>,
    );

    const sections = document.body.querySelectorAll(
      '[data-reader-anchor="section-7.1"]',
    );
    const headings = document.body.querySelectorAll(
      '[data-reader-anchor="section-7.1-1"]',
    );
    expect(sections).toHaveLength(2);
    expect(headings).toHaveLength(2);
    expect(sections[0]?.id).not.toBe(sections[1]?.id);
    expect(headings[0]?.id).not.toBe(headings[1]?.id);
    const links = document.body.querySelectorAll(
      '[data-reader-link-anchor="section-7.1-1"]',
    );
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute("href")).toBe(`#${headings[0]?.id}`);
    expect(links[1]?.getAttribute("href")).toBe(`#${headings[1]?.id}`);
    expect(links[0]?.getAttribute("target")).toBeNull();
  });

  it("renders the strict v2 reader contract as semantic article elements", () => {
    const surface = renderSurface({
      fallback: { content: "This fallback must not render", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "section",
            children: [
              {
                type: "heading",
                depth: 2,
                children: [{ type: "text", value: "Method" }],
              },
              {
                type: "paragraph",
                children: [
                  {
                    type: "insert",
                    children: [{ type: "text", value: "added" }],
                  },
                  { type: "text", value: " " },
                  {
                    type: "mark",
                    children: [{ type: "text", value: "highlighted" }],
                  },
                  { type: "text", value: " H" },
                  {
                    type: "subscript",
                    children: [{ type: "text", value: "2" }],
                  },
                  { type: "text", value: "O x" },
                  {
                    type: "superscript",
                    children: [{ type: "text", value: "2" }],
                  },
                  { type: "text", value: " " },
                  {
                    type: "keyboard",
                    children: [{ type: "text", value: "⌘K" }],
                  },
                  { type: "text", value: " " },
                  {
                    type: "abbreviation",
                    title: "Application programming interface",
                    children: [{ type: "text", value: "API" }],
                  },
                  { type: "text", value: " " },
                  {
                    type: "cite",
                    children: [{ type: "text", value: "Knuth 1984" }],
                  },
                  { type: "text", value: " said " },
                  {
                    type: "quote",
                    children: [{ type: "text", value: "measure" }],
                  },
                  { type: "text", value: " for " },
                  {
                    type: "math",
                    display: false,
                    format: "tex",
                    label: null,
                    value: "E = mc^2",
                  },
                  { type: "text", value: "." },
                  {
                    type: "footnoteReference",
                    identifier: "note-1",
                    label: "1",
                  },
                  { type: "text", value: " Repeated evidence" },
                  {
                    type: "footnoteReference",
                    identifier: "note-1",
                    label: "1",
                  },
                ],
              },
            ],
          },
          {
            type: "figure",
            media: [
              {
                type: "image",
                url: "https://media.example.test/result.png",
                alt: "Benchmark result",
                title: null,
              },
            ],
            caption: [{ type: "text", value: "Figure 1. Benchmark result." }],
            credit: [{ type: "text", value: "Source: authors." }],
          },
          {
            type: "code",
            lang: "typescript",
            meta: null,
            value: "const result = 1;",
          },
          {
            type: "math",
            display: true,
            format: "tex",
            label: "Equation 1",
            value: "\\\\int_0^1 x^2 dx",
          },
          {
            type: "table",
            caption: [{ type: "text", value: "Table 1. Evaluation" }],
            head: {
              type: "tableSection",
              children: [
                {
                  type: "tableRow",
                  children: [
                    {
                      type: "tableCell",
                      align: "left",
                      colSpan: 1,
                      rowSpan: 1,
                      header: true,
                      scope: "col",
                      children: [
                        {
                          type: "paragraph",
                          children: [{ type: "text", value: "Metric" }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            bodies: [
              {
                type: "tableSection",
                children: [
                  {
                    type: "tableRow",
                    children: [
                      {
                        type: "tableCell",
                        align: "left",
                        colSpan: 1,
                        rowSpan: 1,
                        header: false,
                        scope: null,
                        children: [
                          {
                            type: "paragraph",
                            children: [{ type: "text", value: "Accuracy" }],
                          },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
            foot: null,
          },
          {
            type: "footnoteDefinition",
            identifier: "note-1",
            label: "1",
            children: [
              {
                type: "paragraph",
                children: [{ type: "text", value: "Supporting evidence." }],
              },
            ],
          },
        ],
      },
      schema: "reader.document.v2",
    });

    expect(
      surface.querySelector('[data-reader-schema="reader.document.v2"]'),
    ).not.toBeNull();
    expect(
      surface.querySelector("section[data-reader-section] h2")?.textContent,
    ).toBe("Method");
    expect(surface.querySelector("ins")?.textContent).toBe("added");
    expect(surface.querySelector("mark")?.textContent).toBe("highlighted");
    expect(surface.querySelector("sub")?.textContent).toBe("2");
    expect(surface.querySelector("sup")?.textContent).toBe("2");
    expect(surface.querySelector("kbd")?.textContent).toBe("⌘K");
    expect(surface.querySelector("abbr")?.getAttribute("title")).toBe(
      "Application programming interface",
    );
    expect(surface.querySelector("cite")?.textContent).toBe("Knuth 1984");
    expect(surface.querySelector("q")?.textContent).toBe("measure");
    expect(
      surface.querySelector('figure [data-reader-image="unresolved"]')
        ?.textContent,
    ).toBe("Benchmark result");
    expect(surface.querySelector("figcaption")?.textContent).toContain(
      "Figure 1. Benchmark result.",
    );
    expect(surface.querySelector("figcaption")?.textContent).toContain(
      "Source: authors.",
    );
    expect(
      surface.querySelector('pre[data-reader-code="raw"] code')?.textContent,
    ).toBe("const result = 1;");
    expect(
      surface.querySelector('[data-reader-math="inline"]')?.textContent,
    ).toContain("E = mc^2");
    expect(
      surface.querySelector('[data-reader-math="display"]')?.textContent,
    ).toContain("\\int_0^1 x^2 dx");
    expect(surface.querySelector("table caption")?.textContent).toBe(
      "Table 1. Evaluation",
    );
    expect(
      surface
        .querySelector('[role="region"].reader-document-table')
        ?.getAttribute("aria-label"),
    ).toBe("Scrollable table: Table 1. Evaluation");
    expect(surface.querySelector("thead th")?.getAttribute("scope")).toBe(
      "col",
    );
    expect(surface.querySelector("tbody td")?.textContent).toBe("Accuracy");
    const footnoteReferences = Array.from(
      surface.querySelectorAll<HTMLAnchorElement>(
        '[data-reader-footnote-ref="note-1"]',
      ),
    );
    expect(footnoteReferences).toHaveLength(2);
    expect(footnoteReferences[0]?.id).not.toBe(footnoteReferences[1]?.id);
    const footnoteDefinition = surface.querySelector<HTMLElement>(
      '[data-reader-footnote-definition="note-1"]',
    );
    expect(footnoteDefinition?.id).toBeTruthy();
    expect(footnoteReferences[0]?.getAttribute("href")).toBe(
      `#${footnoteDefinition?.id}`,
    );
    expect(footnoteDefinition?.textContent).toContain("Supporting evidence.");
    const footnoteBacklinks = Array.from(
      surface.querySelectorAll<HTMLAnchorElement>(
        '[data-reader-footnote-backref="note-1"]',
      ),
    );
    expect(footnoteBacklinks).toHaveLength(2);
    expect(footnoteBacklinks.map((link) => link.getAttribute("href"))).toEqual(
      footnoteReferences.map((reference) => `#${reference.id}`),
    );
    expect(surface.textContent).not.toContain("This fallback must not render");
  });

  it("resolves inline and bibliography destinations and renders old dangling references safely", () => {
    const link = (id: string) => ({
      type: "link", url: `https://example.test/paper#${id}`, targetAnchor: id,
      title: null, children: [{ type: "text", value: id }],
    });
    const original = link("omitted");
    const surface = renderSurface({
      schema: "reader.document.v2",
      fallback: { content: "Fallback", format: "plain" },
      payload: {
        type: "root", losses: [],
        children: [
          { type: "paragraph", children: [
            link("ref1"), link("bib1"), original,
            { type: "footnoteReference", identifier: "old-missing", label: "†" },
          ] },
          { type: "paragraph", children: [
            { type: "anchor", anchor: "ref1", children: [{ type: "text", value: "Note" }] },
          ] },
          { type: "list", ordered: true, start: null, spread: false, children: [
            { type: "listItem", anchor: "bib1", spread: false, children: [
              { type: "paragraph", children: [{ type: "text", value: "Paper" }] },
            ] },
          ] },
        ],
      },
    });
    for (const id of ["ref1", "bib1"]) {
      const target = surface.querySelector(`[data-reader-anchor="${id}"]`);
      expect(target?.id).toBeTruthy();
      expect(surface.querySelector(`[data-reader-link-anchor="${id}"]`)?.getAttribute("href")).toBe(`#${target?.id}`);
    }
    expect(surface.querySelector('a[href="https://example.test/paper#omitted"]')?.textContent).toBe("omitted");
    expect(surface.querySelector("sup")?.textContent).toBe("†");
    expect(surface.querySelector("sup a")).toBeNull();
    expect(original.targetAnchor).toBe("omitted");
  });

  it("keeps arbitrary footnote identifiers injective and namespaces anchors per reader surface", () => {
    const selectorSafeIdentifiers = ["?", "-3f-", "雪", "💡"];
    const identifiers = [...selectorSafeIdentifiers, "\ud800", "�"];
    const payload = {
      type: "root",
      losses: [],
      children: [
        {
          type: "paragraph",
          children: identifiers.map((identifier, index) => ({
            type: "footnoteReference",
            identifier,
            label: String(index + 1),
          })),
        },
        ...identifiers.map((identifier, index) => ({
          type: "footnoteDefinition",
          identifier,
          label: String(index + 1),
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: `Definition ${index + 1}` }],
            },
          ],
        })),
      ],
    };
    const props = {
      fallback: { content: "fallback", format: "plain" } as const,
      payload,
      schema: "reader.document.v2",
    };

    document.body.innerHTML = renderToStaticMarkup(
      <>
        <ReaderDocumentSurface {...props} />
        <ReaderDocumentSurface {...props} />
      </>,
    );

    const surfaces = Array.from(
      document.body.querySelectorAll<HTMLElement>(
        '[data-reader-schema="reader.document.v2"]',
      ),
    );
    expect(surfaces).toHaveLength(2);
    const allIds = Array.from(
      document.body.querySelectorAll<HTMLElement>("[id]"),
    )
      .map((element) => element.id)
      .filter((id) => id.includes("footnote"));
    expect(new Set(allIds).size).toBe(allIds.length);

    for (const surface of surfaces) {
      for (const identifier of selectorSafeIdentifiers) {
        const reference = surface.querySelector<HTMLAnchorElement>(
          `[data-reader-footnote-ref="${identifier}"]`,
        );
        const definition = surface.querySelector<HTMLElement>(
          `[data-reader-footnote-definition="${identifier}"]`,
        );
        const backlink = surface.querySelector<HTMLAnchorElement>(
          `[data-reader-footnote-backref="${identifier}"]`,
        );
        expect(reference?.getAttribute("href")).toBe(`#${definition?.id}`);
        expect(backlink?.getAttribute("href")).toBe(`#${reference?.id}`);
      }
    }
  });

  it("loads host-resolved images asynchronously, caches safe results, and aborts on unmount", async () => {
    let resolveFirstResolution: (value: string | undefined) => void = () =>
      undefined;
    const firstResolution = new Promise<string | undefined>((resolve) => {
      resolveFirstResolution = resolve;
    });
    const resolveImageSource = vi.fn(
      (_sourceUrl: string, _signal: AbortSignal) => firstResolution,
    );
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const props = {
      fallback: { content: "fallback", format: "plain" } as const,
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "image",
                url: "https://media.example.test/chart.png",
                alt: "Resolved chart",
                title: null,
              },
            ],
          },
        ],
      },
      resolveImageSource,
      schema: "reader.document.v2",
    };

    await act(async () => root.render(<ReaderDocumentSurface {...props} />));
    expect(
      container.querySelector('[data-reader-image="loading"]'),
    ).not.toBeNull();
    expect(container.querySelector("img")).toBeNull();

    await act(async () => {
      resolveFirstResolution("data:image/png;base64,iVBORw0KGgo=");
      await firstResolution;
    });
    expect(container.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );

    await act(async () => root.unmount());
    expect(resolveImageSource.mock.calls[0]?.[1].aborted).toBe(true);

    const cachedContainer = document.createElement("div");
    const cachedRoot = createRoot(cachedContainer);
    await act(async () =>
      cachedRoot.render(<ReaderDocumentSurface {...props} />),
    );
    expect(cachedContainer.querySelector("img")?.getAttribute("src")).toBe(
      "data:image/png;base64,iVBORw0KGgo=",
    );
    expect(resolveImageSource).toHaveBeenCalledTimes(1);
    await act(async () => cachedRoot.unmount());
  });

  it("automatically resolves remote article media without an approval action", async () => {
    const resolveImageSource = vi.fn(async () => undefined);
    const resolveRemoteImageSource = vi.fn(
      async () => "data:image/png;base64,iVBORw0KGgo=",
    );
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/tracker.png",
                    alt: "Remote chart",
                    title: null,
                  },
                ],
              },
            ],
          }}
          resolveImageSource={resolveImageSource}
          resolveRemoteImageSource={resolveRemoteImageSource}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
    });

    expect(resolveImageSource).not.toHaveBeenCalled();
    expect(resolveRemoteImageSource).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('img[data-reader-image="resolved"]'),
    ).not.toBeNull();
    expect(
      container.querySelector('button[data-reader-load-remote-image=""]'),
    ).toBeNull();
    await act(async () => root.unmount());
  });

  it("names table regions while external media is being resolved", () => {
    const surface = renderSurface({
      fallback: { content: "fallback", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "image",
                url: "https://media.example.test/architecture.png",
                alt: "Architecture diagram",
                title: "Figure 2",
              },
              {
                type: "image",
                url: "https://media.example.test/latency.png",
                alt: "",
                title: "Latency plot",
              },
            ],
          },
          {
            type: "table",
            caption: [],
            foot: null,
            bodies: [],
            head: {
              type: "tableSection",
              children: [
                {
                  type: "tableRow",
                  children: [
                    {
                      type: "tableCell",
                      align: null,
                      colSpan: 1,
                      rowSpan: 1,
                      header: true,
                      scope: "col",
                      children: [{ type: "paragraph", children: [{ type: "text", value: "Topic" }] }],
                    },
                    {
                      type: "tableCell",
                      align: null,
                      colSpan: 1,
                      rowSpan: 1,
                      header: true,
                      scope: "col",
                      children: [{ type: "paragraph", children: [{ type: "text", value: "Finding" }] }],
                    },
                  ],
                },
              ],
            },
          },
          {
            type: "table",
            caption: [],
            foot: null,
            bodies: [],
            head: {
              type: "tableSection",
              children: [
                {
                  type: "tableRow",
                  children: [
                    {
                      type: "tableCell",
                      align: null,
                      colSpan: 1,
                      rowSpan: 1,
                      header: true,
                      scope: "col",
                      children: [{ type: "paragraph", children: [{ type: "text", value: "Model" }] }],
                    },
                    {
                      type: "tableCell",
                      align: null,
                      colSpan: 1,
                      rowSpan: 1,
                      header: true,
                      scope: "col",
                      children: [{ type: "paragraph", children: [{ type: "text", value: "Accuracy" }] }],
                    },
                  ],
                },
              ],
            },
          },
        ],
      },
      resolveRemoteImageSource: async () => undefined,
      schema: "reader.document.v2",
    });

    expect(
      Array.from(
        surface.querySelectorAll<HTMLElement>(
          ".reader-document-table[role=region]",
        ),
        (region) => region.getAttribute("aria-label"),
      ),
    ).toEqual([
      "Scrollable table: Topic / Finding",
      "Scrollable table: Model / Accuracy",
    ]);
  });

  it("keeps a failed remote image retry distinguishable by its alt and title", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const resolveRemoteImageSource = vi.fn(async () => undefined);
    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/retry.png",
                    alt: "Benchmark chart",
                    title: "Validation set",
                  },
                ],
              },
            ],
          }}
          resolveImageSource={async () => undefined}
          resolveRemoteImageSource={resolveRemoteImageSource}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    const retryButton = container.querySelector<HTMLButtonElement>(
      'button[data-reader-load-remote-image=""]',
    );
    expect(resolveRemoteImageSource).toHaveBeenCalledTimes(1);
    expect(retryButton?.textContent).toBe("Retry remote image");
    expect(retryButton?.getAttribute("aria-label")).toBe(
      "Retry remote image: Benchmark chart — Validation set",
    );

    await act(async () => {
      retryButton?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(resolveRemoteImageSource).toHaveBeenCalledTimes(2);
    await act(async () => root.unmount());
  });

  it("automatically resolves remote media again when the reader payload changes", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const resolvePinnedImage = vi.fn(async () => undefined);
    const firstRemoteResolver = vi.fn(async () => undefined);
    const secondRemoteResolver = vi.fn(async () => undefined);
    const payload = (version: string) => ({
      type: "root",
      losses: [],
      children: [
        {
          type: "paragraph",
          children: [
            { type: "text", value: version },
            {
              type: "image",
              url: "https://media.example.test/shared-versioned.png",
              alt: "Versioned chart",
              title: null,
            },
          ],
        },
      ],
    });
    const renderVersion = async (
      version: string,
      resolveRemoteImageSource: typeof firstRemoteResolver,
    ) => {
      await act(async () => {
        root.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={payload(version)}
            resolveImageSource={resolvePinnedImage}
            resolveRemoteImageSource={resolveRemoteImageSource}
            schema="reader.document.v2"
          />,
        );
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    await renderVersion("Version one", firstRemoteResolver);
    expect(firstRemoteResolver).toHaveBeenCalledTimes(1);
    expect(resolvePinnedImage).not.toHaveBeenCalled();

    await renderVersion("Version two", secondRemoteResolver);

    expect(secondRemoteResolver).toHaveBeenCalledTimes(1);
    expect(
      container.querySelector('button[data-reader-load-remote-image=""]')
        ?.textContent,
    ).toBe("Retry remote image");
    await act(async () => root.unmount());
  });

  it("coalesces repeated image URLs while keeping every rendered image", async () => {
    let finishResolution: (value: string | undefined) => void = () => undefined;
    const pending = new Promise<string | undefined>((resolve) => {
      finishResolution = resolve;
    });
    const resolveImageSource = vi.fn(() => pending);
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/shared.png",
                    alt: "First use",
                    title: null,
                  },
                  {
                    type: "image",
                    url: "https://media.example.test/shared.png",
                    alt: "Second use",
                    title: null,
                  },
                ],
              },
            ],
          }}
          resolveImageSource={resolveImageSource}
          schema="reader.document.v2"
        />,
      );
    });

    expect(resolveImageSource).toHaveBeenCalledTimes(1);
    expect(
      container.querySelectorAll('[data-reader-image="loading"]'),
    ).toHaveLength(2);

    await act(async () => {
      finishResolution("data:image/png;base64,iVBORw0KGgo=");
      await pending;
    });

    expect(
      container.querySelectorAll('img[data-reader-image="resolved"]'),
    ).toHaveLength(2);
    await act(async () => root.unmount());
  });

  it("bounds unique asynchronous image requests per reader surface", async () => {
    readerImageLimits.maxRequestsPerSurface = 32;
    readerImageLimits.maxPendingRequests = 64;
    const resolveImageSource = vi.fn(async () => undefined);
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const images = Array.from({ length: 33 }, (_, index) => ({
      type: "image" as const,
      url: `https://media.example.test/image-${index}.png`,
      alt: `Image ${index}`,
      title: null,
    }));

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [{ type: "paragraph", children: images }],
          }}
          resolveImageSource={resolveImageSource}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
    });

    expect(resolveImageSource).toHaveBeenCalledTimes(32);
    expect(
      container.querySelectorAll('[data-reader-image="unresolved"]'),
    ).toHaveLength(33);
    await act(async () => root.unmount());
  });

  it("queues image resolution with bounded global concurrency", async () => {
    const completions: Array<(value: string | undefined) => void> = [];
    const resolveImageSource = vi.fn(
      (_sourceUrl: string, signal: AbortSignal) =>
        new Promise<string | undefined>((resolve) => {
          completions.push(resolve);
          signal.addEventListener("abort", () => resolve(undefined), {
            once: true,
          });
        }),
    );
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: Array.from({ length: 10 }, (_, index) => ({
                  type: "image" as const,
                  url: `https://media.example.test/concurrent-${index}.png`,
                  alt: `Concurrent ${index}`,
                  title: null,
                })),
              },
            ],
          }}
          resolveImageSource={resolveImageSource}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
    });

    expect(resolveImageSource).toHaveBeenCalledTimes(6);
    await act(async () => {
      completions.shift()?.(undefined);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(resolveImageSource).toHaveBeenCalledTimes(7);
    await act(async () => root.unmount());
  });

  it("times out non-cooperative image slots so a later reader surface can resolve", async () => {
    vi.useFakeTimers();
    const blockedContainer = document.createElement("div");
    const laterContainer = document.createElement("div");
    document.body.replaceChildren(blockedContainer, laterContainer);
    const blockedRoot = createRoot(blockedContainer);
    const laterRoot = createRoot(laterContainer);
    const blockingSignals: AbortSignal[] = [];
    const neverSettles = vi.fn((_sourceUrl: string, signal: AbortSignal) => {
      blockingSignals.push(signal);
      return new Promise<string | undefined>(() => undefined);
    });
    let liveBlockingResolversWhenLaterStarted = Number.POSITIVE_INFINITY;
    const resolvesLater = vi.fn(async () => {
      liveBlockingResolversWhenLaterStarted = blockingSignals.filter(
        (signal) => !signal.aborted,
      ).length;
      return "data:image/png;base64,iVBORw0KGgo=";
    });

    try {
      await act(async () => {
        blockedRoot.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={{
              type: "root",
              losses: [],
              children: [
                {
                  type: "paragraph",
                  children: Array.from({ length: 6 }, (_, index) => ({
                    type: "image" as const,
                    url: `https://media.example.test/hung-${index}.png`,
                    alt: `Hung ${index}`,
                    title: null,
                  })),
                },
              ],
            }}
            resolveImageSource={neverSettles}
            schema="reader.document.v2"
          />,
        );
      });
      expect(neverSettles).toHaveBeenCalledTimes(6);

      await act(async () => {
        laterRoot.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={{
              type: "root",
              losses: [],
              children: [
                {
                  type: "paragraph",
                  children: [
                    {
                      type: "image",
                      url: "https://media.example.test/later.png",
                      alt: "Later chart",
                      title: null,
                    },
                  ],
                },
              ],
            }}
            resolveImageSource={resolvesLater}
            schema="reader.document.v2"
          />,
        );
      });
      expect(resolvesLater).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000);
        await Promise.resolve();
      });

      expect(resolvesLater).toHaveBeenCalledTimes(1);
      expect(liveBlockingResolversWhenLaterStarted).toBeLessThan(6);
      expect(
        laterContainer.querySelector('img[data-reader-image="resolved"]'),
      ).not.toBeNull();
    } finally {
      await act(async () => {
        blockedRoot.unmount();
        laterRoot.unmount();
      });
      vi.clearAllTimers();
      vi.useRealTimers();
    }
  });

  it("bounds pending image work, removes queued aborts, and leaves capacity for later surfaces", async () => {
    readerImageLimits.maxRequestsPerSurface = 32;
    readerImageLimits.maxPendingRequests = 64;
    const firstContainer = document.createElement("div");
    const secondContainer = document.createElement("div");
    const overflowContainer = document.createElement("div");
    const laterContainer = document.createElement("div");
    document.body.replaceChildren(
      firstContainer,
      secondContainer,
      overflowContainer,
      laterContainer,
    );
    const firstRoot = createRoot(firstContainer);
    const secondRoot = createRoot(secondContainer);
    const overflowRoot = createRoot(overflowContainer);
    const laterRoot = createRoot(laterContainer);
    const neverSettles = vi.fn(
      () => new Promise<string | undefined>(() => undefined),
    );
    const overflowResolver = vi.fn(async () => undefined);
    const laterResolver = vi.fn(
      async () => "data:image/png;base64,iVBORw0KGgo=",
    );
    const surface = (prefix: string) => (
      <ReaderDocumentSurface
        fallback={{ content: "fallback", format: "plain" }}
        payload={{
          type: "root",
          losses: [],
          children: [
            {
              type: "paragraph",
              children: Array.from({ length: 32 }, (_, index) => ({
                type: "image" as const,
                url: `https://media.example.test/${prefix}-${index}.png`,
                alt: `${prefix} ${index}`,
                title: null,
              })),
            },
          ],
        }}
        resolveImageSource={neverSettles}
        schema="reader.document.v2"
      />
    );

    await act(async () => firstRoot.render(surface("first")));
    await act(async () => secondRoot.render(surface("second")));
    await act(async () => {
      overflowRoot.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/overflow.png",
                    alt: "Overflow chart",
                    title: null,
                  },
                ],
              },
            ],
          }}
          resolveImageSource={overflowResolver}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(overflowResolver).not.toHaveBeenCalled();

    await act(async () => {
      firstRoot.unmount();
      secondRoot.unmount();
      await Promise.resolve();
    });
    expect(neverSettles).toHaveBeenCalledTimes(6);

    await act(async () => {
      laterRoot.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/after-abort.png",
                    alt: "After abort",
                    title: null,
                  },
                ],
              },
            ],
          }}
          resolveImageSource={laterResolver}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(overflowResolver).not.toHaveBeenCalled();
    expect(laterResolver).toHaveBeenCalledTimes(1);
    expect(
      laterContainer.querySelector('img[data-reader-image="resolved"]'),
    ).not.toBeNull();
    await act(async () => {
      overflowRoot.unmount();
      laterRoot.unmount();
    });
  });

  it("stops retaining resolved data URLs after the per-surface media budget", async () => {
    const largeSafeImage = `data:image/png;base64,${"A".repeat(8_000_000)}`;
    const resolveImageSource = vi.fn(async () => largeSafeImage);
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: Array.from({ length: 3 }, (_, index) => ({
                  type: "image" as const,
                  url: `https://media.example.test/large-${index}.png`,
                  alt: `Large ${index}`,
                  title: null,
                })),
              },
            ],
          }}
          resolveImageSource={resolveImageSource}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container.querySelectorAll('img[data-reader-image="resolved"]'),
    ).toHaveLength(2);
    expect(
      container.querySelectorAll('[data-reader-image="unresolved"]'),
    ).toHaveLength(1);
    await act(async () => root.unmount());
  }, 15_000);

  it("applies the same retained-media budget to synchronous host images", () => {
    const largeSafeImage = `data:image/png;base64,${"A".repeat(8_000_000)}`;
    const surface = renderSurface({
      fallback: { content: "fallback", format: "plain" },
      imageSourceFor: () => largeSafeImage,
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: Array.from({ length: 3 }, (_, index) => ({
              type: "image" as const,
              url: `https://media.example.test/synchronous-${index}.png`,
              alt: `Synchronous ${index}`,
              title: null,
            })),
          },
        ],
      },
      schema: "reader.document.v2",
    });

    expect(
      surface.querySelectorAll('img[data-reader-image="resolved"]'),
    ).toHaveLength(2);
    expect(
      surface.querySelectorAll('[data-reader-image="unresolved"]'),
    ).toHaveLength(1);
  }, 15_000);

  it("shows a cached SVG figure and still refuses other data URLs", () => {
    const sources: Record<string, string> = {
      "https://media.example.test/diagram.svg": "data:image/svg+xml;base64,PHN2Zy8+",
      "https://media.example.test/page.html": "data:text/html;base64,PHNjcmlwdC8+",
      "https://media.example.test/encoded.svg": "data:image/svg+xml,%3Csvg%2F%3E",
    };
    const surface = renderSurface({
      fallback: { content: "fallback", format: "plain" },
      imageSourceFor: (sourceUrl) => sources[sourceUrl],
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: Object.keys(sources).map((url) => ({
              type: "image" as const,
              url,
              alt: url,
              title: null,
            })),
          },
        ],
      },
      schema: "reader.document.v2",
    });

    const resolved = surface.querySelectorAll(
      'img[data-reader-image="resolved"]',
    );
    expect(Array.from(resolved, (image) => image.getAttribute("src"))).toEqual([
      "data:image/svg+xml;base64,PHN2Zy8+",
    ]);
    expect(
      surface.querySelectorAll('[data-reader-image="unresolved"]'),
    ).toHaveLength(2);
  });

  it("shows images the host serves on its own schemes, and only on the schemes it declares", () => {
    const key = "a".repeat(64);
    const sources: Record<string, string> = {
      "https://media.example.test/cached.png": `quire-image://cache/${key}`,
      "https://media.example.test/figure.png": "app-figure://8667175ac66aac06/2.png",
      "https://media.example.test/remote.png": "https://media.example.test/remote.png",
    };
    const payload = {
      type: "root",
      losses: [],
      children: [
        {
          type: "paragraph",
          children: Object.keys(sources).map((url) => ({
            type: "image" as const,
            url,
            alt: url,
            title: null,
          })),
        },
      ],
    };
    const resolvedSources = (hostImageSchemes?: readonly string[]) =>
      Array.from(
        renderSurface({
          fallback: { content: "fallback", format: "plain" },
          hostImageSchemes,
          imageSourceFor: (sourceUrl) => sources[sourceUrl],
          payload,
          schema: "reader.document.v2",
        }).querySelectorAll('img[data-reader-image="resolved"]'),
        (image) => image.getAttribute("src"),
      );

    expect(resolvedSources(["quire-image:"])).toEqual([`quire-image://cache/${key}`]);
    expect(resolvedSources(["quire-image:", "app-figure:"])).toEqual([
      `quire-image://cache/${key}`,
      "app-figure://8667175ac66aac06/2.png",
    ]);
    expect(resolvedSources(undefined)).toEqual([]);
  });

  it("accepts a resolver's answer on a host image scheme", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const resolveImageSource = vi.fn(async () => `quire-image://cache/${"b".repeat(64)}`);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          hostImageSchemes={HOST_IMAGE_SCHEMES}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/cached.png",
                    alt: "Cached",
                    title: null,
                  },
                ],
              },
            ],
          }}
          resolveImageSource={resolveImageSource}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(
      container
        .querySelector('img[data-reader-image="resolved"]')
        ?.getAttribute("src"),
    ).toBe(`quire-image://cache/${"b".repeat(64)}`);
    await act(async () => root.unmount());
  });

  it("refuses a host image scheme that would reach the network", () => {
    expect(() =>
      renderSurface({
        fallback: { content: "fallback", format: "plain" },
        hostImageSchemes: ["https:"],
        payload: { type: "root", losses: [], children: [] },
        schema: "reader.document.v2",
      }),
    ).toThrow(/https: is not a host image scheme/);
    expect(() =>
      renderSurface({
        fallback: { content: "fallback", format: "plain" },
        hostImageSchemes: ["quire-image"],
        payload: { type: "root", losses: [], children: [] },
        schema: "reader.document.v2",
      }),
    ).toThrow(/quire-image is not a host image scheme/);
  });

  it("lazily enhances bounded code and TeX while preserving source fallbacks", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    // A synchronous act commits the first render and flushes its effects, but
    // the highlighter result only lands in a later promise callback. The source
    // fallback is therefore observable even when the highlighter is already
    // loaded, which an async act would race (it keeps flushing across tasks).
    act(() => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "code",
                lang: "typescript",
                meta: null,
                value: "const result: number = 1;",
              },
              {
                type: "math",
                display: true,
                format: "tex",
                label: "Energy equation",
                value: "E = mc^2",
              },
              {
                type: "math",
                display: true,
                format: "mathml",
                label: "Preserved MathML source",
                value: "<math><mi>x</mi></math>",
              },
              {
                type: "math",
                display: true,
                format: "mathml",
                label: "Rejected MathML source",
                value: "<math><script>alert(1)</script><mi>x</mi></math>",
              },
            ],
          }}
          schema="reader.document.v2"
        />,
      );
    });

    expect(
      container.querySelector('[data-reader-code="raw"]')?.textContent,
    ).toContain("const result: number = 1;");
    expect(
      container.querySelector('[aria-label="Rejected MathML source"]')
        ?.textContent,
    ).toBe("<math><script>alert(1)</script><mi>x</mi></math>");
    expect(container.querySelector("script")).toBeNull();

    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (
        container.querySelector('[data-reader-code="highlighted"]') &&
        container.querySelector('[aria-label="Energy equation"] .katex') &&
        container.querySelector('[aria-label="Preserved MathML source"] math')
      ) {
        break;
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    }

    expect(
      container.querySelector('[data-reader-code="highlighted"]')?.textContent,
    ).toBe("const result: number = 1;");
    expect(
      container.querySelectorAll(".reader-code-token").length,
    ).toBeGreaterThan(1);
    expect(
      container.querySelector('[aria-label="Energy equation"] .katex'),
    ).not.toBeNull();
    const formula = container.querySelector<HTMLElement>(
      '[aria-label="Energy equation"]',
    )!;
    expect(formula.getAttribute("data-reader-math-status")).toBe("rendered");
    // A display formula can be only a few pixels wider than a narrow column.
    Object.defineProperties(formula, {
      clientWidth: { value: 380 },
      scrollWidth: { value: 383 },
    });
    await act(async () => {
      window.dispatchEvent(new Event("resize"));
      await new Promise((resolve) => setTimeout(resolve, 140));
    });
    expect(formula.getAttribute("data-reader-math-overflow")).toBe("true");
    expect(formula.tabIndex).toBe(0);
    expect(
      container
        .querySelector('[aria-label="Preserved MathML source"]')
        ?.getAttribute("data-reader-math-status"),
    ).toBe("rendered");
    expect(
      container
        .querySelector('[aria-label="Rejected MathML source"]')
        ?.getAttribute("data-reader-math-status"),
    ).toBe("source");
    await act(async () => root.unmount());
  });

  it.each([
    {
      display: true,
      expectedText: "tr",
      label: "Legacy equation macro",
      value: String.raw`\begin{equation}\newcommand{tr}{\mathop{\text{tr}}}\max_{\boldsymbol{\Phi}} \tr(\boldsymbol{G}^{\top}\boldsymbol{\Phi})\end{equation}`,
    },
    {
      display: true,
      expectedText: "logsumexp",
      label: "Legacy gather macros",
      value:
        "\\begin{gather}\\newcommand{logsumexp}{\\mathop{\\text{logsumexp}}}\\newcommand{softmax}{\\mathop{\\text{softmax}}}\\boldsymbol{x} = (x_1, x_2, \\cdots, x_n) \\in \\mathbb{R}^n \\\\ \\logsumexp(\\boldsymbol{x}) = \\log\\sum_{i=1}^n e^{x_i} \\\\ \\softmax(\\boldsymbol{x}) = \\frac{e^{\\boldsymbol{x}}}{\\sum_{i=1}^n e^{x_i}} \\\\ \\end{gather}",
    },
    {
      display: false,
      expectedText: "msign",
      label: "Legacy inline macro",
      value: String.raw`\newcommand{msign}{\mathop{\text{msign}}}\msign`,
    },
  ])(
    "repairs legacy bare-name newcommand declarations from feed math: $label",
    async ({ display, expectedText, label, value }) => {
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      const root = createRoot(container);

      await act(async () => {
        root.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={{
              type: "root",
              losses: [],
              children: display
                ? [
                    {
                      type: "math",
                      display,
                      format: "tex",
                      label,
                      value,
                    },
                  ]
                : [
                    {
                      type: "paragraph",
                      children: [
                        {
                          type: "math",
                          display,
                          format: "tex",
                          label,
                          value,
                        },
                      ],
                    },
                  ],
            }}
            schema="reader.document.v2"
          />,
        );
      });

      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (
          container.querySelector(`[aria-label="${label}"] .katex`) ||
          container.querySelector(`[aria-label="${label}"] .katex-error`)
        ) {
          break;
        }
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
      }

      const formula = container.querySelector(`[aria-label="${label}"]`);
      expect(formula?.querySelector(".katex")).not.toBeNull();
      expect(formula?.querySelector(".katex-error")).toBeNull();
      expect(formula?.getAttribute("data-reader-math-status")).toBe("rendered");
      expect(formula?.textContent).toContain(expectedText);

      await act(async () => root.unmount());
    },
  );

  it("keeps invalid TeX as source instead of treating KaTeX error markup as rendered math", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const value = "\\frac{unterminated";

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "math",
                display: true,
                format: "tex",
                label: "Invalid feed formula",
                value,
              },
            ],
          }}
          schema="reader.document.v2"
        />,
      );
    });

    const formula = container.querySelector(
      '[aria-label="Invalid feed formula"]',
    );
    for (let attempt = 0; attempt < 100; attempt += 1) {
      if (formula?.getAttribute("data-reader-math-enhancement") === "settled") {
        break;
      }
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
    }

    expect(formula?.getAttribute("data-reader-math-enhancement")).toBe(
      "settled",
    );
    expect(formula?.getAttribute("data-reader-math-status")).toBe("source");
    expect(formula?.querySelector(".katex-error")).toBeNull();
    expect(formula?.textContent).toBe(value);

    await act(async () => root.unmount());
  });

  it("renders MathML Core multiscripts without turning content into markup", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const value =
      "<math><mmultiscripts><mi>R</mi><mn>1</mn><none/><mprescripts><mn>3</mn><mtext>&lt;script&gt;alert(1)&lt;/script&gt;</mtext></mprescripts></mmultiscripts></math>";

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "math",
                display: true,
                format: "mathml",
                label: "Multiscript formula",
                value,
              },
            ],
          }}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
    });

    expect(
      container.querySelector('[aria-label="Multiscript formula"] math'),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[aria-label="Multiscript formula"] mmultiscripts',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[aria-label="Multiscript formula"] mmultiscripts mprescripts',
      ),
    ).not.toBeNull();
    expect(
      container.querySelector(
        '[aria-label="Multiscript formula"] mmultiscripts',
      )?.textContent,
    ).toBe("R13<script>alert(1)</script>");
    expect(container.querySelector("script")).toBeNull();
    expect(
      container
        .querySelector('[aria-label="Multiscript formula"]')
        ?.getAttribute("data-reader-math-status"),
    ).toBe("rendered");

    await act(async () => root.unmount());
  });

  it.each([
    {
      format: "mathml" as const,
      nextValue: "<math><script>alert(1)</script><mi>x</mi></math>",
      scenario: "rejected MathML",
    },
    {
      format: "tex" as const,
      nextValue: "x".repeat(10_001),
      scenario: "over-limit TeX",
    },
  ])(
    "clears a previous KaTeX render before showing $scenario source",
    async ({ format, nextValue }) => {
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      const root = createRoot(container);
      const payloadFor = (nextFormat: "mathml" | "tex", value: string) => ({
        type: "root" as const,
        losses: [],
        children: [
          {
            type: "math" as const,
            display: true,
            format: nextFormat,
            label: "Changing formula",
            value,
          },
        ],
      });

      await act(async () => {
        root.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={payloadFor("tex", "E = mc^2")}
            schema="reader.document.v2"
          />,
        );
      });
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (container.querySelector('[aria-label="Changing formula"] .katex'))
          break;
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
        });
      }
      expect(
        container.querySelector('[aria-label="Changing formula"] .katex'),
      ).not.toBeNull();

      await act(async () => {
        root.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={payloadFor(format, nextValue)}
            schema="reader.document.v2"
          />,
        );
      });

      const formula = container.querySelector(
        '[aria-label="Changing formula"]',
      );
      expect(formula?.querySelector(".katex")).toBeNull();
      expect(formula?.getAttribute("data-reader-math-status")).toBe("source");
      expect(formula?.textContent).toBe(nextValue);
      await act(async () => root.unmount());
    },
  );

  it("never turns an asynchronous remote media result into a direct browser request", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://media.example.test/private.png",
                    alt: "Private media",
                    title: null,
                  },
                ],
              },
            ],
          }}
          resolveImageSource={async (sourceUrl) => sourceUrl}
          schema="reader.document.v2"
        />,
      );
      await Promise.resolve();
    });

    expect(container.querySelector("img")).toBeNull();
    expect(
      container.querySelector('[data-reader-image="unresolved"]')?.textContent,
    ).toBe("Private media");
    await act(async () => root.unmount());
  });

  it("rejects unknown properties at the registered v2 boundary", () => {
    const surface = renderSurface({
      fallback: { content: "Safe v2 fallback", format: "plain" },
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "paragraph",
            children: [{ type: "text", value: "unsafe", html: "<script />" }],
          },
        ],
      },
      schema: "reader.document.v2",
    });

    expect(
      surface
        .querySelector("[data-reader-fallback]")
        ?.getAttribute("data-reader-fallback"),
    ).toBe("invalid-payload");
    expect(surface.textContent).toContain("Safe v2 fallback");
    expect(surface.querySelector("script")).toBeNull();
  });

  it("explicitly uses the plain-text fallback for an unregistered schema", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback <script>text</script>", format: "plain" },
      payload: { html: "<script>unsafe()</script>" },
      schema: "model.arbitrary-html",
    });

    expect(surface.querySelector('[role="status"]')?.textContent).toContain(
      "Structured view unavailable",
    );
    expect(
      surface
        .querySelector("[data-reader-fallback]")
        ?.getAttribute("data-reader-fallback"),
    ).toBe("unregistered-schema");
    expect(surface.querySelector("script")).toBeNull();
    expect(surface.textContent).toContain("Fallback <script>text</script>");
  });

  it("can keep a known legacy fallback quiet without hiding its provenance", () => {
    const surface = renderSurface({
      fallback: { content: "Preserved article body", format: "plain" },
      payload: undefined,
      schema: "unavailable",
      showFallbackNotice: false,
    });

    expect(surface.querySelector('[role="status"]')).toBeNull();
    expect(
      surface
        .querySelector("[data-reader-fallback]")
        ?.getAttribute("data-reader-fallback"),
    ).toBe("unregistered-schema");
    expect(surface.textContent).toContain("Preserved article body");
  });

  it("preserves native GFM footnote anchors for navigation and excerpt cleanup", () => {
    const surface = renderSurface({
      fallback: {
        content: "Evidence[^1].\n\n[^1]: Supporting detail.",
        format: "gfm",
      },
      payload: undefined,
      schema: "unavailable",
      showFallbackNotice: false,
    });

    expect(surface.querySelector("[data-footnote-ref]")?.tagName).toBe("A");
    expect(surface.querySelector("[data-footnote-backref]")?.tagName).toBe("A");
    expect(surface.querySelector("[data-footnotes]")).not.toBeNull();
  });

  it.each(["toString", "__proto__"])(
    "treats inherited object key %s as an unregistered schema",
    (schema) => {
      const surface = renderSurface({
        fallback: { content: "Safe fallback", format: "plain" },
        payload: { type: "root", children: [] },
        schema,
      });

      expect(
        surface
          .querySelector("[data-reader-fallback]")
          ?.getAttribute("data-reader-fallback"),
      ).toBe("unregistered-schema");
    },
  );

  it("renders the registered safe document schema with host-owned React elements", () => {
    const payload = JSON.stringify({
      type: "root",
      losses: [],
      children: [
        {
          type: "heading",
          depth: 2,
          children: [
            { type: "text", value: "A " },
            { type: "strong", children: [{ type: "text", value: "finding" }] },
          ],
        },
        {
          type: "paragraph",
          children: [
            {
              type: "emphasis",
              children: [{ type: "text", value: "Measured" }],
            },
            { type: "text", value: " and " },
            { type: "delete", children: [{ type: "text", value: "assumed" }] },
            { type: "text", value: " with " },
            {
              type: "link",
              url: "https://example.test/paper",
              title: "Paper",
              children: [{ type: "text", value: "evidence" }],
            },
            { type: "text", value: " " },
            { type: "inlineCode", value: "p < 0.05" },
            { type: "break" },
            {
              type: "image",
              url: "https://example.test/chart.png",
              alt: "Result chart",
              title: null,
            },
          ],
        },
        {
          type: "blockquote",
          children: [
            {
              type: "paragraph",
              children: [{ type: "text", value: "Quoted evidence" }],
            },
          ],
        },
        {
          type: "list",
          ordered: false,
          start: null,
          spread: false,
          children: [
            {
              type: "listItem",
              spread: false,
              children: [
                {
                  type: "paragraph",
                  children: [{ type: "text", value: "First item" }],
                },
              ],
            },
          ],
        },
        { type: "code", lang: "ts", meta: null, value: "const result = 1;" },
        {
          type: "table",
          caption: [],
          foot: null,
          head: {
            type: "tableSection",
            children: [
              {
                type: "tableRow",
                children: [
                  {
                    type: "tableCell",
                    align: null,
                    colSpan: 1,
                    rowSpan: 1,
                    header: true,
                    scope: "col",
                    children: [{ type: "paragraph", children: [{ type: "text", value: "Metric" }] }],
                  },
                  {
                    type: "tableCell",
                    align: null,
                    colSpan: 1,
                    rowSpan: 1,
                    header: true,
                    scope: "col",
                    children: [{ type: "paragraph", children: [{ type: "text", value: "Value" }] }],
                  },
                ],
              },
            ],
          },
          bodies: [
            {
              type: "tableSection",
              children: [
                {
                  type: "tableRow",
                  children: [
                    {
                      type: "tableCell",
                      align: null,
                      colSpan: 1,
                      rowSpan: 1,
                      header: false,
                      scope: null,
                      children: [{ type: "paragraph", children: [{ type: "text", value: "Accuracy" }] }],
                    },
                    {
                      type: "tableCell",
                      align: null,
                      colSpan: 1,
                      rowSpan: 1,
                      header: false,
                      scope: null,
                      children: [{ type: "paragraph", children: [{ type: "text", value: "92%" }] }],
                    },
                  ],
                },
              ],
            },
          ],
        },
        { type: "thematicBreak" },
      ],
    });

    const surface = renderSurface({
      fallback: { content: "This fallback must not render", format: "plain" },
      imageSourceFor: (sourceUrl) =>
        sourceUrl === "https://example.test/chart.png"
          ? "blob:https://reader.test/cached-chart"
          : undefined,
      onOpenLink: () => undefined,
      payload,
      schema: "reader.document.v2",
    });

    expect(surface.querySelector('[role="status"]')).toBeNull();
    expect(surface.querySelector("h2")?.textContent).toBe("A finding");
    expect(surface.querySelector("strong")?.textContent).toBe("finding");
    expect(surface.querySelector("em")?.textContent).toBe("Measured");
    expect(surface.querySelector("del")?.textContent).toBe("assumed");
    expect(
      surface
        .querySelector("a[data-reader-link]")
        ?.getAttribute("data-reader-link"),
    ).toBe("https://example.test/paper");
    expect(surface.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.test/paper",
    );
    expect(surface.querySelector("img")?.getAttribute("src")).toBe(
      "blob:https://reader.test/cached-chart",
    );
    expect(surface.querySelector("img")?.getAttribute("alt")).toBe(
      "Result chart",
    );
    expect(surface.querySelector("p code")?.textContent).toBe("p < 0.05");
    expect(surface.querySelector("br")).not.toBeNull();
    expect(surface.querySelector("blockquote")?.textContent).toContain(
      "Quoted evidence",
    );
    expect(surface.querySelector("ul li")?.textContent).toContain("First item");
    expect(surface.querySelector("pre code.language-ts")?.textContent).toBe(
      "const result = 1;",
    );
    expect(surface.querySelector("pre")?.getAttribute("tabindex")).toBe("0");
    expect(surface.querySelector("pre")?.getAttribute("aria-label")).toBe(
      "Scrollable ts code",
    );
    expect(surface.querySelectorAll("table tr")).toHaveLength(2);
    expect(surface.querySelector("thead th")?.textContent).toBe("Metric");
    expect(surface.querySelector("tbody td")?.textContent).toBe("Accuracy");
    expect(surface.querySelector("hr")).not.toBeNull();
    expect(surface.textContent).not.toContain("This fallback must not render");
  });

  it("does not navigate or fetch source media without host policies", () => {
    const surface = renderSurface({
      fallback: { content: "Safe fallback", format: "plain" },
      payload: JSON.stringify({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: "https://example.test/paper",
                title: null,
                children: [{ type: "text", value: "paper" }],
              },
              {
                type: "image",
                url: "http://127.0.0.1/private.png",
                alt: "Private image",
                title: null,
              },
            ],
          },
        ],
        losses: [],
      }),
      schema: "reader.document.v2",
    });

    expect(surface.querySelector("a")?.getAttribute("href")).toBe(
      "https://example.test/paper",
    );
    expect(surface.querySelector("a")?.hasAttribute("aria-disabled")).toBe(
      false,
    );
    expect(surface.querySelector("img")).toBeNull();
    expect(surface.querySelector("a[data-reader-link]")?.textContent).toBe(
      "paper",
    );
    expect(
      surface.querySelector('[data-reader-image="unresolved"]')?.textContent,
    ).toBe("Private image");
  });

  it("intercepts only an unmodified primary link click", async () => {
    const onOpenLink = vi.fn();
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{
            content: "[paper](https://example.test/paper)",
            format: "gfm",
          }}
          onOpenLink={onOpenLink}
          payload={undefined}
          schema="unavailable"
          showFallbackNotice={false}
        />,
      );
    });
    const link = container.querySelector<HTMLAnchorElement>(
      "a[data-reader-link]",
    );
    expect(link).not.toBeNull();

    const modifiedClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      metaKey: true,
    });
    link?.dispatchEvent(modifiedClick);
    expect(modifiedClick.defaultPrevented).toBe(false);
    expect(onOpenLink).not.toHaveBeenCalled();

    const primaryClick = new MouseEvent("click", {
      bubbles: true,
      cancelable: true,
      button: 0,
    });
    link?.dispatchEvent(primaryClick);
    expect(primaryClick.defaultPrevented).toBe(true);
    expect(onOpenLink).toHaveBeenCalledWith("https://example.test/paper");

    await act(async () => root.unmount());
  });

  it("fails closed to the GFM fallback when a registered payload contains an unsupported node", () => {
    const surface = renderSurface({
      fallback: {
        content:
          "## Preserved fallback\n\n[unsafe link](javascript:alert(1))\n\n<script>unsafe()</script>",
        format: "gfm",
      },
      payload: JSON.stringify({
        type: "root",
        losses: [],
        children: [{ type: "html", value: "<script>unsafe()</script>" }],
      }),
      schema: "reader.document.v2",
    });

    expect(
      surface
        .querySelector("[data-reader-fallback]")
        ?.getAttribute("data-reader-fallback"),
    ).toBe("invalid-payload");
    expect(surface.querySelector("h2")?.textContent).toBe("Preserved fallback");
    expect(surface.querySelector("script")).toBeNull();
    expect(surface.querySelector("a")).toBeNull();
    expect(surface.querySelector("[data-reader-link]")).toBeNull();
  });

  it.each([
    [
      "unknown properties",
      JSON.stringify({
        type: "root",
        children: [
          { type: "paragraph", children: [], data: { html: "<script />" } },
        ],
      }),
    ],
    [
      "unsafe URLs",
      JSON.stringify({
        type: "root",
        children: [
          {
            type: "paragraph",
            children: [
              {
                type: "link",
                url: "javascript:alert(1)",
                title: null,
                children: [{ type: "text", value: "unsafe" }],
              },
            ],
          },
        ],
      }),
    ],
    [
      "invalid MDAST hierarchy",
      JSON.stringify({
        type: "root",
        children: [{ type: "text", value: "not flow content" }],
      }),
    ],
    ["malformed JSON", "{not-json"],
  ])("rejects %s through the public surface boundary", (_case, payload) => {
    const surface = renderSurface({
      fallback: { content: "Safe fallback", format: "plain" },
      payload,
      schema: "reader.document.v2",
    });

    expect(
      surface
        .querySelector("[data-reader-fallback]")
        ?.getAttribute("data-reader-fallback"),
    ).toBe("invalid-payload");
    expect(surface.textContent).toContain("Safe fallback");
  });

  it("caps rendered figure and inline image display widths from maxDisplayWidth or intrinsic width", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback", format: "plain" },
      hostImageSchemes: HOST_IMAGE_SCHEMES,
      imageSourceFor: (url) => `quire-image:${encodeURIComponent(url)}`,
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "figure",
            caption: [],
            credit: [],
            media: [
              {
                type: "image",
                url: "https://cdn.example.com/logo@2x.png",
                alt: "Newsletter masthead",
                title: null,
                width: 480,
                height: 160,
                maxDisplayWidth: 120,
              },
            ],
          },
          {
            type: "paragraph",
            children: [
              {
                type: "image",
                url: "https://cdn.example.com/badge.svg",
                alt: "Badge",
                title: null,
                maxDisplayWidth: 24,
              },
              { type: "text", value: " Sponsored note" },
            ],
          },
        ],
      },
      schema: "reader.document.v2",
    });

    const images = [...surface.querySelectorAll("img[data-reader-image='resolved']")];
    expect(images).toHaveLength(2);
    expect(images[0]?.getAttribute("width")).toBe("480");
    expect(images[0]?.getAttribute("height")).toBe("160");
    expect(images[0]?.getAttribute("style")).toContain("max-width:min(100%, 120px)");
    expect(images[1]?.hasAttribute("width")).toBe(false);
    expect(images[1]?.getAttribute("style")).toContain("max-width:min(100%, 24px)");
  });

  it("bounds unmeasured viewBox-only vector wordmarks/icons without clamping labelled SVG diagrams, and scales Retina DPR images on load", async () => {
    const wordmarkSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1000 280"><path d="M0 0h1000v280H0z"/></svg>`;
    const iconSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10"/></svg>`;
    const diagramSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 840 460"><rect width="840" height="460"/><text x="40" y="60">Architecture Flow</text></svg>`;
    const toDataSvg = (svg: string) =>
      `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;

    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "Fallback", format: "plain" }}
          hostImageSchemes={HOST_IMAGE_SCHEMES}
          imageSourceFor={(url) => {
            if (url.endsWith("svix.svg")) return toDataSvg(wordmarkSvg);
            if (url.endsWith("icon.svg")) return toDataSvg(iconSvg);
            if (url.endsWith("diagram.svg")) return toDataSvg(diagramSvg);
            return `quire-image:${encodeURIComponent(url)}`;
          }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "figure",
                caption: [],
                credit: [],
                media: [
                  {
                    type: "image",
                    url: "https://cdn.example.com/svix.svg",
                    alt: "SVIX Wordmark",
                    title: null,
                  },
                ],
              },
              {
                type: "paragraph",
                children: [
                  {
                    type: "image",
                    url: "https://cdn.example.com/icon.svg",
                    alt: "Small Icon",
                    title: null,
                  },
                ],
              },
              {
                type: "figure",
                caption: [],
                credit: [],
                media: [
                  {
                    type: "image",
                    url: "https://cdn.example.com/diagram.svg",
                    alt: "Architecture Diagram",
                    title: null,
                  },
                ],
              },
              {
                type: "figure",
                caption: [],
                credit: [],
                media: [
                  {
                    type: "image",
                    url: "https://cdn.example.com/banner@2x.png",
                    alt: "Retina Banner",
                    title: null,
                    dpr: 2,
                  },
                ],
              },
            ],
          }}
          schema="reader.document.v2"
        />,
      );
    });

    const imgs = [...container.querySelectorAll("img[data-reader-image='resolved']")];
    expect(imgs).toHaveLength(4);
    // 1000x280 textless wordmark scaled at 64px height => 229px (instead of CSS 2.1's 536x150px!)
    expect(imgs[0]?.getAttribute("style")).toContain("max-width: min(100%, 229px)");
    // 24x24 textless icon bounded to 24px
    expect(imgs[1]?.getAttribute("style")).toContain("max-width: min(100%, 24px)");
    // 840x460 labelled architecture diagram remains full-width unconstrained
    expect(imgs[2]?.getAttribute("style")).toBeNull();

    // Simulate naturalWidth=600 load on the 2x Retina image -> capped to 300px
    const retinaImg = imgs[3] as HTMLImageElement;
    Object.defineProperty(retinaImg, "naturalWidth", { configurable: true, value: 600 });
    await act(async () => {
      retinaImg.dispatchEvent(new Event("load"));
    });
    expect(retinaImg.getAttribute("style")).toContain("max-width: min(100%, 300px)");

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders algorithm blocks with caption, line numbers, indentation, emphasis, inline math, and anchor links", async () => {
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "fallback", format: "plain" }}
          payload={{
            type: "root",
            losses: [],
            children: [
              {
                type: "paragraph",
                children: [
                  {
                    type: "link",
                    url: "https://arxiv.org/html/2612.10977v1#alg1",
                    targetAnchor: "alg1",
                    title: null,
                    children: [{ type: "text", value: "Algorithm 1" }],
                  },
                ],
              },
              {
                type: "algorithm",
                anchor: "alg1",
                caption: [
                  { type: "strong", children: [{ type: "text", value: "Algorithm 1" }] },
                  { type: "text", value: " HOPD training" },
                ],
                children: [
                  {
                    type: "algorithmLine",
                    number: "1:",
                    indent: 0,
                    children: [
                      { type: "strong", children: [{ type: "text", value: "while" }] },
                      { type: "text", value: " training " },
                      { type: "strong", children: [{ type: "text", value: "do" }] },
                    ],
                  },
                  {
                    type: "algorithmLine",
                    number: "2:",
                    indent: 2,
                    children: [
                      { type: "text", value: "Update " },
                      { type: "math", display: false, format: "tex", label: "alg1.l2.m1", value: "\\theta" },
                    ],
                  },
                ],
              },
            ],
          }}
          schema="reader.document.v2"
        />,
      );
    });

    const algorithm = container.querySelector(".reader-algorithm");
    expect(algorithm).not.toBeNull();
    expect(algorithm?.getAttribute("data-reader-anchor")).toBe("alg1");
    expect(container.querySelector(".reader-algorithm-caption")?.textContent).toBe("Algorithm 1 HOPD training");

    const link = container.querySelector('a[data-reader-link-anchor="alg1"]');
    expect(link?.getAttribute("href")).toBe(`#${algorithm?.getAttribute("id")}`);

    const lines = [...container.querySelectorAll(".reader-algorithm-line")];
    expect(lines).toHaveLength(2);
    expect(lines[0]?.querySelector(".reader-algorithm-lineno")?.textContent).toBe("1:");
    expect(lines[0]?.querySelector(".reader-algorithm-content strong")?.textContent).toBe("while");
    expect(lines[1]?.querySelector(".reader-algorithm-lineno")?.textContent).toBe("2:");
    expect((lines[1]?.querySelector(".reader-algorithm-content") as HTMLElement | null)?.style.getPropertyValue("--alg-indent")).toBe("2");
    expect(lines[1]?.querySelector('[data-reader-math="inline"]')).not.toBeNull();

    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("does not re-parse a JSON payload when re-rendered with identical schema and payload", async () => {
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);
    const fallback = { content: "fallback", format: "plain" as const };
    const payload = JSON.stringify({
      type: "root",
      losses: [],
      children: [
        {
          type: "paragraph",
          children: [{ type: "text", value: "Memoized content." }],
        },
      ],
    });
    const parseSpy = vi.spyOn(JSON, "parse");

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={fallback}
          payload={payload}
          schema="reader.document.v2"
        />,
      );
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={fallback}
          payload={payload}
          schema="reader.document.v2"
        />,
      );
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.render(
        <ReaderDocumentSurface
          fallback={{ content: "new fallback", format: "plain" }}
          payload={payload}
          schema="reader.document.v2"
        />,
      );
    });
    expect(parseSpy).toHaveBeenCalledTimes(1);

    parseSpy.mockRestore();
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("debounces display formula resize measurements and skips hidden elements with clientWidth 0", async () => {
    let observerCallback: ResizeObserverCallback | undefined;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);
    vi.useFakeTimers();

    const container = document.createElement("div");
    document.body.replaceChildren(container);
    const root = createRoot(container);

    try {
      await act(async () => {
        root.render(
          <ReaderDocumentSurface
            fallback={{ content: "fallback", format: "plain" }}
            payload={{
              type: "root",
              losses: [],
              children: [
                {
                  type: "math",
                  display: true,
                  format: "mathml",
                  label: "Debounced formula",
                  value: "<math><mi>x</mi></math>",
                },
              ],
            }}
            schema="reader.document.v2"
          />,
        );
      });

      // Flush the initial mount measurement frame before spying on resize reads.
      await act(async () => {
        vi.advanceTimersByTime(30);
      });

      const formula = container.querySelector<HTMLElement>(
        '[aria-label="Debounced formula"]',
      )!;
      expect(formula.getAttribute("data-reader-math-status")).toBe("rendered");

      let clientWidth = 0;
      let scrollWidth = 500;
      let widthReads = 0;
      Object.defineProperties(formula, {
        clientWidth: {
          configurable: true,
          get() {
            widthReads += 1;
            return clientWidth;
          },
        },
        scrollWidth: {
          configurable: true,
          get() {
            return scrollWidth;
          },
        },
      });

      // Reset count after initial mount measurement.
      widthReads = 0;

      await act(async () => {
        observerCallback?.([{ target: formula } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        observerCallback?.([{ target: formula } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        observerCallback?.([{ target: formula } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        vi.advanceTimersByTime(50);
      });
      // Still inside debounce window: no reads yet.
      expect(widthReads).toBe(0);

      await act(async () => {
        vi.advanceTimersByTime(80);
      });
      // Coalesced into a single read; clientWidth === 0 is skipped without marking overflow.
      expect(widthReads).toBe(1);
      expect(formula.getAttribute("data-reader-math-overflow")).toBe("false");

      clientWidth = 300;
      scrollWidth = 420;
      widthReads = 0;
      await act(async () => {
        observerCallback?.([{ target: formula } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        observerCallback?.([{ target: formula } as unknown as ResizeObserverEntry], {} as ResizeObserver);
        vi.advanceTimersByTime(130);
      });
      expect(widthReads).toBe(1);
      expect(formula.getAttribute("data-reader-math-overflow")).toBe("true");
    } finally {
      await act(async () => {
        root.unmount();
      });
      container.remove();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("renders description lists and captioned artwork code figures with anchors", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback", format: "plain" },
      schema: "reader.document.v2",
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "descriptionList",
            anchor: "terms",
            children: [
              {
                type: "descriptionTerm",
                anchor: "term-ohttp",
                children: [{ type: "text", value: "OHTTP" }],
              },
              {
                type: "descriptionDetails",
                anchor: "def-ohttp",
                children: [
                  {
                    type: "paragraph",
                    children: [{ type: "text", value: "Oblivious HTTP." }],
                  },
                ],
              },
            ],
          },
          {
            type: "code",
            anchor: "figure-1",
            lang: null,
            meta: "artwork",
            value: "+---+---+\n| A | B |\n+---+---+",
            caption: [{ type: "text", value: "Figure 1: Frame" }],
          },
        ],
      },
    });

    const dl = surface.querySelector("dl.reader-description-list");
    expect(dl?.getAttribute("data-reader-anchor")).toBe("terms");
    expect(dl?.querySelector("dt")?.getAttribute("data-reader-anchor")).toBe("term-ohttp");
    expect(dl?.querySelector("dt")?.textContent).toBe("OHTTP");
    expect(dl?.querySelector("dd")?.getAttribute("data-reader-anchor")).toBe("def-ohttp");
    expect(dl?.querySelector("dd")?.textContent).toBe("Oblivious HTTP.");

    const fig = surface.querySelector("figure.reader-figure.reader-code-figure");
    expect(fig?.getAttribute("data-reader-anchor")).toBe("figure-1");
    expect(fig?.querySelector("pre")?.getAttribute("data-meta")).toBe("artwork");
    expect(fig?.querySelector("figcaption")?.textContent).toBe("Figure 1: Frame");
  });

  it("extracts a publication summary only from validated metadata, not an ordinary glossary", () => {
    const heading = { type: "heading", depth: 2, children: [{ type: "text", value: "Abstract" }] };
    const paragraph = { type: "paragraph", children: [{ type: "text", value: "A summary." }] };
    const list = { type: "descriptionList", children: [
      { type: "descriptionTerm", children: [{ type: "text", value: "Venue:" }] },
      { type: "descriptionDetails", children: [{ type: "paragraph", children: [{ type: "text", value: "NAACL" }] }] },
    ] };
    const overview = (...children: unknown[]) => readerDocumentOverview("reader.document.v2", JSON.stringify({ type: "root", losses: [], children }));
    const paper = overview(heading, paragraph, { ...list, variant: "metadata" });
    expect(paper.abstractOnly).toBe(true);
    expect(paper.fields.get("venue")).toBe("NAACL");
    expect(overview(heading, paragraph, list).fields.size).toBe(0);
    expect(overview({ type: "section", children: [heading, paragraph] }).abstractOnly).toBe(true);
    expect(overview(heading, paragraph, { type: "section", children: [paragraph] }).abstractOnly).toBe(false);
    expect(readerDocumentOverview("reader.document.v2", "bad data").abstractOnly).toBe(false);
  });

  it("copies the original code verbatim and leaves artwork without a toolbar", async () => {
    const writeText = vi.fn(async () => undefined);
    const value = "  first\n\tsecond\n";
    const container = document.createElement("div");
    const root = createRoot(container);
    const block = { type: "code", lang: null, meta: null, value };
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      await act(async () => {
        root.render(<ReaderDocumentSurface schema="reader.document.v2" fallback={{ format: "plain", content: "" }}
          payload={{ type: "root", losses: [], children: [block, { ...block, meta: "artwork" }] }} />);
      });
      const buttons = container.querySelectorAll<HTMLButtonElement>(".reader-code-tools button");
      expect(buttons).toHaveLength(1);
      await act(async () => { buttons[0]!.click(); });
      expect(writeText).toHaveBeenCalledExactlyOnceWith(value);
      expect(buttons[0]!.textContent).toBe("Copied");
      expect(container.querySelector("pre")?.textContent).toBe(value);
    } finally {
      await act(async () => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("renders metadata descriptionList cards with one focal status pill, no false category pills, and intact text quotes", () => {
    const surface = renderSurface({
      fallback: { content: "Fallback", format: "plain" },
      schema: "reader.document.v2",
      payload: {
        type: "root",
        losses: [],
        children: [
          {
            type: "descriptionList",
            variant: "metadata",
            children: [
              { type: "descriptionTerm", children: [{ type: "text", value: "Status" }] },
              {
                type: "descriptionDetails",
                children: [{ type: "paragraph", children: [{ type: "text", value: "Final" }] }],
              },
              { type: "descriptionTerm", children: [{ type: "text", value: "Category" }] },
              {
                type: "descriptionDetails",
                children: [
                  {
                    type: "paragraph",
                    children: [{ type: "text", value: "Public-key cryptography" }],
                  },
                ],
              },
            ],
          },
          {
            type: "descriptionList",
            variant: "metadata",
            children: [
              { type: "descriptionTerm", children: [{ type: "text", value: "Category" }] },
              {
                type: "descriptionDetails",
                children: [
                  {
                    type: "paragraph",
                    children: [{ type: "text", value: "Standards Track" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    });

    const cards = surface.querySelectorAll('dl.reader-description-list[data-variant="metadata"]');
    const disclosure = surface.querySelector("details")!;
    expect(disclosure.open).toBe(false);
    expect(disclosure.querySelector("summary")?.textContent).toBe("FinalDetails");
    expect(disclosure.querySelector("summary")?.hasAttribute("data-reader-chrome")).toBe(true);
    expect(surface.querySelectorAll("details")).toHaveLength(1);
    expect(cards).toHaveLength(2);
    expect(cards[0]?.querySelectorAll(".reader-metadata-row")).toHaveLength(2);
    const firstPill = cards[0]?.querySelector(".reader-metadata-pill");
    expect(firstPill?.getAttribute("data-status-tone")).toBe("positive");
    expect(firstPill?.textContent).toBe("Final");
    expect(firstPill?.querySelector("p")).toBeNull();
    expect(cards[0]?.querySelectorAll(".reader-metadata-pill")).toHaveLength(1);

    const rfcPill = cards[1]?.querySelector(".reader-metadata-pill");
    expect(rfcPill?.getAttribute("data-status-tone")).toBe("accent");
    expect(rfcPill?.textContent).toBe("Standards Track");

    const range = document.createRange();
    const textNode = firstPill!.firstChild!;
    range.setStart(textNode, 0);
    range.setEnd(textNode, 5);
    const selection = {
      rangeCount: 1,
      isCollapsed: false,
      getRangeAt: () => range,
    } as unknown as Selection;
    const captured = renderedTextQuoteSelection(surface, selection);
    expect(captured.kind).toBe("capture");
    if (captured.kind !== "capture") return;
    const resolved = resolveTextQuoteRange(surface, captured.capture.locator, captured.capture.quote);
    expect(resolved?.toString()).toBe("Final");
  });
});
