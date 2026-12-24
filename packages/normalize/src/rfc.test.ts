import { describe, expect, it } from "vitest";
import { normalizeWebArticle } from "./article";
import {
  parseReaderDocumentV2,
  readerDocumentV2Schema,
  type ReaderDocumentV2,
  type ReaderV2FlowNode,
} from "./reader-document-v2-contract";
import { readerDocumentV2FromHtml } from "./reader-document-v2";
import { readerDocumentV2ToGfm } from "./reader-document-v2-serialize";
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

function parseV2(content: string): ReaderDocumentV2 {
  const raw = JSON.parse(content) as unknown;
  const parsed = parseReaderDocumentV2(raw);
  expect(parsed).toBeDefined();
  expect(readerDocumentV2Schema.safeParse(raw).success).toBe(true);
  return parsed!;
}

function walkFlow(nodes: readonly ReaderV2FlowNode[], visit: (node: ReaderV2FlowNode) => void) {
  for (const node of nodes) {
    visit(node);
    if ("children" in node && Array.isArray(node.children)) {
      if (node.type === "section" || node.type === "blockquote" || node.type === "footnoteDefinition") {
        walkFlow(node.children, visit);
      } else if (node.type === "list") {
        for (const item of node.children) walkFlow(item.children, visit);
      } else if (node.type === "descriptionList") {
        for (const entry of node.children) {
          if (entry.type === "descriptionDetails") walkFlow(entry.children, visit);
        }
      }
    }
  }
}

function textOf(node: unknown): string {
  if (!node || typeof node !== "object") return "";
  const rec = node as Record<string, unknown>;
  if (rec.type === "text" || rec.type === "inlineCode") return String(rec.value ?? "");
  if (Array.isArray(rec.children)) return rec.children.map(textOf).join("");
  return "";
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

    const v2Rep = outcome.article.materialization.representations.find(
      (r) => r.schema === "reader.document.v2",
    )!;
    const doc = parseV2(v2Rep.content);

    const headings: string[] = [];
    const figures: ReaderV2FlowNode[] = [];
    const codes: Extract<ReaderV2FlowNode, { type: "code" }>[] = [];
    const dls: Extract<ReaderV2FlowNode, { type: "descriptionList" }>[] = [];
    let hasBlockquote = false;
    walkFlow(doc.children, (node) => {
      if (node.type === "heading") headings.push(textOf(node));
      if (node.type === "figure") figures.push(node);
      if (node.type === "code") codes.push(node);
      if (node.type === "descriptionList") dls.push(node);
      if (node.type === "blockquote") hasBlockquote = true;
    });

    expect(headings.some((h) => h.includes("Key Configuration Media Type Configuration Details"))).toBe(true);
    expect(figures).toHaveLength(1);
    const svgImg = figures[0]?.type === "figure" ? figures[0].media[0] : undefined;
    expect(svgImg?.url.startsWith("data:image/svg+xml;base64,")).toBe(true);
    const decodedSvg = Buffer.from(svgImg!.url.split(",")[1]!, "base64").toString("utf8");
    expect(decodedSvg).toContain('fill="#ffffff"');

    expect(codes).toHaveLength(2);
    expect(codes[0]).toMatchObject({ meta: "artwork", anchor: "figure-2" });
    expect(codes[0]?.caption?.length).toBeGreaterThan(0);
    expect(codes[1]).toMatchObject({ lang: "tls-presentation", anchor: "figure-3" });
    expect(dls).toHaveLength(1);
    expect(dls[0]?.variant).toBeUndefined();
    expect(hasBlockquote).toBe(true);
    expect(
      doc.losses.filter(
        (l) =>
          l.code === "UNSUPPORTED_ELEMENT" &&
          ["dl", "dt", "dd", "figcaption", "aside", "time", "address"].includes(l.sourceTag),
      ),
    ).toHaveLength(0);
    expect(doc.losses.filter((l) => l.code === "FIGURE_WITHOUT_SUPPORTED_MEDIA")).toHaveLength(0);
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
    const doc = parseV2(
      outcome.article.materialization.representations.find((r) => r.schema === "reader.document.v2")!.content,
    );
    const firstDl = doc.children.find((n) => n.type === "descriptionList");
    expect(firstDl?.type === "descriptionList" ? firstDl.variant : undefined).toBe("metadata");
    const serialized = JSON.stringify(firstDl);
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

    const doc = parseV2(
      outcome.article.materialization.representations.find((r) => r.schema === "reader.document.v2")!
        .content,
    );
    const headings: string[] = [];
    let artworkCount = 0;
    let dlCount = 0;
    let blockquoteCount = 0;
    walkFlow(doc.children, (node) => {
      if (node.type === "heading") headings.push(textOf(node));
      if (node.type === "code" && node.meta === "artwork") artworkCount += 1;
      if (node.type === "descriptionList") dlCount += 1;
      if (node.type === "blockquote") blockquoteCount += 1;
    });
    expect(headings).toContain("1. MUST");
    expect(headings.some((h) => h.includes("Table of Contents"))).toBe(false);
    expect(artworkCount).toBe(1);
    expect(dlCount).toBe(1);
    expect(blockquoteCount).toBe(1);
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
    expect(result.rulesApplied).toContain("rfc.plaintext-to-reader-v2@1");
    const doc = parseV2(
      result.representations.find((r) => r.schema === "reader.document.v2")!.content,
    );
    const headings: string[] = [];
    let artworkCount = 0;
    walkFlow(doc.children, (node) => {
      if (node.type === "heading") headings.push(textOf(node));
      if (node.type === "code" && node.meta === "artwork") artworkCount += 1;
    });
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

    const res = readerDocumentV2FromHtml({
      baseUri: "https://example.test/doc",
      html: `<p><img alt="evil" src="data:image/svg+xml;base64,${Buffer.from(evilSvg).toString("base64")}"><img alt="ext" src="data:image/svg+xml;base64,${Buffer.from(externalSvg).toString("base64")}"><img alt="tiny" src="data:image/svg+xml;base64,${Buffer.from(tinySvg).toString("base64")}"></p><h2><a href="#s1">1.</a> <a href="#s1">Introduction</a></h2>`,
      ...BUDGET,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    expect(res.document.losses.filter((l) => l.code === "UNSAFE_IMAGE_DROPPED")).toHaveLength(3);
    const gfm = readerDocumentV2ToGfm(res.document);
    expect(gfm).toContain("[1.](https://example.test/doc#s1) [Introduction](https://example.test/doc#s1)");
  });
});
