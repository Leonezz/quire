import { describe, expect, it } from "vitest";
import { normalizeWebArticle } from "./article";
import {
  parseReaderDocumentV2,
  readerDocumentV2Schema,
  type ReaderDocumentV2,
  type ReaderV2FlowNode,
} from "./reader-document-v2-contract";

function htmlCapture(url: string, html: string) {
  return {
    baseLocator: url,
    bytes: new TextEncoder().encode(html),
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

function walk(node: unknown, visit: (n: Record<string, unknown>) => void) {
  if (!node || typeof node !== "object") return;
  const rec = node as Record<string, unknown>;
  visit(rec);
  for (const key of ["children", "caption", "credit", "media", "bodies"]) {
    if (Array.isArray(rec[key])) rec[key].forEach((c) => walk(c, visit));
  }
  if (rec.head) walk(rec.head, visit);
  if (rec.foot) walk(rec.foot, visit);
}

describe("Web & language specification adapters", () => {
  it("normalizes Bikeshed specs with outside-<main> abstract, references, dfn/var, WebIDL, and callouts", () => {
    const html = `<!doctype html><html><head>
      <title>URL Standard</title>
      <meta name="generator" content="Bikeshed version abcdef">
    </head><body class="h-entry status-LS">
      <div class="head">
        <h1 id="title" class="title p-name">URL</h1>
        <time class="dt-updated" datetime="2026-12-08">8 December 2026</time>
        <dl>
          <dt>Editors:</dt>
          <dd class="editor h-card p-author vcard"><a class="fn p-name" href="https://annevankesteren.nl/">Anne van Kesteren</a></dd>
          <dt>Feedback:</dt>
          <dd>filing issues in GitHub (preferred),</dd>
        </dl>
      </div>
      <div class="p-summary"><p>The URL Standard defines URLs, domains, IP addresses, and parsers for interoperable web agents.</p></div>
      <nav id="toc"><a href="#goals">Goals</a></nav>
      <main>
        <h2 id="goals">Goals<a class="self-link" href="#goals"></a></h2>
        <p>Define a <dfn>URL parser</dfn> taking an <var>input</var> string across standard implementations.</p>
        <div class="note"><span class="marker">Note:</span><p>This is an informative clarification.</p></div>
        <pre class="idl">interface URL { readonly attribute USVString href; };</pre>
      </main>
      <details class="mdn-anno"><summary>MDN</summary><p>Ignore annotation noise.</p></details>
      <h2 id="references">References</h2>
      <dl><dt id="biblio-rfc3986">[RFC3986]</dt><dd>Uniform Resource Identifier.</dd></dl>
    </body></html>`;

    const outcome = normalizeWebArticle(htmlCapture("https://url.spec.whatwg.org/", html));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.title).toBe("URL Standard");
    expect(outcome.article.byline).toBe("Anne van Kesteren");
    expect(outcome.article.publishedAt).toBe("2026-12-08T00:00:00.000Z");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain(
      "article.site-adapter.w3c-whatwg-spec@1",
    );

    const doc = parseV2(
      outcome.article.materialization.representations.find((r) => r.schema === "reader.document.v2")!.content,
    );
    const plain = outcome.article.materialization.representations.find(
      (r) => r.schema === "selection.text.v1",
    )!.content;
    expect(plain).toContain("The URL Standard defines URLs");
    expect(plain).toContain("[RFC3986]");
    expect(plain).not.toContain("Ignore annotation noise");

    let hasStrongDfn = false;
    let hasEmphasisVar = false;
    let hasWebidl = false;
    let hasNoteCallout = false;
    walk(doc, (n) => {
      if (n.type === "strong" && JSON.stringify(n.children).includes("URL parser")) hasStrongDfn = true;
      if (n.type === "emphasis" && JSON.stringify(n.children).includes("input")) hasEmphasisVar = true;
      if (n.type === "code" && n.lang === "webidl") hasWebidl = true;
      if (n.type === "blockquote" && n.callout === "note") hasNoteCallout = true;
    });
    expect(hasStrongDfn).toBe(true);
    expect(hasEmphasisVar).toBe(true);
    expect(hasWebidl).toBe(true);
    expect(hasNoteCallout).toBe(true);
    expect(
      doc.losses.filter((l) => l.code === "UNSUPPORTED_ELEMENT" && (l.sourceTag === "dfn" || l.sourceTag === "var")),
    ).toHaveLength(0);
    const biblioDl = doc.children.find((n) => n.type === "descriptionList");
    expect(biblioDl?.type === "descriptionList" ? biblioDl.variant : undefined).toBeUndefined();
  });

  it("matches static ReSpec documents", () => {
    const html = `<!doctype html><html><head><title>Web Share API</title></head><body>
      <section id="abstract"><p>This specification defines an API for sharing text, links, and files to user-chosen targets.</p></section>
      <section id="sotd"><p>This is a work in progress draft specification maintained by the working group.</p></section>
      <section id="api"><h2>API Definition</h2><pre class="idl">partial interface Navigator { Promise&lt;undefined&gt; share(); };</pre></section>
    </body></html>`;
    const outcome = normalizeWebArticle(htmlCapture("https://w3c.github.io/web-share/", html));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.article.title).toBe("Web Share API");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain(
      "article.site-adapter.w3c-whatwg-spec@1",
    );
  });

  it("normalizes TC39 Ecmarkup specs with nested heading depths, version dates, and zero emu-* losses", () => {
    const html = `<!doctype html><html><head><title>ECMAScript® 2027 Language Specification</title></head><body>
      <div id="shortcuts-help">Toggle shortcuts help?</div>
      <div id="spec-container">
        <h1 class="version">Stage 3 Draft / October 8, 2024</h1>
        <h1 class="title">Iterator Helpers</h1>
        <div id="metadata-block">Contributing to this Proposal</div>
        <emu-clause id="sec-outer">
          <h1>1 Abstract Operations</h1>
          <p>Historical note mentioning November 30, 1990 must never become the publication date.</p>
          <emu-clause id="sec-inner">
            <h1>1.1 GetIteratorDirect ( obj )</h1>
            <emu-alg><ol><li>If <var>obj</var> is not an Object, throw a <emu-val>TypeError</emu-val> exception with <emu-const>empty</emu-const>.</li></ol></emu-alg>
            <emu-note><span class="note">Note</span><div class="note-contents"><p>Informative algorithm note.</p></div></emu-note>
            <emu-table id="table-sample"><table><thead><tr><th>Name</th></tr></thead><tbody><tr><td><emu-nt>Identifier</emu-nt></td></tr></tbody></table></emu-table>
          </emu-clause>
        </emu-clause>
      </div>
    </body></html>`;

    const outcome = normalizeWebArticle(
      htmlCapture("https://tc39.es/proposal-iterator-helpers/", html),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.title).toBe("Iterator Helpers");
    expect(outcome.article.publishedAt).toBe("2024-10-08T00:00:00.000Z");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain(
      "article.site-adapter.tc39-ecmarkup@1",
    );

    const doc = parseV2(
      outcome.article.materialization.representations.find((r) => r.schema === "reader.document.v2")!.content,
    );
    const plain = outcome.article.materialization.representations.find(
      (r) => r.schema === "selection.text.v1",
    )!.content;
    expect(plain).not.toContain("Toggle shortcuts help");

    const headingDepths: number[] = [];
    let hasNote = false;
    let hasInlineCode = false;
    const visitFlow = (nodes: readonly ReaderV2FlowNode[]) => {
      for (const n of nodes) {
        if (n.type === "heading") headingDepths.push(n.depth);
        if (n.type === "blockquote" && n.callout === "note") hasNote = true;
        if (n.type === "section") visitFlow(n.children);
      }
    };
    visitFlow(doc.children);
    walk(doc, (n) => {
      if (n.type === "inlineCode" && n.value === "TypeError") hasInlineCode = true;
    });
    expect(headingDepths).toEqual([2, 3]);
    expect(hasNote).toBe(true);
    expect(hasInlineCode).toBe(true);
    const stageDl = doc.children.find((n) => n.type === "descriptionList");
    expect(stageDl?.type === "descriptionList" ? stageDl.variant : undefined).toBe("metadata");
    expect(JSON.stringify(stageDl)).toContain("Stage 3 Draft");
    expect(
      doc.losses.filter((l) => l.code === "UNSUPPORTED_ELEMENT" && l.sourceTag.startsWith("emu-")),
    ).toHaveLength(0);
  });
});
