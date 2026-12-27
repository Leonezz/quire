import { writeMarkdown, type ContentNode } from "@read/content";
import { describe, expect, it } from "vitest";
import { normalizeWebArticle } from "./article";
import { contentFromHtml } from "./content-html";
import { contentNodes, readDocument } from "./content-test";
import { createMarkdownRepresentations } from "./representations";

const BUDGET = {
  maxDepth: 64,
  maxNodes: 20_000,
  maxOutputBytes: 4 * 1024 * 1024,
};

function htmlCapture(url: string, html: string) {
  const bytes = new TextEncoder().encode(html);
  return {
    baseLocator: url,
    bytes,
    mediaType: "text/html",
  };
}

function textOf(node: ContentNode): string {
  return contentNodes([node]).map((n) => n.func === "text" || n.func === "raw" ? n.text : "").join("");
}

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="220" height="80" viewBox="0 0 220 80"><rect x="10" y="10" width="80" height="40" fill="white" stroke="black"/><text x="50" y="34" text-anchor="middle">Client</text><line x1="90" y1="30" x2="140" y2="30" stroke="black"/><rect x="140" y="10" width="70" height="40" fill="white" stroke="black"/><text x="175" y="34" text-anchor="middle">Relay</text></svg>`;

describe("RFC normalization suite", () => {
  it("normalizes modern xml2rfc HTML with truncated slugs, SVG diagrams, dl, code figures, and metadata", () => {
    const html = `<!doctype html><html><head>
      <title>RFC 9458: Oblivious HTTP</title>
      <meta name="generator" content="xml2rfc 3.19.1">
      <meta name="rfc.number" content="9458">
      <meta name="author" content="Martin Thomson">
      <meta name="author" content="Christopher A. Wood">
      <link rel="alternate" href="https://dx.doi.org/10.17487/rfc9458">
    </head><body>
      <table class="ears"><thead><tr><td>RFC 9458</td></tr></thead></table>
      <div id="external-metadata"><dl class="docInfo"><dt>Published:</dt><dd><time datetime="2024-01" class="published">January 2024</time></dd></dl></div>
      <h1 id="rfcnum">RFC 9458</h1>
      <h1 id="title">Oblivious HTTP</h1>
      <section id="section-3.2">
        <h2 id="name-key-configuration-media-typ">
          <a href="#section-3.2" class="section-number selfRef">3.2.</a>
          <a href="#name-key-configuration-media-typ" class="section-name selfRef">Key Configuration Media Type Configuration Details</a>
        </h2>
        <p id="section-3.2-1">See <a href="#figure-1" class="xref">Figure 1</a>, <a href="#figure-2" class="xref">Figure 2</a>, <a href="#figure-3" class="xref">Figure 3</a>, and <a href="#section-3.2-dt" class="xref">Term</a>.<a href="#section-3.2-1" class="pilcrow">¶</a></p>
        <figure id="figure-1">
          <div class="alignLeft art-svg artwork">${SAMPLE_SVG}</div>
          <figcaption><a href="#figure-1" class="selfRef">Figure 1</a>: <a href="#name-overview" class="selfRef">Overview</a></figcaption>
        </figure>
        <figure id="figure-2">
          <div class="artwork"><pre>
