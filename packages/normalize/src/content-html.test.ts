import { describe, expect, it } from "vitest";
import {
  compileReaderPlan, validateReaderPlan, validateReaderProjection, walkContent, writeMarkdown, writePlainText,
  type ContentDocument, type ContentNode,
} from "@read/content";
import { contentFromHtml, contentFromText } from "./content-html";
import type { HtmlInput } from "./html-source";

const limits = { maxDepth: 80, maxNodes: 10000, maxOutputBytes: 1024 * 1024, outputBudgetErrorCode: "TOO_BIG" };
function read(html: string, options?: Partial<HtmlInput>) {
  const { document } = contentFromHtml({ html, baseUri: "https://example.org/page", ...limits, ...options });
  for (const policy of ["focus", "full"] as const) {
    const { plan, projection, bindings } = compileReaderPlan(document, { policy });
    expect(validateReaderPlan(plan)).toEqual([]);
    expect(validateReaderProjection(document, plan, projection, bindings)).toEqual([]);
  }
  return document;
}

function all(doc: ContentDocument) {
  const nodes: ContentNode[] = [];
  walkContent(doc.body, (node) => nodes.push(node));
  return nodes;
}

describe("source to semantic document to reader", () => {
  it("keeps the linked original, ordered compound caption, missing alt and an explicit empty alt", () => {
    const doc = read('<figure><a href="/full"><img src="/large.png"></a><img src="/small.png" alt=""><figcaption><p>First</p><p>Second <i>line</i></p></figcaption></figure>');
    expect(doc.body).toMatchObject([{ func: "figure", body: [{ func: "par", body: [
      { func: "link", dest: { kind: "url", url: "https://example.org/full" }, body: [{ func: "image" }] },
      { func: "image", alt: "" },
    ] }], caption: [{ func: "par" }, { func: "par" }] }]);
    const images = all(doc).filter((n) => n.func === "image");
    expect(Object.hasOwn(images[0]!, "alt")).toBe(false);
    expect(writeMarkdown(doc).text).toContain("https://example.org/full");
    expect(writePlainText(doc).text).toMatch(/First[\s\S]*Second line/u);
  });

  it("keeps authored time, language, ruby, list ordinals and checkbox state", () => {
    const doc = read('<p lang="ar" dir="rtl"><time datetime="2026-01-02">Friday</time> <ruby>水<rt>みず</rt></ruby></p><ol reversed start="7"><li value="9"><input type="checkbox" checked>Done</li><li><input type="checkbox">Later</li></ol>');
    expect(doc.body).toMatchObject([
      { func: "par", lang: "ar", dir: "rtl", body: [
        { func: "q.span", meaning: "time", value: "2026-01-02" }, { text: " " }, { func: "q.ruby", reading: [{ text: "みず" }] },
      ] },
      { func: "enum", start: 7, reversed: true, items: [{ value: 9, checked: true }, { checked: false }] },
    ]);
  });

  it("retains table occupancy, headers and caption across the reader and both text projections", () => {
    const doc = read('<table><caption>Power</caption><thead><tr><th>Device</th><th id="v">Version</th><th>Cost</th></tr></thead><tbody><tr><th rowspan="2" scope="rowgroup">A</th><td headers="v">V1</td><td>3W</td></tr><tr><td headers="v">V2</td><td>2W</td></tr></tbody></table>');
    const table = all(doc).find((n) => n.func === "table")!;
    expect(table.cells.at(-2)).toMatchObject({ x: 1, y: 2, headers: [table.cells[1]!.id] });
    expect(table.cells.at(-1)).toMatchObject({ x: 2, y: 2 });
    for (const value of [writeMarkdown(doc).text, writePlainText(doc).text]) {
      expect(value).toMatch(/A[^\n]*V1[^\n]*3W/u);
      expect(value).toMatch(/A[^\n]*V2[^\n]*2W/u);
    }
  });

  it("bounds table amplification before constructing a sparse grid", () => {
    const html = "<table><tr>" + '<td colspan="1000"></td>'.repeat(300) + "</tr><tr><td>One</td></tr></table>";
    expect(() => read(html)).toThrow("TOO_BIG");
  });

  it("uses declared roles and evidence instead of guessing from strings in a quote or heading", () => {
    const doc = read('<h1>Example</h1><h2>Abstract</h2><blockquote>[!WARNING] retained</blockquote><blockquote data-callout="warning">Declared</blockquote><dl data-variant="metadata"><dt>Status</dt><dd>Proposed</dd></dl>', { title: "Example" });
    expect(doc.meta.titleNode).toBe(doc.body[0]!.id);
    expect(doc.meta.extent).toBe("unknown");
    expect(doc.body.slice(2)).toMatchObject([
      { func: "quote" }, { func: "q.callout", kind: "warning" }, { func: "q.metadata", fields: [{ key: "status", state: "pending" }] },
    ]);
    expect(writePlainText(doc).text).toContain("[!WARNING] retained");
  });

  it("can finish capturing an abstract page without claiming the whole work is present", () => {
    const html = '<article data-source-format="nist-csrc"><section role="doc-abstract"><h2>Abstract</h2><p>Summary.</p></section><div data-group="download-pdf"><a href="https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf" download>PDF</a></div></article>';
    const doc = read(html, { baseUri: "https://csrc.nist.gov/pubs/fips/203/final", coverage: "full" });
    expect(doc.meta).toMatchObject({ extent: "abstract", workKind: "report", companions: [{ kind: "pdf", dest: { url: "https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf" } }] });
    expect(doc.sources[0]?.coverage).toBe("full");
    expect(all(doc).some((n) => n.func === "link")).toBe(false);
    expect(read(html).meta).toEqual({ id: "meta", canonical: "https://example.org/page", extent: "unknown" });
  });

  it("leaves unrelated downloads, differing targets and authored labels in the abstract body", () => {
    const doc = read(`<article data-source-format="arxiv-abs"><section role="doc-abstract"><p>Summary.</p></section>
      <div data-group="download-pdf"><a href="/pdf/2401.01234" download>PDF</a></div>
      <div data-group="download-pdf"><a href="/pdf/2401.01234" download>PDF</a></div>
      <div data-group="download-pdf"><a href="/pdf/2401.01234v2" download>PDF</a></div>
      <div data-group="citation-pdf"><a href="/pdf/2202.00002" download>PDF</a></div>
      <div data-group="download-pdf"><a href="/pdf/2401.01234" download>Annotated <em>copy</em></a></div>
      <div data-group="download-pdf"><a href="/pdf/2401.01234" download title="See the correction on page 4">PDF</a></div>
      </article>`, { baseUri: "https://arxiv.org/abs/2401.01234" });
    expect(doc.meta.companions).toEqual([{ name: "Read PDF", kind: "pdf", dest: { kind: "url", url: "https://arxiv.org/pdf/2401.01234" } }]);
    expect(all(doc).filter((n) => n.func === "link")).toMatchObject([
      { dest: { url: "https://arxiv.org/pdf/2401.01234v2" } },
      { dest: { url: "https://arxiv.org/pdf/2202.00002" } },
      { name: "Annotated copy" },
      { name: "PDF", title: "See the correction on page 4" },
    ]);
  });

  it("retains source indices for block and inline evidence after consuming PDF declarations", () => {
    const pdf = '<div data-group="download-pdf"><a href="/pdf/2401.01234" download>PDF</a></div>';
    const doc = read('<article data-source-format="arxiv-abs"><section role="doc-abstract">Summary.</section>' +
      pdf + pdf + '<blockquote data-callout="note">Note</blockquote> See <a href="https://x.com/intent/tweet?text=paper">Share</a></article>',
      { baseUri: "https://arxiv.org/abs/2401.01234" });
    function evidencePath(by: string) {
      const id = doc.assessments.find((a) => a.by === by)?.evidence[0];
      return doc.provenance.find((entry) => entry.id === id)?.loc;
    }
    expect(evidencePath("html.publication-pdf")).toEqual({ kind: "dom", path: "root/article[0]/div[1]/a[0]" });
    expect(evidencePath("html.declared-callout")).toEqual({ kind: "dom", path: "root/article[0]/blockquote[3]" });
    expect(evidencePath("html.share-endpoint")).toEqual({ kind: "dom", path: "root/article[0]/a[5]" });
  });

  it("resolves internal footnotes and heading links with the same document namespace", () => {
    const doc = read('<p><a href="#go">Go</a> <sup><a href="#fn-1">1</a></sup></p><h2 id="go">Next</h2><section class="footnotes"><ol><li id="fn-1">A note</li></ol></section>');
    expect(doc.body[0]).toMatchObject({ body: [
      { func: "link", dest: { kind: "node", target: doc.body[1]?.id } }, { text: " " },
      { func: "ref", kind: "footnote", dest: { kind: "node", target: doc.body[2]?.id } },
    ] });
  });

  it("separates consistent authorship from proof that two representations agree, retaining exact code", () => {
    const doc = read('<pre><code class="language-js">  x();\n\n</code></pre><math display="block"><semantics><mi>z</mi><annotation encoding="application/x-tex">a</annotation><annotation encoding="application/x-tex">b</annotation></semantics></math>');
    expect(doc.body).toMatchObject([
      { func: "raw", text: "  x();\n\n", syntax: "js" },
      { func: "math.equation", agreement: "conflict", forms: [{ value: "a" }, { value: "b" }, { format: "mathml" }] },
    ]);
    expect(doc.diagnostics.map((d) => d.code)).toContain("FORM_CONFLICT");
  });

  it("distinguishes verified sharing from plain image links even with identical icon sizes", () => {
    const icons = (dest: string) => [1, 2, 3, 4].map((n) =>
      '<a href="' + dest + n + '"><img width="18" height="18" alt="Action ' + n + '" src="/a.png"></a>').join("");
    const doc = read('<div>' + icons("https://x.com/intent/tweet?text=") + '</div><div>' + icons("/go/") + "</div>");
    expect(doc.resources).toHaveLength(1);
    expect(doc.body).toMatchObject([{ func: "q.actions", purpose: "share" }, { func: "q.actions", purpose: "navigate" }]);
    const focus = compileReaderPlan(doc, { policy: "focus" }).plan;
    expect(focus.ops.filter((op) => op.op === "fold")).toHaveLength(1);
    expect(focus.ops.filter((op) => op.op === "image" && op.size === "glyph-s")).toHaveLength(8);
    expect(focus.actions).toHaveLength(8);
    expect(compileReaderPlan(doc, { policy: "full" }).plan.ops.some((op) => op.op === "fold")).toBe(false);
  });

  it("binds referenced MIME parts, retaining the target and a diagnostic for an ambiguous part", () => {
    const doc = read('<p><img src="cid:plot%40mail" alt="plot"><a href="/original"><img src="cid:chart" alt="chart"></a></p>', {
      kind: "mime", inlineParts: [{ part: "2", contentId: "plot@mail", mime: "image/png", data: "data:image/png;base64,iVBORw0KGgo=" }],
      inlinePartIssues: [{ contentId: "chart", reason: "ambiguous" }],
    });
    expect(doc.resources).toMatchObject([
      { variants: [{ locator: { kind: "inline" } }, { locator: { kind: "part", part: "2" } }] },
      { variants: [{ locator: { kind: "missing", reason: "ambiguous" } }] },
    ]);
    expect(doc.diagnostics.some((d) => d.code === "MIME_IMAGE_MISSING")).toBe(true);
    expect(compileReaderPlan(doc).plan.actions).toHaveLength(1);
  });

  it("binds one document identity across captures, with a new revision only for changed content", () => {
    const options = { sourceId: "captured-entry" };
    const before = read("<p>Before</p>", options);
    const after = read("<p>After</p>", options);
    expect(before).toEqual(read("<p>Before</p>", options));
    expect(after.documentId).toBe(before.documentId);
    expect(after.revision).not.toBe(before.revision);
    expect(contentFromText("One\n\nTwo", { ...options, ...limits })).toMatchObject({
      documentId: before.documentId, body: [{ func: "par" }, { func: "par" }],
    });
  });
});
