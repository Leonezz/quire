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

  it("keeps individual definition, table row and grammar targets when flattening their containers", () => {
    const names = ["alpha", "beta", "entry", "row", "cell", "production", "grammar"];
    const doc = read(`<p>${names.map((name) => `<a href="#${name}">${name}</a>`).join(" ")}</p>
      <dl><dt id="alpha">A</dt><dt id="beta"><em>B</em></dt><dd id="entry">Definition</dd></dl>
      <table><tr><td rowspan="2">Left</td><td>Header</td></tr>
        <tr id="row"><td id="cell">Right</td></tr></table>
      <pre id="grammar"><dfn id="production">token</dfn> = <code>a</code> | b</pre>`);
    const nodes = all(doc);
    const links = nodes.filter((node) => node.func === "link");
    const targets = links.map(({ dest }) => dest.kind === "node" && nodes.find((node) => node.id === dest.target));
    expect(targets).toMatchObject([
      { func: "text", text: "A" }, { func: "emph", body: [{ text: "B" }] },
      { func: "par", body: [{ text: "Definition" }] },
      { func: "table.cell", y: 1, x: 1 }, { func: "table.cell", label: "cell" },
      { func: "raw", text: "token = a | b" }, { func: "raw", label: "grammar" },
    ]);
    expect(targets[3]).toBe(targets[4]);
    expect(targets[5]).toBe(targets[6]);
    expect(doc.diagnostics).not.toContainEqual(expect.objectContaining({ code: "UNRESOLVED_FRAGMENT" }));
  });

  it("does not guess between duplicate definition targets", () => {
    const doc = read('<p><a href="#x">Reference</a></p><dl><dt id="x">X</dt><dd id="x">Y</dd></dl>');
    expect(doc.body[0]).toMatchObject({ body: [{ dest: { kind: "unresolved", original: "#x" } }] });
    expect(doc.diagnostics).toContainEqual(expect.objectContaining({ detail: "Multiple local targets" }));
  });

  it("keeps explicitly filtered translations together without treating ordinary lang as a switch", () => {
    const doc = read(`
      <h2>1 <span lang="en" its-locale-filter-list="en">Title</span>
        <span lang="zh-Hans" its-locale-filter-list="zh-hans">标题</span></h2>
      <p lang="en" its-locale-filter-list="en">First</p><p lang="zh-Hans" its-locale-filter-list="zh-Hans">第一</p>
      <p lang="en" its-locale-filter-list="en">Second</p><p lang="zh-Hans" its-locale-filter-list="zh-Hans">第二</p>
      <p lang="en">Gloss</p><p lang="zh">注释</p>
      <p lang="en" its-locale-filter-list="en">Standalone</p>
      <p lang="fr" its-locale-filter-list="fr" its-locale-filter-type="exclude">Exception</p>
      <p><img lang="en" its-locale-filter-list="en" src="/en.png" alt="Map">
        <img lang="zh-Hans" its-locale-filter-list="zh-hans" src="/zh.png" alt="地图"></p>`);
    const groups = all(doc).flatMap((node) =>
      (node.func === "q.group" || node.func === "q.span") && node.localeGroup ? [node.localeGroup] : []);
    expect(groups).toHaveLength(8);
    expect(new Set(groups).size).toBe(4);
    expect(groups.every((group, i) => group === groups[i ^ 1])).toBe(true);
    const { plan, projection, bindings } = compileReaderPlan(doc, { locales: ["zh-SG"] });
    expect(validateReaderProjection(doc, plan, projection, bindings, { locales: ["zh-SG"] })).toEqual([]);
    expect(plan.ops.filter((op) => op.op === "box" && op.hidden).map((op) => op.op === "box" && op.lang))
      .toEqual(["en", "en", "en", "en"]);
    expect(plan.copy.find((slot) => slot.id === plan.outline[0]!.label)?.value).toMatch(/^1\s+标题$/u);
    expect(writePlainText(doc).text).toContain("First");
    expect(writePlainText(doc).text).toContain("第一");
  });

  it("matches complete runs of localized paragraphs and keeps uneven runs intact", () => {
    const pair = (lang: string, text: string) => `<p lang="${lang}" its-locale-filter-list="${lang}">${text}</p>`;
    const doc = read(
      pair("zh-Hans", "第一段") + pair("zh-Hans", "第二段") +
      pair("zh-Hant", "第一段") + pair("zh-Hant", "第二段") +
      "<p>Break</p>" + pair("en", "One") + pair("en", "Two") + pair("fr", "Un"),
    );
    const groups = doc.body.flatMap((n) => n.func === "q.group" ? [n.localeGroup] : []);
    expect(groups).toHaveLength(4);
    expect(new Set(groups).size).toBe(2);
    expect(groups.slice(0, 2)).toEqual(groups.slice(2));
    const { plan } = compileReaderPlan(doc, { locales: ["zh-TW"] });
    expect(plan.ops.filter((op) => op.op === "box" && op.hidden).map((op) => op.op === "box" && op.lang))
      .toEqual(["zh-Hans", "zh-Hans"]);
  });

  it("separates consistent authorship from proof that two representations agree, retaining exact code", () => {
    const doc = read('<pre><code class="language-js">  x();\n\n</code></pre><math display="block"><semantics><mi>z</mi><annotation encoding="application/x-tex">a</annotation><annotation encoding="application/x-tex">b</annotation></semantics></math>');
    expect(doc.body).toMatchObject([
      { func: "raw", text: "  x();\n\n", syntax: "js" },
      { func: "math.equation", agreement: "conflict", forms: [{ value: "a" }, { value: "b" }, { format: "mathml" }] },
    ]);
    expect(doc.diagnostics.map((d) => d.code)).toContain("FORM_CONFLICT");
  });

  it("keeps one visible MathML tree per arXiv value, including arrays with non-portable TeX annotations", () => {
    const doc = read(`<table><tr><td><math alttext="4096" display="inline"><semantics><mn>4096</mn>
      <annotation encoding="application/x-tex">4096</annotation></semantics></math></td>
      <td><math display="inline"><semantics><mrow><mo>[</mo><mtable columnalign="center"><mtr>
      <mtd columnspan="2" rowspan="1"><mi mathvariant="bold" onclick="bad()" href="https://example.org/">x</mi></mtd>
      </mtr><mtr><mtd><mfrac linethickness="0"><mn>2</mn><mn>3</mn></mfrac></mtd></mtr></mtable><mo>]</mo></mrow>
      <annotation encoding="application/x-tex">\\left[\\begin{array}[]{c}x\\\\[-1pt]2\\end{array}\\right]</annotation>
      </semantics></math></td></tr></table>`);
    const equations = all(doc).filter((n) => n.func === "math.equation");
    expect(equations).toMatchObject([
      { agreement: "unverified", alt: "4096", forms: [{ format: "tex" }, { format: "mathml" }] },
      { agreement: "unverified", forms: [{ format: "tex" }, { format: "mathml" }] },
    ]);
    const { plan, bindings } = compileReaderPlan(doc);
    expect(plan.ops.filter((op) => op.op === "surface")).toMatchObject([{ adapter: "mathml" }, { adapter: "mathml" }]);
    expect(plan.copy.map((entry) => entry.value)).not.toContain("Unverified formula representations");
    const literals = Object.values(bindings).flatMap((b) => b.type === "literal" ? [b.value] : []);
    expect(literals[1]).toContain('mathvariant="bold"');
    expect(literals[1]).toContain('columnalign="center"');
    expect(literals[1]).toContain('columnspan="2"');
    expect(literals[1]).toContain('rowspan="1"');
    expect(literals[1]).toContain('linethickness="0"');
    expect(literals.join("")).not.toMatch(/onclick|href|annotation|begin\{array/u);
    expect(writePlainText(doc).text.match(/4096/gu)).toHaveLength(1);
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
