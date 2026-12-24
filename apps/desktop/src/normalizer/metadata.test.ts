import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { creatorsFromByline, extractPage, normalizeDate, normalizeDoi, type ExtractInput } from "./metadata";

const fixture = (name: string) => readFile(join(__dirname, "__fixtures__", "metadata", name), "utf8");
const FETCHED = "2026-09-18T12:00:00.000Z";

describe("extractPage", () => {
  const extractMetadata = (input: ExtractInput) => extractPage(input).meta;

  it("reads Highwire tags first: structured authors, a journal, pages, a normalised DOI and date", async () => {
    const meta = extractMetadata({ html: await fixture("highwire-journal.html"), url: "https://journal.example.test/articles/42", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: { title: "Calibrated abstention | Journal of Retrieval", byline: "Web Team", publishedAt: "2026-05-01T00:00:00.000Z", lang: "en" } });
    expect(meta).toEqual({
      kind: "journalArticle",
      title: "Calibrated Abstention for Long-Context Question Answering",
      creators: [{ role: "author", name: "Mara Lindqvist", given: "Mara", family: "Lindqvist" }, { role: "author", name: "Tomasz Nowak", given: "Tomasz", family: "Nowak" }],
      date: "2026-05-12", publication: "Journal of Retrieval", volume: "12", issue: "3", pages: "201-219",
      doi: "10.1234/jr.2026.0042", issn: "1234-5678", publisher: "Retrieval Press", language: "en",
      abstract: "We study when retrieval helps and propose a calibrated abstention rule.",
      url: "https://journal.example.test/articles/42", accessed: FETCHED,
    });
  });

  it("marks an arXiv abstract page as a preprint with the version-free id, and merges the item's data under the page's", async () => {
    const item = { kind: "preprint" as const, creators: [{ role: "author" as const, name: "Item Author" }], abstract: "Item abstract", publication: "arXiv", extra: "arXiv: 2409.12345 [cs.CL]", date: "2026-09-17T17:59:12.000Z" };
    const meta = extractMetadata({ html: await fixture("arxiv-abs.html"), url: "https://arxiv.org/abs/2409.12345v1", mediaType: "text/html", origin: "feed", fetchedAt: FETCHED, item, fallback: { title: "[2409.12345] Retrieval Without Regret", byline: "Mara Lindqvist, Tomasz Nowak" } });
    expect(meta).toMatchObject({
      kind: "preprint", arxivId: "2409.12345", title: "Retrieval Without Regret: Calibrated Abstention for Long-Context Question Answering",
      creators: [{ name: "Mara Lindqvist", family: "Lindqvist" }, { name: "Tomasz Nowak", family: "Nowak" }],
      date: "2026-09-17", abstract: "Long-context language models answer many questions from the prompt alone, yet they retrieve anyway.",
      publication: "arXiv", extra: "arXiv: 2409.12345 [cs.CL]", language: "en",
    });
    expect(meta.doi).toBeUndefined();
  });

  it("lets the item fill creators and abstract when the page has none, but the page's title and date win", () => {
    const item = { kind: "preprint" as const, creators: [{ role: "author" as const, name: "Mara Lindqvist" }], abstract: "From the feed", arxivId: "2409.12345", publication: "arXiv", title: "Feed title", date: "2026-09-17" };
    const meta = extractMetadata({ html: "<html><head><title>x</title></head></html>", url: "https://arxiv.org/html/2409.12345v1", mediaType: "text/html", origin: "feed", fetchedAt: FETCHED, item, fallback: { title: "Page title", byline: "Posted by someone", publishedAt: "2026-09-18T00:00:00.000Z" } });
    expect(meta).toMatchObject({ kind: "preprint", title: "Page title", date: "2026-09-18T00:00:00.000Z", creators: [{ role: "author", name: "Mara Lindqvist" }], abstract: "From the feed", arxivId: "2409.12345", publication: "arXiv" });
  });

  it("reads JSON-LD inside @graph: a BlogPosting with two authors, its publisher and blog, and no abstract", async () => {
    const meta = extractMetadata({ html: await fixture("jsonld-blog.html"), url: "https://systems.example.test/posts/cache-keys", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: { title: "Cache keys", byline: "Ada Lovelace" } });
    expect(meta).toEqual({
      kind: "blogPost", title: "Cache keys, revisited",
      creators: [{ role: "author", name: "Ada Lovelace", given: "Ada", family: "Lovelace" }, { role: "author", name: "Systems Notes Editors" }],
      date: "2026-09-14T07:30:00.000Z", publisher: "Systems Notes Press", publication: "Systems Notes", language: "en-GB",
      url: "https://systems.example.test/posts/cache-keys", accessed: FETCHED,
    });
  });

  it("reads Medium's SocialMediaPosting JSON-LD, whose date outranks the republication date in article:published_time", () => {
    const jsonLd = JSON.stringify({ "@context": "http://schema.org", "@type": "SocialMediaPosting", headline: "Software 2.0", datePublished: "2017-11-11T22:18:53Z", author: { "@type": "Person", name: "Andrej Karpathy" } });
    const meta = extractMetadata({ html: `<html><head><meta property="article:published_time" content="2021-03-13T18:18:43.264Z"><script type="application/ld+json">${jsonLd}</script></head></html>`, url: "https://karpathy.medium.com/software-2-0-a64152b37c35", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: { title: "Software 2.0" } });
    expect(meta).toMatchObject({ kind: "blogPost", date: "2017-11-11T22:18:53.000Z", creators: [{ role: "author", name: "Andrej Karpathy" }] });
  });

  it("falls back to og:site_name, the plain author tag and <html lang> on a bare page", async () => {
    const meta = extractMetadata({ html: await fixture("bare-page.html"), url: "https://beweise.example.test/p/1", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: { title: "Beweise, die man nicht braucht", byline: "Emmy Noether and Someone Else" } });
    expect(meta).toEqual({
      kind: "webpage", title: "Beweise, die man nicht braucht", creators: [{ role: "author", name: "Emmy Noether" }], publication: "Beweise", language: "de",
      url: "https://beweise.example.test/p/1", accessed: FETCHED,
    });
  });

  it("drops the site's side of a declared title: the side the extractor left out, or og:site_name", () => {
    const titleOf = (head: string, extracted: string) =>
      extractMetadata({ html: `<html><head>${head}</head></html>`, url: "https://docs.example.test/a/b", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: { title: extracted } }).title;
    expect(titleOf('<meta property="og:title" content="Access Foundry Models and Other Language Models Through a Gateway - Azure Architecture Center">', "Access Foundry Models and other language models through a gateway"))
      .toBe("Access Foundry Models and Other Language Models Through a Gateway");
    expect(titleOf('<meta property="og:title" content="Systems Notes | Cache keys">', "Cache keys")).toBe("Cache keys");
    expect(titleOf('<meta property="og:title" content="Cache keys · Systems Notes"><meta property="og:site_name" content="Systems Notes">', "Cache keys, revisited")).toBe("Cache keys");
    // Neither side is the extractor's title nor the site's name, or the extractor kept the whole title: kept as declared.
    expect(titleOf('<meta property="og:title" content="Rust 2024 - What changed">', "Rust 2024 edition notes")).toBe("Rust 2024 - What changed");
    expect(titleOf('<meta property="og:title" content="Rust 2024 - What changed"><meta property="og:site_name" content="What changed">', "Rust 2024 - what changed")).toBe("Rust 2024 - What changed");
  });

  it("builds the layer from the extractor's fallback alone, splitting the byline and inferring the kind from origin and media type", () => {
    const fallback = { title: "Attention is not all you need", byline: "By A. Researcher, B. Author & C. Writer · D. Editor", publishedAt: "2024-05-12T00:00:00.000Z", lang: "en" };
    expect(extractMetadata({ url: "https://file.local/paper.pdf", mediaType: "application/pdf", origin: "file", fetchedAt: FETCHED, fallback })).toEqual({
      kind: "document", title: "Attention is not all you need",
      creators: [{ role: "author", name: "A. Researcher" }, { role: "author", name: "B. Author" }, { role: "author", name: "C. Writer" }, { role: "author", name: "D. Editor" }],
      date: "2024-05-12T00:00:00.000Z", language: "en", url: "https://file.local/paper.pdf", accessed: FETCHED,
    });
    expect(extractMetadata({ url: "quire://artifact/x", mediaType: "text/markdown", origin: "agent", fetchedAt: FETCHED, fallback: { title: "Synthesis" } }).kind).toBe("note");
    expect(extractMetadata({ url: "https://blog.example.test/a", mediaType: "text/html", origin: "feed", fetchedAt: FETCHED, fallback: { title: "A" } }).kind).toBe("blogPost");
    expect(extractMetadata({ url: "https://blog.example.test/a", mediaType: "text/html", origin: "feed", fetchedAt: FETCHED, fallback: { title: "A" }, item: { kind: "newsletter", publication: "Systems Weekly" } })).toMatchObject({ kind: "newsletter", publication: "Systems Weekly" });
    expect(extractMetadata({ url: "https://example.test/", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).toEqual({ kind: "webpage", url: "https://example.test/", accessed: FETCHED });
  });

  it("takes the arXiv id from an arxiv.org URL only, and hands back the canonical link the page declares as written", () => {
    expect(extractMetadata({ url: "https://scholar.example.test/?q=arxiv.org/abs/2409.12345", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).not.toHaveProperty("arxivId");
    expect(extractMetadata({ url: "https://export.arxiv.org/abs/2409.12345v2", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} }).arxivId).toBe("2409.12345");
    const head = '<link rel="stylesheet" href="/a.css"><link rel="Canonical" href=" /post?utm_source=x "><link rel="canonical" href="/second">';
    expect(extractPage({ html: head, url: "https://example.test/post/amp", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} }).canonical).toBe("/post?utm_source=x");
    expect(extractPage({ html: "<title>x</title>", url: "https://example.test/post", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).not.toHaveProperty("canonical");
  });

  it("reads RFC Editor head metadata as a report with series, DOI, ISSN, publisher, abstract and authors", () => {
    const html = `<html><head>
      <title>RFC 9458: Oblivious HTTP</title>
      <meta name="author" content="Martin Thomson">
      <meta name="author" content="Christopher A. Wood">
      <meta name="description" content="This document describes Oblivious HTTP.">
      <meta name="generator" content="xml2rfc 3.19.1">
      <meta name="rfc.number" content="9458">
      <link href="https://dx.doi.org/10.17487/rfc9458" rel="alternate">
      <link href="urn:issn:2070-1721" rel="alternate">
    </head></html>`;
    const meta = extractMetadata({
      html,
      url: "https://www.rfc-editor.org/rfc/rfc9458.html",
      mediaType: "text/html",
      origin: "web",
      fetchedAt: FETCHED,
      fallback: { title: "RFC 9458: Oblivious HTTP", publishedAt: "2024-01-01T00:00:00.000Z" },
    });
    expect(meta).toMatchObject({
      kind: "report",
      title: "RFC 9458: Oblivious HTTP",
      series: "RFC 9458",
      publisher: "RFC Editor",
      doi: "10.17487/rfc9458",
      issn: "2070-1721",
      abstract: "This document describes Oblivious HTTP.",
      creators: [
        { role: "author", name: "Martin Thomson" },
        { role: "author", name: "Christopher A. Wood" },
      ],
      date: "2024-01-01T00:00:00.000Z",
    });
  });

  it("reads Bikeshed and Ecmarkup spec metadata as reports", () => {
    const bikeshedHtml = `<!doctype html><html><head>
      <title>CSS Cascading and Inheritance Module Level 5</title>
      <meta name="generator" content="Bikeshed version b7db7e507">
      <meta property="og:url" content="https://drafts.csswg.org/css-cascade-5/">
    </head><body class="h-entry">
      <div class="head"><dl>
        <dt>Editors:</dt>
        <dd class="editor"><a class="p-name">Elika J. Etemad</a></dd>
        <dd class="editor"><a class="p-name">Tab Atkins Jr.</a></dd>
      </dl></div>
      <div class="p-summary">Abstract Describes CSS cascading and inheritance rules.</div>
    </body></html>`;
    const bs = extractMetadata({
      html: bikeshedHtml,
      url: "https://drafts.csswg.org/css-cascade-5/",
      mediaType: "text/html",
      origin: "web",
      fetchedAt: FETCHED,
      fallback: { title: "CSS Cascading and Inheritance Module Level 5" },
    });
    expect(bs).toMatchObject({
      kind: "report",
      publisher: "W3C",
      abstract: "Describes CSS cascading and inheritance rules.",
      creators: [
        { role: "author", name: "Elika J. Etemad" },
        { role: "author", name: "Tab Atkins Jr." },
      ],
    });

    const ecmarkupHtml = `<!doctype html><html><head><title>ECMA</title></head><body>
      <div id="spec-container"><h1 class="title">Iterator Helpers</h1><emu-clause id="s1"><h1>1 Scope</h1></emu-clause></div>
    </body></html>`;
    const ec = extractMetadata({
      html: ecmarkupHtml,
      url: "https://tc39.es/proposal-iterator-helpers/",
      mediaType: "text/html",
      origin: "web",
      fetchedAt: FETCHED,
      fallback: { title: "Stage 3 Draft / October 8, 2024" },
    });
    expect(ec).toMatchObject({
      kind: "report",
      title: "Iterator Helpers",
      publisher: "Ecma International",
      series: "TC39 / ECMA-262",
    });
  });

  it("extracts IACR ePrint as preprint, ACL Anthology abstract, and NIST dcterms fields", () => {
    const iacrHtml = `<html><head>
      <meta name="citation_title" content="LegRoast">
      <meta name="citation_author" content="Ward Beullens">
      <meta name="citation_journal_title" content="Cryptology ePrint Archive">
      <meta property="og:url" content="https://eprint.iacr.org/2020/128">
      <meta property="og:description" content="Post-quantum signatures from the Legendre PRF.">
    </head></html>`;
    const iacr = extractMetadata({
      html: iacrHtml,
      url: "https://eprint.iacr.org/2020/128",
      mediaType: "text/html",
      origin: "web",
      fetchedAt: FETCHED,
      fallback: { title: "What a lovely hat" },
    });
    expect(iacr).toMatchObject({
      kind: "preprint",
      title: "LegRoast",
      series: "IACR ePrint 2020/128",
      publication: "IACR Cryptology ePrint Archive",
      abstract: "Post-quantum signatures from the Legendre PRF.",
    });

    const aclHtml = `<html><head>
      <meta name="citation_title" content="BERT">
      <meta name="citation_conference_title" content="NAACL 2019">
      <meta name="citation_doi" content="10.18653/v1/N19-1423">
    </head><body><div class="acl-abstract"><h5 class="card-title">Abstract</h5><p>We introduce BERT.</p></div></body></html>`;
    const acl = extractMetadata({
      html: aclHtml,
      url: "https://aclanthology.org/N19-1423/",
      mediaType: "text/html",
      origin: "web",
      fetchedAt: FETCHED,
      fallback: { title: "BERT" },
    });
    expect(acl).toMatchObject({
      kind: "conferencePaper",
      doi: "10.18653/v1/n19-1423",
      abstract: "We introduce BERT.",
    });

    const nistHtml = `<html><head>
      <meta name="citation_title" content="ML-KEM Standard">
      <meta name="citation_technical_report_number" content="FIPS 203">
      <meta name="dcterms.creator" content="Author: NIST">
      <meta name="dcterms.date.created" content="2024-08-13">
      <meta name="dcterms.description" content="Specifies ML-KEM.">
    </head></html>`;
    const nist = extractMetadata({
      html: nistHtml,
      url: "https://csrc.nist.gov/pubs/fips/203/final",
      mediaType: "text/html",
      origin: "web",
      fetchedAt: FETCHED,
      fallback: { title: "ML-KEM Standard" },
    });
    expect(nist).toMatchObject({
      kind: "report",
      series: "FIPS 203",
      abstract: "Specifies ML-KEM.",
      date: "2024-08-13",
      creators: [{ role: "author", name: "NIST" }],
    });
  });

  it("extracts PEP, EIP, XEP, and Rust RFC metadata as reports with clean authors", () => {
    const pepHtml = `<html><head><link rel="canonical" href="https://peps.python.org/pep-0484/"></head><body>
      <section id="pep-content">
        <h1 class="page-title">PEP 484 – Type Hints</h1>
        <dl class="rfc2822">
          <dt>Author:</dt><dd>Guido van Rossum &lt;guido at python.org&gt;, Łukasz Langa &lt;lukasz at python.org&gt;</dd>
          <dt>Created:</dt><dd>29-Sep-2014</dd>
        </dl>
        <section id="abstract"><p>Standard vocabulary for static typing.</p></section>
      </section>
    </body></html>`;
    expect(extractMetadata({ html: pepHtml, url: "https://peps.python.org/pep-0484/", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).toMatchObject({
      kind: "report",
      title: "PEP 484 – Type Hints",
      series: "PEP 484",
      publisher: "Python Software Foundation",
      date: "2014-09-29",
      creators: [{ role: "author", name: "Guido van Rossum" }, { role: "author", name: "Łukasz Langa" }],
      abstract: "Standard vocabulary for static typing.",
    });

    const eipHtml = `<html><head><link rel="canonical" href="https://eips.ethereum.org/EIPS/eip-1559"></head><body>
      <main><h1 class="page-heading">EIP-1559: Fee market change</h1>
        <table class="table table-borderless preamble"><tbody>
          <tr><th>Authors</th><td>Vitalik Buterin (@vbuterin), Eric Conner (@econoar)</td></tr>
          <tr><th>Created</th><td>2019-04-13</td></tr>
        </tbody></table>
        <h2 id="abstract">Abstract</h2><p>Includes a burned base fee.</p>
      </main>
    </body></html>`;
    expect(extractMetadata({ html: eipHtml, url: "https://eips.ethereum.org/EIPS/eip-1559", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).toMatchObject({
      kind: "report",
      title: "EIP-1559: Fee market change",
      series: "EIP-1559",
      publisher: "Ethereum Foundation",
      date: "2019-04-13",
      creators: [{ role: "author", name: "Vitalik Buterin" }, { role: "author", name: "Eric Conner" }],
      abstract: "Includes a burned base fee.",
    });

    const xepHtml = `<html><head>
      <title>XEP-0384: OMEMO Encryption</title>
      <meta name="title" content="XEP-0384: OMEMO Encryption">
      <meta name="DC.Title" content="OMEMO Encryption">
      <meta name="DC.Creator" content="Andreas Straub">
      <meta name="DC.Date" content="2026-04-06">
      <meta name="DC.Type" content="XMPP Extension Protocol">
      <meta name="DC.Identifier" content="XEP-0384">
      <meta name="DC.Description" content="End-to-end encryption.">
    </head></html>`;
    expect(extractMetadata({ html: xepHtml, url: "https://xmpp.org/extensions/xep-0384.html", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).toMatchObject({
      kind: "report",
      title: "XEP-0384: OMEMO Encryption",
      series: "XEP-0384",
      publisher: "XMPP Standards Foundation",
      date: "2026-04-06",
      creators: [{ role: "author", name: "Andreas Straub" }],
      abstract: "End-to-end encryption.",
    });

    const rustHtml = `<html><head><title>2094-nll - The Rust RFC Book</title></head><body>
      <main><ul><li>Feature Name: nll</li><li>Start Date: 2017-08-02</li></ul>
      <h2 id="summary">Summary</h2><p>Non-lexical lifetimes.</p></main>
    </body></html>`;
    expect(extractMetadata({ html: rustHtml, url: "https://rust-lang.github.io/rfcs/2094-nll.html", mediaType: "text/html", origin: "web", fetchedAt: FETCHED, fallback: {} })).toMatchObject({
      kind: "report",
      title: "Rust RFC 2094: nll",
      series: "Rust RFC 2094",
      publisher: "The Rust Project",
      date: "2017-08-02",
      abstract: "Non-lexical lifetimes.",
    });
  });
});

describe("helpers", () => {
  it("normalises dates to ISO, keeping partial ones partial", () => {
    expect(normalizeDate("2024/5/2")).toBe("2024-05-02");
    expect(normalizeDate("2024-05")).toBe("2024-05");
    expect(normalizeDate("2024")).toBe("2024");
    expect(normalizeDate("2024-05-12T10:00:00+02:00")).toBe("2024-05-12T08:00:00.000Z");
    expect(normalizeDate("May 12, 2024")).toMatch(/^2024-05-12/);
    expect(normalizeDate("yesterday")).toBeUndefined();
    expect(normalizeDate("  ")).toBeUndefined();
  });

  it("normalises DOIs and rejects what is not one", () => {
    expect(normalizeDoi("https://doi.org/10.1234/ABC.1")).toBe("10.1234/abc.1");
    expect(normalizeDoi("doi:10.1234/abc")).toBe("10.1234/abc");
    expect(normalizeDoi("not a doi")).toBeUndefined();
  });

  it("splits the byline into authors", () => {
    expect(creatorsFromByline("by Ada Lovelace and Charles Babbage")).toEqual([{ role: "author", name: "Ada Lovelace" }, { role: "author", name: "Charles Babbage" }]);
  });
});