+-------+-------+
| Field | Value |
+-------+-------+
          </pre></div>
          <figcaption>Figure 2: Packet Header</figcaption>
        </figure>
        <figure id="figure-3">
          <div class="lang-tls-presentation sourcecode"><pre>struct { uint16 id; } KeyConfig;</pre></div>
          <figcaption>Figure 3: Structure</figcaption>
        </figure>
        <dl class="normal">
          <dt id="section-3.2-dt">Key Identifier:</dt>
          <dd><p>An 8-bit identifier for the key configuration.</p></dd>
        </dl>
        <aside id="section-note"><p><strong>Note:</strong> Important caveat.</p></aside>
        <address class="vcard"><div class="left">Martin Thomson</div><div class="left">Mozilla</div></address>
      </section>
    </body></html>`;

    const outcome = normalizeWebArticle(htmlCapture("https://www.rfc-editor.org/rfc/rfc9458.html", html));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.title).toBe("RFC 9458: Oblivious HTTP");
    expect(outcome.article.byline).toBe("Martin Thomson, Christopher A. Wood");
    expect(outcome.article.publishedAt).toBe("2024-01-01T00:00:00.000Z");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain(
      "article.site-adapter.rfc-editor-xml2rfc@1",
    );

    const doc = readDocument(outcome.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const headings = nodes.filter((n) => n.func === "heading").map(textOf);
    expect(headings.some((h) => h.includes("Key Configuration Media Type Configuration Details"))).toBe(true);

    const figures = nodes.filter((n) => n.func === "figure");
    expect(figures.map((f) => f.kind)).toEqual(["image", "listing", "listing"]);
    const svg = contentNodes(figures[0]!.body).find((n) => n.func === "image");
    const locator = doc.resources.find((r) => r.id === svg?.source)?.variants[0]?.locator;
    if (locator?.kind !== "inline") throw new Error("Expected an inline RFC diagram");
    expect(locator.data).toMatch(/^data:image\/svg\+xml;base64,/u);
    const decodedSvg = Buffer.from(locator.data.split(",")[1]!, "base64").toString("utf8");
    expect(decodedSvg).toContain('fill="#ffffff"');

    expect(figures[1]!.body).toMatchObject([{ func: "raw", block: true, info: "artwork" }]);
    expect(figures[2]!.body).toMatchObject([{ func: "raw", block: true, syntax: "tls-presentation" }]);
    expect(figures[1]!.caption?.map(textOf)).toEqual(["Figure 2: Packet Header"]);
    expect(figures[2]!.caption?.map(textOf)).toEqual(["Figure 3: Structure"]);
    const links = nodes.filter((n) => n.func === "link");
    for (const [i, figure] of figures.entries()) {
      const link = links.find((n) => textOf(n) === "Figure " + (i + 1));
      expect(link?.dest).toEqual({ kind: "node", target: figure.id });
    }
    expect(nodes.filter((n) => n.func === "terms")).toHaveLength(1);
    expect(nodes.some((n) => n.func === "quote" && textOf(n).includes("Important caveat."))).toBe(true);
    expect(doc.diagnostics.filter((d) => d.code === "UNSUPPORTED_ELEMENT" &&
      /^(dl|dt|dd|figcaption|aside|time|address)\./u.test(d.detail),
    )).toHaveLength(0);
    expect(doc.diagnostics.filter((d) => d.code === "FIGURE_WITHOUT_SUPPORTED_MEDIA")).toHaveLength(0);
  });

  it("extracts concise xml2rfc #internal-metadata lineage card without duplicating authors/date", () => {
    const html = `<!doctype html><html><head>
      <title>RFC 9562: Universally Unique IDentifiers (UUIDs)</title>
      <meta name="generator" content="xml2rfc 3.21.0">
      <meta name="rfc.number" content="9562">
      <meta name="author" content="K. Davis">
    </head><body>
      <div id="internal-metadata" class="document-information">
        <dl id="identifiers">
          <dt class="label-stream">Stream:</dt><dd class="stream">Internet Engineering Task Force (IETF)</dd>
          <dt class="label-rfc">RFC:</dt><dd class="rfc"><a href="https://www.rfc-editor.org/rfc/rfc9562">9562</a></dd>
          <dt class="label-obsoletes">Obsoletes:</dt><dd class="obsoletes"><a href="https://www.rfc-editor.org/rfc/rfc4122" class="eref">4122</a></dd>
          <dt class="label-category">Category:</dt><dd class="category">Standards Track</dd>
          <dt class="label-published">Published:</dt><dd class="published"><time datetime="2024-05">May 2024</time></dd>
          <dt class="label-issn">ISSN:</dt><dd class="issn">2070-1721</dd>
          <dt class="label-authors">Authors:</dt><dd class="authors">K. Davis</dd>
        </dl>
      </div>
      <h1 id="rfcnum">RFC 9562</h1>
      <h1 id="title">Universally Unique IDentifiers (UUIDs)</h1>
      <section id="section-abstract"><h2>Abstract</h2><p>This specification defines UUID versions 6, 7, and 8.</p></section>
    </body></html>`;
    const outcome = normalizeWebArticle(htmlCapture("https://www.rfc-editor.org/rfc/rfc9562.html", html));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const doc = readDocument(outcome.article.materialization.representations);
    const metadata = doc.body.find((n) => n.func === "q.metadata");
    if (!metadata) throw new Error("Missing RFC lineage metadata");
    const serialized = textOf(metadata);
    expect(serialized).toContain("Stream");
    expect(serialized).toContain("Standards Track");
    expect(serialized).toContain("RFC 4122");
    expect(serialized).not.toContain("2070-1721");
    expect(serialized).not.toContain("May 2024");
  });

  it("handles rfc-editor /info/ Nuxt SSR pages without parsing __NUXT_DATA__ scripts", () => {
    const html = `<!doctype html><html><head>
      <title>RFC 9110: HTTP Semantics | RFC Editor</title>
      <meta name="generator" content="Nuxt">
      <meta name="citation_author" content="R. Fielding">
      <meta name="citation_author" content="M. Nottingham">
      <meta name="citation_publication_date" content="2022/06/06">
      <meta name="citation_technical_report_number" content="RFC 9110">
      <meta name="citation_title" content="HTTP Semantics">
    </head><body>
      <script id="__NUXT_DATA__">${"x".repeat(50_000)}</script>
      <div id="rfc-content" class="rfc-content rfc-content-type-xml2rfc">
        <section id="section-abstract">
          <h2 id="abstract"><a href="#abstract" class="selfRef">Abstract</a></h2>
          <p>HTTP is an application-<wbr>level protocol for distributed hypermedia systems and web APIs.</p>
        </section>
      </div>
    </body></html>`;

    const outcome = normalizeWebArticle(htmlCapture("https://www.rfc-editor.org/info/rfc9110/", html));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.article.title).toBe("RFC 9110: HTTP Semantics");
    expect(outcome.article.byline).toBe("R. Fielding, M. Nottingham");
    expect(outcome.article.publishedAt).toBe("2022-06-06T00:00:00.000Z");
    const plain = outcome.article.materialization.representations.find(
      (r) => r.schema === "selection.text.v1",
    )!.content;
    expect(plain).toContain("application-level");
  });

  it("handles datatracker.ietf.org xml2rfc and ietf.org archive draft HTML", () => {
    const dtHtml = `<!doctype html><html><head>
      <meta property="article:author" content="Martin Thomson">
      <title>RFC 9458 - Oblivious HTTP</title>
    </head><body>
      <div class="rfchtml"><div class="xml2rfc">
        <h1 id="title">Oblivious HTTP</h1>
        <time datetime="2024-01" class="published">January 2024</time>
        <section id="section-1"><h2><a href="#section-1" class="section-number selfRef">1.</a><a href="#name-intro" class="section-name selfRef">Introduction</a></h2>
        <p>Oblivious HTTP allows forwarding encrypted HTTP requests with limited trust in intermediary relays.</p></section>
      </div></div>
    </body></html>`;
    const dt = normalizeWebArticle(htmlCapture("https://datatracker.ietf.org/doc/html/rfc9458", dtHtml));
    expect(dt.ok).toBe(true);
    if (dt.ok) {
      expect(dt.article.materialization.provenance.rulesApplied).toContain(
        "article.site-adapter.rfc-editor-xml2rfc@1",
      );
      expect(dt.article.title).toBe("RFC 9458: Oblivious HTTP");
      expect(dt.article.publishedAt).toBe("2024-01-01T00:00:00.000Z");
    }

    const draftHtml = `<!doctype html><html><head>
      <meta name="generator" content="xml2rfc 3.20.0">
      <meta name="author" content="Alice Example">
      <title>Example Draft</title>
    </head><body>
      <h1 id="title">Example Draft Specification</h1>
      <p>This Internet-Draft defines a concise protocol extension for experimentation across test networks.</p>
    </body></html>`;
    const draft = normalizeWebArticle(
      htmlCapture("https://www.ietf.org/archive/id/draft-alice-example-01.html", draftHtml),
    );
    expect(draft.ok).toBe(true);
    if (draft.ok) {
      expect(draft.article.materialization.provenance.rulesApplied).toContain(
        "article.site-adapter.rfc-editor-xml2rfc@1",
      );
    }
  });

  it("normalizes legacy rfcmarkup HTML with correct date, run-in headings, TOC removal, artwork, and refs", () => {
    const html = `<pre>Network Working Group                                         S. Bradner
