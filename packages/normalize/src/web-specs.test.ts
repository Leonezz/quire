import { describe, expect, it } from "vitest";
import { normalizeWebArticle } from "./article";
import { contentNodes, readDocument } from "./content-test";

function htmlCapture(url: string, html: string) {
  return {
    baseLocator: url,
    bytes: new TextEncoder().encode(html),
    mediaType: "text/html",
  };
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
      <p id="langSwitch">Choose a translation<button lang="en">English</button></p>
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

    const doc = readDocument(outcome.article.materialization.representations);
    const plain = outcome.article.materialization.representations.find(
      (r) => r.schema === "selection.text.v1",
    )!.content;
    expect(plain).toContain("The URL Standard defines URLs");
    expect(plain).toContain("[RFC3986]");
    expect(plain).not.toContain("Ignore annotation noise");
    expect(plain).not.toContain("Choose a translation");

    const nodes = contentNodes(doc.body);
    expect(nodes).toContainEqual(expect.objectContaining({
      func: "q.span", meaning: "term", body: [expect.objectContaining({ func: "text", text: "URL parser" })],
    }));
    expect(nodes).toContainEqual(expect.objectContaining({
      func: "emph", body: [expect.objectContaining({ func: "text", text: "input" })],
    }));
    expect(nodes).toContainEqual(expect.objectContaining({ func: "raw", block: true, syntax: "webidl" }));
    expect(nodes).toContainEqual(expect.objectContaining({ func: "q.callout", kind: "note" }));
    expect(doc.diagnostics.filter((d) =>
      d.code === "UNSUPPORTED_ELEMENT" && /^(dfn|var)\./u.test(d.detail),
    )).toHaveLength(0);
    const references = nodes.find((n) => n.func === "terms");
    expect(references?.entries[0]?.terms).toMatchObject([[{ func: "text", text: "[RFC3986]" }]]);
  });

  it("keeps CSS productions and highlighted definition anchors through syntax cleanup", () => {
    const outcome = normalizeWebArticle(htmlCapture("https://www.w3.org/TR/example/", `
      <html><head><meta name="generator" content="Bikeshed"><title>Grammar</title></head><body>
      <main><p>The <a href="#token">token</a> production is also used by
        <a href="#size">size</a> in this <a href="#sample">syntax example</a>.</p>
      <pre class="prod"><dfn id="token">&lt;token&gt;</dfn> = a | b</pre>
      <pre id="sample" class="css"><dfn id="size">size</dfn> = <code>auto</code> | none<br>next</pre></main>
      </body></html>`));
    if (!outcome.ok) throw new Error("Expected a document");
    const nodes = contentNodes(readDocument(outcome.article.materialization.representations).body);
    const raw = nodes.filter((n) => n.func === "raw");
    expect(raw.map((n) => n.text)).toEqual(["<token> = a | b", "size = auto | none\nnext"]);
    expect(raw[0]?.syntax).toBeUndefined();
    expect(nodes.filter((n) => n.func === "link").map((n) => n.dest)).toEqual(
      [raw[0], raw[1], raw[1]].map((n) => ({ kind: "node", target: n!.id })),
    );
  });

  it("keeps inline grammar in its sentence and binds each block production and right-hand side", () => {
    const outcome = normalizeWebArticle(htmlCapture("https://tc39.es/ecma262/multipage/lexical.html", `
      <html><head><title>ECMAScript</title></head><body><div id="spec-container">
      <emu-clause id="sec-lex"><h1>12 Lexical grammar</h1>
      <p>See <a href="#prod-A">A</a>, <a href="#prod-B">B</a> and its <a href="#choice">alternative</a>.</p>
      <emu-grammar type="definition">
        <emu-production id="prod-A"><emu-nt>A</emu-nt> <emu-geq>::</emu-geq>
          <emu-rhs><emu-t>0</emu-t></emu-rhs>
        </emu-production>
        <emu-production id="prod-B"><emu-nt>B</emu-nt> <emu-geq>::</emu-geq>
          <emu-rhs><emu-nt>A<emu-mods><emu-opt>opt</emu-opt></emu-mods></emu-nt> <emu-t>1</emu-t></emu-rhs>
          <emu-rhs id="choice"><emu-gann>[empty]</emu-gann></emu-rhs>
        </emu-production>
      </emu-grammar>
      <p>The value of <emu-grammar><emu-production class="inline"><emu-nt><a href="#prod-A">A</a></emu-nt>
        <emu-geq>::</emu-geq> <emu-rhs><emu-t>0</emu-t></emu-rhs></emu-production></emu-grammar> is zero.</p>
      <emu-grammar>Uncompiled : a<br>  b</emu-grammar></emu-clause></div></body></html>`));
    if (!outcome.ok) throw new Error("Expected a document");
    const doc = readDocument(outcome.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const raw = nodes.filter((n) => n.func === "raw" && n.block);
    expect(raw).toMatchObject([
      { label: "prod-A", text: "A :: 0" }, { label: "prod-B", text: "B ::\n  A[opt] 1\n  [empty]" },
      { text: "Uncompiled : a\n  b" },
    ]);
    expect(nodes.filter((n) => n.func === "link").map((n) => n.dest)).toEqual(
      [raw[0], raw[1], raw[1], raw[0]].map((n) => ({ kind: "node", target: n!.id })),
    );
    const line = nodes.find((n) => n.func === "par" && n.body.some((part) => part.func === "raw"));
    expect(line).toMatchObject({ body: expect.arrayContaining([expect.objectContaining({ text: " is zero." })]) });
    expect(doc.diagnostics.filter((d) => d.code === "UNSUPPORTED_ELEMENT")).toEqual([]);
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

    const doc = readDocument(outcome.article.materialization.representations);
    const plain = outcome.article.materialization.representations.find(
      (r) => r.schema === "selection.text.v1",
    )!.content;
    expect(plain).not.toContain("Toggle shortcuts help");

    const nodes = contentNodes(doc.body);
    expect(nodes.filter((n) => n.func === "heading").map((n) => n.level)).toEqual([2, 3]);
    expect(nodes).toContainEqual(expect.objectContaining({ func: "q.callout", kind: "note" }));
    expect(nodes).toContainEqual(expect.objectContaining({ func: "raw", block: false, text: "TypeError" }));
    const metadata = nodes.find((n) => n.func === "q.metadata");
    const stage = metadata?.fields.find((f) => f.key === "status");
    expect(stage?.state).toBe("pending");
    expect(contentNodes(stage?.value ?? [])).toContainEqual(expect.objectContaining({
      func: "text", text: "Stage 3 Draft",
    }));
    expect(doc.diagnostics.filter((d) =>
      d.code === "UNSUPPORTED_ELEMENT" && d.detail.startsWith("emu-"),
    )).toHaveLength(0);
  });
});
