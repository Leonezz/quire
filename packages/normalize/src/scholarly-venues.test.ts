import { describe, expect, it } from "vitest";
import { compileReaderPlan, validateReaderPlan, validateReaderProjection, type ContentDocument } from "@read/content";
import { normalizeWebArticle } from "./article";
import { contentNodes, readDocument } from "./content-test";

function htmlCapture(url: string, html: string) {
  return {
    baseLocator: url,
    bytes: new TextEncoder().encode(html),
    mediaType: "text/html",
  };
}

function normalized(url: string, html: string) {
  const out = normalizeWebArticle(htmlCapture(url, html));
  if (!out.ok) throw new Error(JSON.stringify(out.problems));
  return readDocument(out.article.materialization.representations);
}

function expectPdf(document: ContentDocument, url: string) {
  expect(document.meta.companions).toEqual([{ kind: "pdf", name: "Read PDF", dest: { kind: "url", url } }]);
  const evidence = document.assessments.find((a) => a.node === document.meta.id && a.field === "companions")?.evidence;
  expect(document.provenance).toContainEqual(expect.objectContaining({
    id: evidence?.[0], source: "capture", targets: [document.meta.id], loc: expect.objectContaining({ kind: "dom" }),
  }));
  expect(contentNodes(document.body).some((n) => n.func === "link" && n.dest.kind === "url" && n.dest.url === url)).toBe(false);
  for (const policy of ["focus", "full"] as const) {
    const { plan, projection, bindings } = compileReaderPlan(document, { policy });
    expect(validateReaderPlan(plan)).toEqual([]);
    expect(validateReaderProjection(document, plan, projection, bindings)).toEqual([]);
    const commands = plan.actions.filter((a) => bindings[a.binding]?.type === "companion");
    expect(commands).toHaveLength(1);
    expect(bindings[commands[0]!.binding]).toEqual({ type: "companion", entry: 0 });
    expect(plan.ops.filter((op) => op.op === "control" && op.action === commands[0]!.id)).toHaveLength(1);
  }
}

const summary = "We describe the design and implementation of a configurable reading environment for long-form publications.";