Request for Comments: 2119                            Harvard University
BCP: 14                                                       March 1997
Category: Best Current Practice


        <span class="h1">Key words for use in RFCs to Indicate Requirement Levels</span>

Status of this Memo

   This document specifies an Internet Best Current Practices for the
   Internet Community. It references material published or made publicly available before November 10, 2008.

Table of Contents

   1. MUST ............................................................1
   2. References ......................................................2

1. MUST   This word, or the terms "REQUIRED" or "SHALL", mean that the
   definition is an absolute requirement of the specification.

      The key words "MUST", "MUST NOT", "REQUIRED" are interpreted as
      described in <a href="./rfc2119">RFC 2119</a>.

   +--------+--------+
   |  Type  | Length |
   +--------+--------+

<span class="h2"><a class="selflink" id="section-2" href="#section-2">2</a>.  Normative References</span>

   [RFC2119]  Bradner, S., "Key words for use in RFCs", BCP 14, March 1997.
<span class="grey">Bradner                     Best Current Practice               [Page 1]</span></pre>`;

    const outcome = normalizeWebArticle(htmlCapture("https://www.rfc-editor.org/rfc/rfc2119.html", html));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.title).toBe(
      "RFC 2119: Key words for use in RFCs to Indicate Requirement Levels",
    );
    expect(outcome.article.byline).toBe("S. Bradner");
    expect(outcome.article.publishedAt).toBe("1997-03-01T00:00:00.000Z");

    const doc = readDocument(outcome.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const headings = nodes.filter((n) => n.func === "heading").map(textOf);
    const artworkCount = nodes.filter((n) => n.func === "raw" && n.block && n.info === "artwork").length;
    const dlCount = nodes.filter((n) => n.func === "terms").length;
    const blockquoteCount = nodes.filter((n) => n.func === "quote").length;
    expect(headings).toContain("1. MUST");
    expect(headings.some((h) => h.includes("Table of Contents"))).toBe(false);
    expect(artworkCount).toBe(1);
    expect(dlCount).toBe(1);
    expect(blockquoteCount).toBe(1);
  });

  it("keeps adjacent ABNF rules, continuations and semicolon comments together in legacy HTML", () => {
    const html = `<pre>Network Working Group                                      A. Author
