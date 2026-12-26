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

describe("Community proposal & RFC adapters", () => {
  it("normalizes Python PEPs with clean authors, status dl, and heading anchors", () => {
    const html = `<!doctype html><html><head><title>PEP 484 – Type Hints | peps.python.org</title></head><body>
      <section id="pep-content">
        <h1 class="page-title">PEP 484 – Type Hints</h1>
        <dl class="rfc2822 field-list simple">
          <dt>Author<span class="colon">:</span></dt>
          <dd>Guido van Rossum &lt;guido at python.org&gt;, Jukka Lehtosalo &lt;jukka at iki.fi&gt;</dd>
          <dt>Status<span class="colon">:</span></dt>
          <dd><abbr title="Accepted">Final</abbr></dd>
          <dt>Type<span class="colon">:</span></dt>
          <dd>Standards Track</dd>
          <dt>Created<span class="colon">:</span></dt>
          <dd>29-Sep-2014</dd>
          <dt>Post-History<span class="colon">:</span></dt>
          <dd>16-Jan-2015</dd>
        </dl>
        <hr class="docutils">
        <section id="contents"><details><summary>Table of Contents</summary><ul><li>Abstract</li></ul></details></section>
        <section id="abstract">
          <h2><a class="toc-backref" href="#abstract" role="doc-backlink">Abstract</a></h2>
          <p>This PEP introduces a standard vocabulary and baseline tools for static type checking in Python programs.</p>
        </section>
      </section>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://peps.python.org/pep-0484/", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("PEP 484 – Type Hints");
    expect(out.article.byline).toBe("Guido van Rossum, Jukka Lehtosalo");
    expect(out.article.publishedAt).toBe("2014-09-29T00:00:00.000Z");
    const plain = out.article.materialization.representations.find((r) => r.schema === "selection.text.v1")!.content;
    expect(plain).toContain("Final");
    expect(plain).toContain("Standards Track");
    expect(plain).not.toContain("guido at python.org");
    expect(plain).not.toContain("Post-History");
    const document = readDocument(out.article.materialization.representations);
    const headings = contentNodes(document.body).filter((n) => n.func === "heading");
    expect(headings.length).toBeGreaterThan(0);
    for (const heading of headings) {
      expect(contentNodes(heading.body).some((n) => n.func === "link")).toBe(false);
    }
    const metadata = document.body.find((n) => n.func === "q.metadata");
    expect(metadata?.fields.find((f) => f.key === "status")?.state).toBe("active");
  });

  it("normalizes Ethereum EIPs with split authors, badge status fallback, and sprite removal", () => {
    const html = `<!doctype html><html><head><title>EIP-1559: Fee market change for ETH 1.0 chain</title></head><body>
      <main class="page-content"><div class="wrapper">
        <svg xmlns="http://www.w3.org/2000/svg" style="display: none;"><symbol id="bi-chat"><path d="M0 0"/></symbol></svg>
        <div class="home">
          <span class="h5"><span class="badge">🎉 Final</span> <a class="badge" href="../core">Standards Track: Core</a></span>
          <h1 class="page-heading">EIP-1559: Fee market change for ETH 1.0 chain <a href="https://example.org"><svg><use xlink:href="#bi-chat"/></svg></a></h1>
          <h3></h3>
          <table class="table preamble"><tbody>
            <tr><th scope="row">Authors</th><td>Vitalik Buterin (<a href="https://github.com/vbuterin">@vbuterin</a>), Eric Conner (<a href="https://github.com/econoar">@econoar</a>)</td></tr>
            <tr><th scope="row">Created</th><td>2019-04-13</td></tr>
            <tr><th scope="row">Requires</th><td><a href="eip-2718">EIP-2718</a></td></tr>
          </tbody></table>
          <div class="toc"><h2>Table of Contents</h2><ul><li>Abstract</li></ul></div>
          <h2 id="abstract"><a href="#abstract" class="anchor-link"></a> Abstract</h2>
          <p>A transaction pricing mechanism that includes a fixed-per-block network fee that is burned.</p>
        </div>
      </div></main>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://eips.ethereum.org/EIPS/eip-1559", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("EIP-1559: Fee market change for ETH 1.0 chain");
    expect(out.article.byline).toBe("Vitalik Buterin, Eric Conner");
    expect(out.article.publishedAt).toBe("2019-04-13T00:00:00.000Z");
    const plain = out.article.materialization.representations.find((r) => r.schema === "selection.text.v1")!.content;
    expect(plain).toContain("Final");
    expect(plain).toContain("Standards Track: Core");
    expect(plain).toContain("EIP-2718");
    expect(plain).not.toContain("@vbuterin");
    expect(plain).not.toContain("Table of Contents");
    const document = readDocument(out.article.materialization.representations);
    const metadata = document.body.find((n) => n.func === "q.metadata");
    expect(metadata?.fields.find((f) => f.key === "status")?.state).toBe("active");
    expect(metadata?.fields.some((f) => f.key === "requires")).toBe(true);
  });

  it("normalizes XMPP XEPs without UNSAFE_LINK_DROPPED losses for xmpp: URIs", () => {
    const html = `<!doctype html><html><head>
      <title>XEP-0384: OMEMO Encryption</title>
      <meta name="DC.Title" content="OMEMO Encryption">
      <meta name="DC.Creator" content="Andreas Straub">
      <meta name="DC.Creator" content="Daniel Gultsch">
      <meta name="DC.Date" content="2026-04-06">
      <meta name="DC.Type" content="XMPP Extension Protocol">
      <meta name="DC.Identifier" content="XEP-0384">
    </head><body>
      <h1>XEP-0384: OMEMO Encryption</h1>
      <div class="docmeta-wrap">
        <dl id="docmeta">
          <dt>Abstract</dt><dd>End-to-end encryption for one-to-one and group chats.</dd>
          <dt>Status</dt><dd><p>Experimental</p><div id="status-notice">WARNING: This Standards-Track document is Experimental.</div></dd>
          <dt>Type</dt><dd>Standards Track</dd>
          <dt>Version</dt><dd>0.9.1 (2026-04-06)</dd>
        </dl>
      </div>
      <nav id="toc"><h2>Table of Contents</h2></nav>
      <h2 id="intro">1. Introduction<a class="anchor-link" href="#intro"><abbr title="Link">¶</abbr></a></h2>
      <p>Contact <a href="xmpp:andy@strb.org">xmpp:andy@strb.org</a> for questions about OMEMO protocol design.</p>
      <dl><dt>IK</dt><dd>Identity key pair.</dd></dl>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://xmpp.org/extensions/xep-0384.html", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("XEP-0384: OMEMO Encryption");
    expect(out.article.byline).toBe("Andreas Straub, Daniel Gultsch");
    expect(out.article.publishedAt).toBe("2026-04-06T00:00:00.000Z");
    const document = readDocument(out.article.materialization.representations);
    const lists = document.body.filter((n) => n.func === "q.metadata" || n.func === "terms");
    expect(lists.map((n) => n.func)).toEqual(["q.metadata", "terms"]);
    expect(document.diagnostics.filter((d) => d.code === "UNSAFE_LINK_DROPPED")).toHaveLength(0);
    const plain = out.article.materialization.representations.find((r) => r.schema === "selection.text.v1")!.content;
    expect(plain).toContain("End-to-end encryption");
    expect(plain).toContain("WARNING: This Standards-Track document is Experimental.");
    expect(plain).toContain("xmpp:andy@strb.org");
    expect(plain).not.toContain("¶");
  });

  it("normalizes Rust RFC mdBook pages with metadata dl and prefixed title", () => {
    const html = `<!doctype html><html><head><title>2094-nll - The Rust RFC Book</title></head><body>
      <div id="mdbook-page-wrapper"><div id="content"><main>
        <ul>
          <li>Feature Name: nll</li>
          <li>Start Date: 2017-08-02</li>
          <li>RFC PR: <a href="https://github.com/rust-lang/rfcs/pull/2094">rust-lang/rfcs#2094</a></li>
          <li>Rust Issue: <a href="https://github.com/rust-lang/rust/issues/43234">rust-lang/rust#43234</a></li>
        </ul>
        <h2 id="summary"><a class="header" href="#summary">Summary</a></h2>
        <p>Extend Rust's borrow system to support non-lexical lifetimes based on the control-flow graph.</p>
      </main></div></div>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://rust-lang.github.io/rfcs/2094-nll.html", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("Rust RFC 2094: nll");
    expect(out.article.publishedAt).toBe("2017-08-02T00:00:00.000Z");
    const document = readDocument(out.article.materialization.representations);
    const metadata = document.body.find((n) => n.func === "q.metadata");
    const links = contentNodes(metadata ? [metadata] : []).filter((n) => n.func === "link");
    expect(links.map((n) => n.dest)).toEqual([
      { kind: "url", url: "https://github.com/rust-lang/rfcs/pull/2094" },
      { kind: "url", url: "https://github.com/rust-lang/rust/issues/43234" },
    ]);
  });
});