describe("Scholarly preprint, venue & standard adapters", () => {
  it("uses arXiv's declared versioned PDF once, preserving citations inside the abstract", () => {
    const document = normalized("https://arxiv.org/abs/2501.01234v2", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      <meta name="citation_pdf_url" content="/pdf/2501.01234v2.pdf">
      </head><body><div id="abs">
      <a class="mobile-submission-download" href="/pdf/2501.01234v2">View PDF</a>
      <blockquote class="abstract">${summary} Compare <a href="/pdf/2001.10000">another study</a>.</blockquote>
      </div></body></html>`);
    expect(document.meta).toMatchObject({ extent: "abstract", workKind: "preprint" });
    expect(document.sources[0]?.coverage).toBe("full");
    expectPdf(document, "https://arxiv.org/pdf/2501.01234v2.pdf");
    expect(contentNodes(document.body)).toContainEqual(expect.objectContaining({
      func: "link", dest: { kind: "url", url: "https://arxiv.org/pdf/2001.10000" },
    }));
  });

  it.each(["", "https://elsewhere.example/pdf/2501.01234v2", "https://reader@arxiv.org/pdf/2501.01234v2",
    "/pdf/2501.01234v1", "/pdf/2501.12345", "javascript:alert(1)"])("does not invent a PDF for an absent or mismatched arXiv declaration (%s)", (pdf) => {
    const doc = normalized("https://arxiv.org/abs/2501.01234v2", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      ${pdf ? `<meta name="citation_pdf_url" content="${pdf}">` : ""}
      </head><body><div id="abs"><blockquote class="abstract">${summary}</blockquote></div></body></html>`);
    expect(doc.meta).toMatchObject({ extent: "abstract", workKind: "preprint" });
    expect(doc.meta.companions).toBeUndefined();
  });

  it("keeps a declared version on an unversioned arXiv record after the HTML cleanup pass", () => {
    const doc = normalized("https://arxiv.org/abs/hep-th/9901001", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      </head><body><div id="abs"><div class="full-text"><a href="/pdf/hep-th/9901001v3">View PDF</a>
        <a href="/html/hep-th/9901001v3">Full text</a></div>
      <blockquote class="abstract"><font>${summary}</font></blockquote><p>Publisher information</p>
      </div></body></html>`);
    expectPdf(doc, "https://arxiv.org/pdf/hep-th/9901001v3");
    expect(contentNodes(doc.body)).toContainEqual(expect.objectContaining({
      func: "link", dest: { kind: "url", url: "https://arxiv.org/html/hep-th/9901001v3" },
    }));
  });

  it("consumes only plain duplicates of the selected arXiv revision, preserving annotations and other revisions", () => {
    const doc = normalized("https://arxiv.org/abs/2501.01234", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      <meta name="citation_pdf_url" content="/pdf/2501.01234v2.pdf">
      </head><body><div id="abs"><div class="full-text">
        <a href="/pdf/2501.01234v1">PDF</a>
        <a href="/pdf/2501.01234v2">View PDF</a>
        <a href="/pdf/2501.01234v2.pdf">Download</a>
        <a href="/pdf/2501.01234v2.pdf">PDF with author notes</a>
        <a href="/pdf/2501.01234v2.pdf"><em>PDF</em></a>
        <a href="/pdf/2501.01234v2.pdf#page=5">PDF</a>
      </div><blockquote class="abstract">${summary}</blockquote></div></body></html>`);
    const url = "https://arxiv.org/pdf/2501.01234v2.pdf";
    expect(doc.meta.companions).toEqual([{ kind: "pdf", name: "Read PDF", dest: { kind: "url", url } }]);
    expect(contentNodes(doc.body).filter((n) => n.func === "link")).toMatchObject([
      { name: "PDF", dest: { url: "https://arxiv.org/pdf/2501.01234v1" } },
      { name: "PDF with author notes", dest: { url } },
      { name: "PDF", dest: { url }, body: [{ func: "emph" }] },
      { name: "PDF", dest: { url: url + "#page=5" } },
    ]);
  });

  it.each([
    ["https://aclanthology.org/N19-1423/", "/N19-1423.pdf", "PDF",
      `<section id="main"><div class="acl-abstract"><p>${summary}</p></div>`, "</section>"],
    ["https://eprint.iacr.org/2020/128", "/2020/128.pdf", "Available format(s)",
      `<main><h5>Abstract</h5><p>${summary}</p><div id="metadata">`, "</div></main>"],
  ])("keeps other files and annotated links in mixed publication metadata on %s", (source, pdf, term, start, end) => {
    const doc = normalized(source, `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      <meta name="citation_pdf_url" content="${pdf}">
      </head><body>${start}<dl>
        <dt class="acl-button-row">${term}</dt>
        <dd class="acl-button-row"><a href="${pdf}">PDF</a> <a href="/data.zip">Source data</a></dd>
        <dd><a href="/supplement.pdf">Supplement</a></dd>
        <dt>PDF notes</dt><dd><a href="${pdf}">Annotated <em>edition</em></a></dd>
        <dt>PDF</dt><dd><a href="/unrelated.pdf">PDF</a></dd>
      </dl>${end}</body></html>`);
    const url = new URL(pdf, source).href;
    expect(doc.meta.companions).toEqual([{ kind: "pdf", name: "Read PDF", dest: { kind: "url", url } }]);
    expect(contentNodes(doc.body).filter((n) => n.func === "link")).toMatchObject([
      { name: "Source data", dest: { url: new URL("/data.zip", source).href } },
      { name: "Supplement", dest: { url: new URL("/supplement.pdf", source).href } },
      { name: "Annotated edition", dest: { url } },
      { name: "PDF", dest: { url: new URL("/unrelated.pdf", source).href } },
    ]);
  });

  it("defeats IACR ePrint honeypot h1 and extracts abstract and metadata dl", () => {
    const html = `<!doctype html><html><head>
      <meta name="citation_title" content="LegRoast: Efficient post-quantum signatures from the Legendre PRF">
      <meta name="citation_author" content="Ward Beullens">
      <meta name="citation_author" content="Cyprien Delpech de Saint Guilhem">
      <meta name="citation_journal_title" content="Cryptology ePrint Archive">
      <meta property="article:published_time" content="2020-02-06T14:51:01+00:00">
    </head><body>
      <h1>What a lovely hat</h1>
      <h4>Is it made out of tin foil?</h4>
      <main>
        <h4>Paper 2020/128</h4>
        <h3><a href="/2020/128.pdf">LegRoast: Efficient post-quantum signatures from the Legendre PRF</a></h3>
        <h5>Abstract</h5>
        <p>We introduce an efficient post-quantum signature scheme relying on the Legendre PRF.\n\nSecond paragraph with $O(n)$ security.</p>
        <div id="metadata"><dl>
          <dt>Available format(s)</dt><dd><a href="/2020/128.pdf">PDF</a></dd>
          <dt>Category</dt><dd>Public-key cryptography</dd>
        </dl></div>
      </main>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://eprint.iacr.org/2020/128", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("LegRoast: Efficient post-quantum signatures from the Legendre PRF");
    expect(out.article.title).not.toContain("lovely hat");
    expect(out.article.byline).toBe("Ward Beullens, Cyprien Delpech de Saint Guilhem");
    expect(out.article.publishedAt).toBe("2020-02-06T00:00:00.000Z");
    const plain = out.article.materialization.representations.find((r) => r.schema === "selection.text.v1")!.content;
    expect(plain).toContain("IACR ePrint 2020/128");
    expect(plain).toContain("Public-key cryptography");
    expect(plain).not.toContain("Available format");
    expect(plain).not.toContain("Paper Details");
    const document = readDocument(out.article.materialization.representations);
    expect(document.meta).toMatchObject({ workKind: "paper", extent: "abstract" });
    expectPdf(document, "https://eprint.iacr.org/2020/128.pdf");
    const metadata = document.body.find((n) => n.func === "q.metadata");
    const field = metadata?.fields.find((f) => f.key === "identifier");
    expect(contentNodes(field?.value ?? [])).toContainEqual(expect.objectContaining({
      func: "text", text: "IACR ePrint 2020/128",
    }));
  });

  it("extracts ACL Anthology abstract and clean publication details dl", () => {
    const html = `<!doctype html><html><head>
      <meta name="citation_title" content="BERT: Pre-training of Deep Bidirectional Transformers">
      <meta name="citation_author" content="Jacob Devlin">
      <meta name="citation_publication_date" content="2019/6">
      <meta name="citation_pdf_url" content="https://aclanthology.org/N19-1423.pdf">
    </head><body>
      <section id="main">
        <div class="acl-abstract"><h5 class="card-title">Abstract</h5><p>We introduce BERT, a bidirectional transformer language representation model for NLP tasks.</p></div>
        <dl>
          <dt>Anthology ID:</dt><dd>N19-1423</dd>
          <dt>DOI:</dt><dd>10.18653/v1/N19-1423</dd>
          <dt class="acl-button-row">Bibkey:</dt><dd class="acl-button-row"><button>Copy</button></dd>
        </dl>
      </section>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://aclanthology.org/N19-1423/", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("BERT: Pre-training of Deep Bidirectional Transformers");
    expect(out.article.publishedAt).toBe("2019-06-01T00:00:00.000Z");
    const plain = out.article.materialization.representations.find((r) => r.schema === "selection.text.v1")!.content;
    expect(plain).toContain("bidirectional transformer");
    expect(plain).toContain("N19-1423");
    expect(plain).not.toContain("Bibkey");
    expect(plain).not.toContain("Publication Details");
    const document = readDocument(out.article.materialization.representations);
    expect(document.meta).toMatchObject({ workKind: "paper", extent: "abstract" });
    expectPdf(document, "https://aclanthology.org/N19-1423.pdf");
    expect(document.assessments).toContainEqual(expect.objectContaining({ field: "companions", by: "html.citation-pdf-url" }));
    const metadata = document.body.find((n) => n.func === "q.metadata");
    const field = metadata?.fields.find((f) => f.key === "doi");
    expect(contentNodes(field?.value ?? [])).toContainEqual(expect.objectContaining({
      func: "text", text: "10.18653/v1/N19-1423",
    }));
  });

  it("keeps a matching ACL download when the citation tag points at another paper", () => {
    const doc = normalized("https://aclanthology.org/2024.acl-long.14/", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      <meta name="citation_pdf_url" content="/2024.acl-long.15.pdf">
      </head><body><section id="main"><div class="acl-abstract"><p>${summary}</p></div>
      <dl><dt>PDF:</dt><dd><a href="/2024.acl-long.14.pdf">Download</a></dd></dl></section></body></html>`);
    expectPdf(doc, "https://aclanthology.org/2024.acl-long.14.pdf");
    expect(doc.body.some((block) => block.func === "q.metadata")).toBe(false);
  });

  it("keeps an ACL abstract with no trustworthy PDF", () => {
    const doc = normalized("https://aclanthology.org/N19-1423/", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      <meta name="citation_pdf_url" content="//elsewhere.example/N19-1423.pdf">
      </head><body><section id="main"><div class="acl-abstract"><p>${summary}</p></div>
      <dl><dt>PDF</dt><dd><a href="//elsewhere.example/N19-1423.pdf">Repository copy</a></dd></dl></section></body></html>`);
    expect(doc.meta).toMatchObject({ extent: "abstract", workKind: "paper" });
    expect(doc.meta.companions).toBeUndefined();
    expect(contentNodes(doc.body)).toContainEqual(expect.objectContaining({
      func: "link", name: "Repository copy", dest: { kind: "url", url: "https://elsewhere.example/N19-1423.pdf" },
    }));
  });

  it("keeps full content when an ACL page only declares citation metadata", () => {
    const doc = normalized("https://aclanthology.org/N19-1423/", `<!doctype html><html><head>
      <meta name="citation_title" content="Reading environments">
      <meta name="citation_pdf_url" content="/N19-1423.pdf">
      </head><body><section id="main"><article><h1>Reading environments</h1><p>${summary}</p>
      <h2>Results</h2><p>${summary}</p></article><dl><dt>Year</dt><dd>2024</dd></dl></section></body></html>`);
    expect(doc.meta.extent).not.toBe("abstract");
    expect(doc.meta.companions).toBeUndefined();
    expect(contentNodes(doc.body)).toContainEqual(expect.objectContaining({ func: "text", text: "Results" }));
  });

  it("extracts NIST CSRC publication without .gov banner noise", () => {
    const html = `<!doctype html><html><head>
      <meta name="citation_title" content="Module-Lattice-Based Key-Encapsulation Mechanism Standard">
      <meta name="citation_author" content="National Institute of Standards and Technology">
      <meta name="citation_publication_date" content="2024/08/13">
      <meta name="citation_technical_report_number" content="Federal Information Processing Standard (FIPS) 203">
      <meta name="citation_doi" content="https://doi.org/10.6028/NIST.FIPS.203">
    </head><body>
      <div class="usa-banner">Official websites use .gov</div>
      <div id="pub-detail-abstract-all"><p>This standard specifies a post-quantum key-encapsulation mechanism called ML-KEM based on Module-LWE.</p></div>
      <a id="pub-local-download-link" href="https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf">Download URL</a>
    </body></html>`;
    const out = normalizeWebArticle(htmlCapture("https://csrc.nist.gov/pubs/fips/203/final", html));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.article.title).toBe("FIPS 203: Module-Lattice-Based Key-Encapsulation Mechanism Standard");
    expect(out.article.publishedAt).toBe("2024-08-13T00:00:00.000Z");
    const plain = out.article.materialization.representations.find((r) => r.schema === "selection.text.v1")!.content;
    expect(plain).not.toContain("Official websites use .gov");
    expect(plain).toContain("ML-KEM");
    expect(plain).toContain("10.6028/NIST.FIPS.203");
    expect(plain).not.toContain("Publication Details");
    const document = readDocument(out.article.materialization.representations);
    expect(document.meta).toMatchObject({ workKind: "report", extent: "abstract" });
    const metadata = document.body.find((n) => n.func === "q.metadata");
    const field = metadata?.fields.find((f) => f.key === "doi");
    expect(contentNodes(field?.value ?? [])).toContainEqual(expect.objectContaining({
      func: "text", text: "https://doi.org/10.6028/NIST.FIPS.203",
    }));
    expectPdf(document, "https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf");
  });
});