Request for Comments: 5234                              January 2008

        <span class="h1">Augmented BNF for Syntax Specifications</span>

<span class="h2"><a class="selflink" id="section-4" href="#section-4">4</a>.  ABNF Definition</span>

   Rules may have continuations, as in this example:

         rule      =  rulename elements
                        ; continues if next line starts
                        ;  with white space

         element   =  group / option /
                      char-val / num-val

         element   =/ prose-val

                        ; last alternative

      An indented passage about rule = element remains prose and
      wraps naturally, even with an explanatory semicolon; here.

      n = 42

<span class="h3"><a class="selflink" id="appendix-B.1" href="#appendix-B.1">B.1</a>.  Core Rules</span>

         CRLF      =  CR LF
                        ; Internet standard newline
         DIGIT     =  %x30-39
</pre>`;
    const outcome = normalizeWebArticle(htmlCapture("https://www.rfc-editor.org/rfc/rfc5234.html", html));
    if (!outcome.ok) throw new Error("RFC normalization failed");
    const nodes = contentNodes(readDocument(outcome.article.materialization.representations).body);
    const rules = nodes.filter((n) => n.func === "raw" && n.block && n.syntax === "abnf");
    expect(rules.map(textOf)).toEqual([
      [
        "rule      =  rulename elements",
        "               ; continues if next line starts",
        "               ;  with white space",
        "",
        "element   =  group / option /",
        "             char-val / num-val",
        "",
        "element   =/ prose-val",
        "",
        "               ; last alternative",
      ].join("\n"),
      "CRLF      =  CR LF\n               ; Internet standard newline\nDIGIT     =  %x30-39",
    ]);
    expect(nodes.some((n) => n.func === "quote" && textOf(n).includes("prose and wraps naturally"))).toBe(true);
  });

  it("retains linked page starts and single-space bibliography labels, excluding printed TOC leaders", () => {
    const html = `<pre>Network Working Group                                      A. Author
