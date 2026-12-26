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

describe("Scholarly preprint, venue & standard adapters", () => {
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
    const metadata = document.body.find((n) => n.func === "q.metadata");
    const field = metadata?.fields.find((f) => f.key === "doi");
    expect(contentNodes(field?.value ?? [])).toContainEqual(expect.objectContaining({
      func: "text", text: "10.18653/v1/N19-1423",
    }));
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
    expect(document.meta.companions).toContainEqual(expect.objectContaining({
      kind: "pdf", dest: { kind: "url", url: "https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.203.pdf" },
    }));
  });
});