Request for Comments: 8259                             December 2017

        <span class="h1">Sample Rules</span>

Table of Contents

   <a href="#section-1">1</a>. Introduction . . . . . . . . . . . . . <a href="#page-2">2</a>
   Contributors . . . . . . . . . . . . . . . <a href="#page-3">3</a>

<span class="h2"><a class="selflink" id="section-1" href="#section-1">1</a>. Introduction</span>

   See <a href="#page-3">page three</a> or [<a href="#ref-ECMA404">ECMA-404</a>] for the original
   grammar and a description of how rules are referenced.
</pre><pre class="newpage"><span id="page-3"></span>
<span class="grey">RFC 8259                      JSON                        December 2017</span>

<span class="h2"><a class="selflink" id="section-14" href="#section-14">14</a>. References</span>

   [<a id="ref-ECMA404">ECMA-404</a>] Ecma International, "The JSON Data Interchange Format",
              Standard ECMA-404.
</pre>`;
    const outcome = normalizeWebArticle(htmlCapture("https://www.rfc-editor.org/rfc/rfc8259.html", html));
    if (!outcome.ok) throw new Error("RFC normalization failed");
    const doc = readDocument(outcome.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const heading = nodes.find((n) => n.func === "heading" && n.label === "section-14");
    const reference = nodes.find((n) => n.label === "ref-ECMA404");
    if (!heading || !reference) throw new Error("Missing section or reference target");
    expect(textOf(reference)).toContain("ECMA-404");
    expect(nodes.filter((n) => n.func === "link").map((n) => [textOf(n), n.dest])).toEqual([
      ["page three", { kind: "node", target: heading.id }],
      ["ECMA-404", { kind: "node", target: reference.id }],
    ]);
    expect(nodes.some((n) => n.func === "terms" && textOf(n).includes("Ecma International"))).toBe(true);
    expect(writeMarkdown(doc).text).not.toContain("Contributors");
  });

  it("preserves physical records, quoted line breaks and grammar in plain-text RFCs", () => {
    const txt = `Network Working Group                                      A. Author
Request for Comments: 4180                           October 2005
Category: Informational

        Sample Data Format

2.  Definition

   1.  The last record may have a trailing line break.  For example:

       aaa,bbb,ccc CRLF
       zzz,yyy,xxx

   2.  Line breaks can also occur in quoted fields.  For example:

       "aaa","b CRLF
       with spaces CRLF
       bb","ccc" CRLF
       zzz,yyy,xxx

   3.  Double quotes can be escaped.  For example:

       "aaa","b""bb","ccc"

   This media type uses CRLF
   to denote line breaks.

   The ABNF grammar appears as follows:

   file = [header CRLF] record *(CRLF record) [CRLF]

   header = name *(COMMA name)
`;
    const result = createMarkdownRepresentations({
      baseUri: "https://www.rfc-editor.org/rfc/rfc4180.txt",
      content: txt.replaceAll("\n", "\r\n"),
      ...BUDGET,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    const doc = readDocument(result.representations);
    const nodes = contentNodes(doc.body);
    expect(nodes.filter((n) => n.func === "raw" && n.block).map(textOf)).toEqual([
      "aaa,bbb,ccc CRLF\nzzz,yyy,xxx",
      '"aaa","b CRLF\nwith spaces CRLF\nbb","ccc" CRLF\nzzz,yyy,xxx',
      '"aaa","b""bb","ccc"',
      "file = [header CRLF] record *(CRLF record) [CRLF]\n\nheader = name *(COMMA name)",
    ]);
    expect(nodes.some((n) => n.func === "par" && textOf(n).includes("uses CRLF to denote"))).toBe(true);
    expect(writeMarkdown(doc).text).toContain("aaa,bbb,ccc CRLF\nzzz,yyy,xxx");
  });

  it("reflows plain-text .txt RFCs via createMarkdownRepresentations instead of markdown parsing", () => {
    const txt = `Internet Engineering Task Force (IETF)                       E. Rescorla
Request for Comments: 8446                                       Mozilla
Category: Standards Track                                    August 2018
ISSN: 2070-1721


        The Transport Layer Security (TLS) Protocol Version 1.3

Abstract

   This document specifies Version 1.3 of the Transport Layer Security
   (TLS) protocol as described in [RFC5246] and Section 1.

1. Introduction

   TLS allows client/server applications to communicate across the
   Internet in a way that prevents eavesdropping and tampering.

   +--------+--------+
   |  Type  | Length |
   +--------+--------+

Author's Address

   Eric Rescorla
   Mozilla
`;
    const result = createMarkdownRepresentations({
      baseUri: "https://www.rfc-editor.org/rfc/rfc8446.txt",
      content: txt,
      ...BUDGET,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    expect(result.title).toBe(
      "RFC 8446: The Transport Layer Security (TLS) Protocol Version 1.3",
    );
    expect(result.rulesApplied).toContain("rfc.plaintext-to-content@1");
    const doc = readDocument(result.representations);
    const nodes = contentNodes(doc.body);
    const headings = nodes.filter((n) => n.func === "heading").map(textOf);
    const artworkCount = nodes.filter((n) => n.func === "raw" && n.block && n.info === "artwork").length;
    expect(headings).toContain("Abstract");
    expect(headings).toContain("1. Introduction");
    expect(artworkCount).toBe(1);
    const gfm = result.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("https://www.rfc-editor.org/rfc/rfc5246");
  });

  it("drops unsafe inline SVGs and preserves spacing between adjacent GFM links", () => {
    const evilSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="white"/><script>alert(1)</script></svg>`;
    const externalSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="80"><rect width="200" height="80" fill="https://evil.example/x"/></svg>`;
    const tinySvg = `<svg xmlns="http://www.w3.org/2000/svg"/>`;

    const res = contentFromHtml({
      baseUri: "https://example.test/doc",
      html: `<p><img alt="evil" src="data:image/svg+xml;base64,${Buffer.from(evilSvg).toString("base64")}"><img alt="ext" src="data:image/svg+xml;base64,${Buffer.from(externalSvg).toString("base64")}"><img alt="tiny" src="data:image/svg+xml;base64,${Buffer.from(tinySvg).toString("base64")}"></p><h2><a href="#s1">1.</a> <a href="#s1">Introduction</a></h2>`,
      ...BUDGET,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    expect(res.document.diagnostics.filter((l) => l.code === "UNSAFE_IMAGE_DROPPED")).toHaveLength(3);
    expect(res.document.resources).toHaveLength(0);
    expect(res.document.provenance.filter((entry) => entry.outcome === "blocked")).toHaveLength(3);
    const gfm = writeMarkdown(res.document).text;
    expect(gfm).toContain("[1.](https://example.test/doc#s1) [Introduction](https://example.test/doc#s1)");
  });
});
