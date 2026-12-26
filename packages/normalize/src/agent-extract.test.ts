import { describe, expect, it } from "vitest";
import { DOCUMENT_SCHEMA, type ContentDocument } from "@read/content";

import { summarizeContent } from "./agent-extract/report";
import {
  applyAgentExtractionSpec,
  decodeCaptureBytesToHtml,
  inspectCapturedHtml,
  isSpecificDomainRecipe,
  testAgentExtractionSpec,
} from "./agent-extract";
import { normalizeArticleCapture } from "./article";
import { normalizeEmail } from "./email";
import { sha256Identity } from "./representations";

const BUDGET = {
  maxBytes: 8 * 1024 * 1024,
  maxDepth: 120,
  maxNodes: 100_000,
  maxOutputBytes: 8 * 1024 * 1024,
};

function encode(html: string): Uint8Array {
  return new TextEncoder().encode(html);
}

describe("Agent Extraction Layer (@read/normalize)", () => {
  it("reports explicit resource and figure semantics, including partial table and code loss", () => {
    const doc: ContentDocument = {
      schema: DOCUMENT_SCHEMA, documentId: "lecture", revision: "rev1", profiles: ["transcript"],
      meta: { id: "meta", extent: "full", primaryMedia: "stream" },
      sources: [{ id: "capture", kind: "transcript", coverage: "full", retention: "stored" }],
      body: [
        { id: "frame", func: "figure", kind: "keyframe", body: [
          { id: "paragraph", func: "par", body: [
            { id: "image", func: "image", role: "keyframe", source: "still", alt: "Board" },
          ] },
        ] },
        { id: "paragraph2", func: "par", body: [
          { id: "icon", func: "image", role: "icon", source: "still", sourceBox: { maxWidthPx: 20 } },
        ] },
        { id: "table", func: "table", rows: 1, columns: 1, headRows: 0, footRows: 0, cells: [
          { id: "cell", func: "table.cell", x: 0, y: 0, rowspan: 1, colspan: 1, header: false,
            body: [{ id: "code", func: "raw", block: true, text: "let pin = 2;" }] },
        ] },
      ],
      resources: [
        { id: "stream", kind: "video", durationMs: 20_000, variants: [
          { id: "video", mime: "video/mp4", locator: { kind: "remote", url: "https://lecture.example/board.mp4" } },
        ] },
        { id: "still", kind: "image", variants: [
          { id: "png", mime: "image/png", widthPx: 320, heightPx: 180,
            locator: { kind: "figure", url: "quire-figure://0123456789abcdef/1.png" } },
        ] },
      ],
      relations: [{ kind: "depictsAt", from: "frame", media: "stream", atMs: 12_345 }],
      assessments: [], provenance: [], diagnostics: [],
    };
    const meta = { origin: "agent_blocks", reusableForDomain: false, title: "Lecture", rawPreCount: 2, rawDataTableCount: 2 } as const;
    const reportFor = (document: ContentDocument) => {
      const content = JSON.stringify(document);
      return summarizeContent([{ schema: DOCUMENT_SCHEMA, purpose: "reader", content, contentIdentity: sha256Identity(content) }], meta);
    };
    const result = reportFor(doc);
    expect(result.ok).toBe(true);
    expect(result.counts).toMatchObject({ codeBlocks: 1, tables: 1, figures: 1, images: 2 });
    expect(result.mediaOutline[0]).toMatchObject({
      role: "keyframe", locator: "figure", resourceId: "still", figureId: "frame",
      depictsAt: { media: "stream", atMs: 12_345 }, width: 320, height: 180,
    });
    expect(result.mediaOutline[1]).toMatchObject({ role: "icon", resourceId: "still", maxDisplayWidth: 20 });
    expect(result.mediaOutline[1]).not.toHaveProperty("figureId");
    expect(result.diagnostics.map((d) => d.code)).toEqual(expect.arrayContaining(["DATA_TABLES_DROPPED", "CODE_BLOCKS_DROPPED"]));
    const inline = structuredClone(doc);
    const data = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    inline.resources[1]!.variants.unshift({
      id: "inline", mime: "image/gif", widthPx: 1, heightPx: 1, locator: { kind: "inline", data },
    });
    const withInline = reportFor(inline);
    expect(withInline.mediaOutline[0]).toMatchObject({ locator: "inline", width: 1, height: 1 });
    expect(withInline.mediaOutline[0]).not.toHaveProperty("url");
    expect(JSON.stringify(withInline)).not.toContain(data);
    expect(summarizeContent([], meta).ok).toBe(false);
    expect(reportFor({ ...doc, body: [], relations: [] }).ok).toBe(false);
    expect(reportFor({ ...doc, resources: [] }).ok).toBe(false);
  });

  it("decodes smart punctuation and the euro sign under a Windows-1252 alias", () => {
    const head = '<meta charset="iso-8859-1">';
    const bytes = Uint8Array.of(...encode(head), 0x93, 0x80, 0x94, 0x97, 0xe9);
    expect(decodeCaptureBytesToHtml(bytes)).toBe(`${head}“€”—é`);
  });

  it("builds a compact DOM skeleton, block index, and hydration script summary", () => {
    const nextData = JSON.stringify({
      props: {
        pageProps: {
          post: {
            bodyHtml: `<p>${"Hydrated client-rendered article paragraph with detailed technical content. ".repeat(8)}</p>`,
          },
        },
      },
    });
    const html = `<!doctype html>
      <html>
        <head>
          <title>Speculative Decoding Deep Dive | Indie Lab</title>
          <meta property="og:title" content="Speculative Decoding Deep Dive" />
          <meta name="generator" content="Astro v4.12" />
        </head>
        <body>
          <header class="top-nav"><a href="/">Home</a> <a href="/archive">Archive</a></header>
          <main id="main-shell">
            <div class="essay-container">
              <h1>Speculative Decoding Deep Dive</h1>
              <p>First paragraph introducing memory-bandwidth limits in autoregressive decoding.</p>
              <p>Second paragraph explaining the draft-and-verify acceptance criterion.</p>
              <p>Third paragraph showing why exact distribution preservation holds.</p>
              <p>Fourth paragraph comparing eagle-style draft heads in production.</p>
              <pre><code class="language-rust">fn accept(p: f32, q: f32) -> f32 { (p / q).min(1.0) }</code></pre>
            </div>
            <section id="comments"><p>Reader comment 1</p><p>Reader comment 2</p></section>
          </main>
          <script id="__NEXT_DATA__" type="application/json">${nextData}</script>
        </body>
      </html>`;

    const inspected = inspectCapturedHtml({
      bytes: encode(html),
      url: "https://indielab.example.com/posts/speculative-decoding",
    });

    expect(inspected.head.ogTitle).toBe("Speculative Decoding Deep Dive");
    expect(inspected.head.generator).toBe("Astro v4.12");
    expect(inspected.domSkeleton).toContain("div.essay-container");
    expect(inspected.domSkeleton).toContain("p×4");
    expect(inspected.blockCount).toBeGreaterThanOrEqual(7);
    expect(inspected.scriptPayloads).toHaveLength(1);
    expect(inspected.scriptPayloads[0]?.id).toBe("__NEXT_DATA__");
    expect(inspected.scriptPayloads[0]?.richTextPaths[0]?.path).toBe("props.pageProps.post.bodyHtml");
  });

  it("executes Mode A (SerializableExtractionRecipe) into Single IR and feeds learnedRecipes on subsequent pages", () => {
    const page1 = `<!doctype html>
      <html>
        <head><title>Post 1</title></head>
        <body>
          <nav><a href="/">Menu</a></nav>
          <div class="custom-essay-wrap">
            <div class="hero-box"><p class="dek">Why custom schedulers beat work-stealing on NUMA.</p></div>
            <div class="essay-prose">
              <p>Modern multi-socket servers pay a steep coherence penalty when tasks bounce across sockets.</p>
              <aside class="key-insight"><span class="box-title">Core Principle</span><p>Pin queues to LLC shards first.</p></aside>
              <p>In our benchmarks, tail latency dropped by 43% without sacrificing throughput.<span class="inline-fn">Measured on dual EPYC Genoa nodes.</span></p>
              <div class="author-promo">Buy my systems programming course!</div>
            </div>
          </div>
          <div class="comment-stream">User comments that would normally pollute generic extractors.</div>
        </body>
      </html>`;

    const outcome = applyAgentExtractionSpec({
      bytes: encode(page1),
      url: "https://systems.example.dev/numa-schedulers",
      budget: BUDGET,
      spec: {
        mode: "recipe",
        key: "systems-example-dev",
        rootSelectors: [".custom-essay-wrap .essay-prose"],
        leadSelectors: {
          subtitle: [".custom-essay-wrap .dek"],
        },
        removeSelectors: [".author-promo"],
        transforms: [
          { op: "to_callout", selector: "aside.key-insight", kind: "tip", titleSelector: ".box-title" },
          { op: "to_footnotes", inlineSelector: "span.inline-fn" },
        ],
      },
    });

    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.origin).toBe("agent_recipe");
    expect(outcome.reusableForDomain).toBe(true);
    expect(outcome.recipeToSave).toBeDefined();
    expect(outcome.report.counts?.callouts).toBe(1);
    expect(outcome.report.counts?.footnotes).toBe(1);

    const gfm = outcome.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("*Why custom schedulers beat work-stealing on NUMA.*");
    expect(gfm).toContain("> [!TIP]");
    expect(gfm).toContain("Measured on dual EPYC Genoa nodes.");
    expect(gfm).not.toContain("Buy my systems programming course");
    expect(gfm).not.toContain("User comments");

    // Second article from the same domain uses `learnedRecipes` directly in Tier 1 without Defuddle/Readability!
    const page2 = `<!doctype html>
      <html>
        <head><title>Post 2: io_uring Zero-Copy</title></head>
        <body>
          <div class="custom-essay-wrap">
            <div class="hero-box"><p class="dek">Registered buffers in practice.</p></div>
            <div class="essay-prose">
              <p>Zero-copy networking in io_uring eliminates kernel-to-user page copies on high-rate NICs while keeping submission batching predictable.</p>
              <div class="author-promo">Buy my systems programming course!</div>
            </div>
          </div>
        </body>
      </html>`;
    const bytes2 = encode(page2);
    const tier1 = normalizeArticleCapture({
      budget: BUDGET,
      capture: {
        baseLocator: "https://systems.example.dev/io-uring-zc",
        bytes: bytes2,
        contentIdentity: sha256Identity(bytes2),
        mediaType: "text/html",
      },
      learnedRecipes: [outcome.recipeToSave!],
    });
    expect(tier1.ok).toBe(true);
    if (!tier1.ok) return;
    expect(tier1.article.materialization.provenance.rulesApplied).toContain(
      "article.learned-recipe.systems-example-dev@1",
    );
    const gfm2 = tier1.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm2).toContain("*Registered buffers in practice.*");
    expect(gfm2).not.toContain("Buy my systems programming course");
  });

  it("rejects bare generic selectors from domain reuse and handles malformed selectors gracefully", () => {
    expect(isSpecificDomainRecipe({ rootSelectors: ["div"] })).toBe(false);
    expect(isSpecificDomainRecipe({ rootSelectors: ["body"] })).toBe(false);
    expect(isSpecificDomainRecipe({ rootSelectors: ["article.post-body"] })).toBe(true);

    const bad = testAgentExtractionSpec({
      bytes: encode("<html><body><p>Hello world</p></body></html>"),
      url: "https://example.com/p",
      budget: BUDGET,
      spec: { mode: "recipe", rootSelectors: ["div[[invalid"] },
    });
    expect(bad.ok).toBe(false);
    expect(bad.error).toMatch(/Invalid CSS selector/);
  });

  it("executes Mode B (Indexed Block Selection) on obfuscated CSS-in-JS pages without prose regeneration", () => {
    const html = `<!doctype html>
      <html>
        <head><title>Obfuscated Layout</title></head>
        <body>
          <div class="c1"><a href="/login">Sign in</a> · <a href="/pricing">Pricing</a></div>
          <div class="c1"><h1>Deterministic Simulation Testing</h1></div>
          <div class="c1"><p>Simulation testing turns distributed race conditions into reproducible seed-driven failures.</p></div>
          <div class="c1"><p>Sponsored: Try CloudDB free for 30 days!</p></div>
          <div class="c1"><pre><code>sim.run_with_seed(0x5eed);</code></pre></div>
          <div class="c1"><p>Every network packet and timer firing is controlled by a single deterministic PRNG.</p></div>
          <div class="c1"><p>Footer copyright 2026</p></div>
        </body>
      </html>`;
    const bytes = encode(html);
    const inspected = inspectCapturedHtml({ bytes, url: "https://obfuscated.example.com/dst" });
    expect(inspected.blocks.map((b) => b.tag)).toEqual(["div", "h1", "p", "p", "pre", "p", "p"]);

    const applied = applyAgentExtractionSpec({
      bytes,
      url: "https://obfuscated.example.com/dst",
      budget: BUDGET,
      spec: {
        mode: "blocks",
        keepRanges: ["B1..B5"],
        dropBlocks: ["B3"],
      },
    });
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.origin).toBe("agent_blocks");
    const gfm = applied.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("Simulation testing turns distributed race conditions");
    expect(gfm).toContain("sim.run_with_seed(0x5eed);");
    expect(gfm).not.toContain("Sponsored: Try CloudDB");
    expect(gfm).not.toContain("Footer copyright");
  });

  it("executes Mode C1 (CSR script payload) and enforces anti-hallucination URL guardrails on Mode C2 (Markdown)", () => {
    const csrHtml = `<!doctype html>
      <html>
        <head><title>CSR Shell</title></head>
        <body>
          <div id="app">Loading…</div>
          <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
            props: {
              pageProps: {
                articleHtml:
                  "<h2>Zero-Allocation Parsers</h2><p>Borrowing slices directly from the input buffer avoids heap churn across every token.</p>",
              },
            },
          })}</script>
        </body>
      </html>`;

    const c1 = applyAgentExtractionSpec({
      bytes: encode(csrHtml),
      url: "https://spa.example.com/zero-alloc",
      budget: BUDGET,
      spec: {
        mode: "script_payload",
        scriptIndex: 0,
        jsonPath: "props.pageProps.articleHtml",
        format: "html",
      },
    });
    expect(c1.ok).toBe(true);
    if (c1.ok) {
      expect(c1.origin).toBe("agent_payload");
      const gfm = c1.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
      expect(gfm).toContain("## Zero-Allocation Parsers");
    }

    // Mode C2 rejects hallucinated URLs not present in the captured HTML
    const rawHtml = `<html><body><p>${"Real words from a broken <br> dump with a [valid link](https://real.example.com/doc). ".repeat(6)}</p><a href="https://real.example.com/doc">doc</a></body></html>`;
    const badMd = applyAgentExtractionSpec({
      bytes: encode(rawHtml),
      url: "https://broken.example.com/post",
      budget: BUDGET,
      spec: {
        mode: "markdown",
        markdown: `${"Real words from a broken dump. ".repeat(6)} [hallucinated](https://invented.example.org/fake)`,
      },
    });
    expect(badMd.ok).toBe(false);
    if (!badMd.ok) {
      expect(badMd.error).toMatch(/does not appear anywhere in the captured page/);
    }

    // Email learnedRecipes also execute deterministically
    const emailRes = normalizeEmail({
      html: `<html><body><div class="chrome">Top</div><div class="digest-main"><p>Weekly systems roundup with concrete kernel patches, io_uring benchmarks, and scheduler trace analysis across multi-socket servers.</p></div></body></html>`,
      title: "Systems Roundup",
      budget: { maxDepth: 100, maxNodes: 50_000, maxOutputBytes: 2_000_000 },
      learnedRecipes: [{ key: "sys-mail", rootSelectors: [".digest-main"] }],
    });
    expect(emailRes.rulesApplied).toContain("email.learned-recipe.sys-mail@1");
  });

  it("emits zero-heuristic structural invariant diagnostics, mediaOutline geometry, and multi-article repeatedBoundaryBlocks", () => {
    const issueA = `<!doctype html><html><body>
      <div class="newsletter-shell">
        <p class="sponsor-slot">Together with Acme Cloud</p>
        <p class="sponsor-logo"><a href="https://acme-sponsor.example"><img src="https://cdn.digest.dev/acme-banner.png" alt="Acme"></a></p>
        <h2>Systems Section</h2>
        <p>${"Detailed analysis of Linux kernel eBPF verifier state pruning and bounded loop convergence across production workloads. ".repeat(3)}</p>
        <p><img src="https://cdn.digest.dev/icon.png" alt="Note" style="width: 20px"> Inline badge inside body paragraph.</p>
        <p class="footer-cta">Subscribe to Digest Weekly and share with your team every Tuesday!</p>
      </div>
      <pre><code>struct bpf_reg_state {};</code></pre>
      <table><thead><tr><th>Kernel</th><th>Verifier Time</th></tr></thead><tbody><tr><td>6.11</td><td>12ms</td></tr></tbody></table>
    </body></html>`;

    const issueB = `<!doctype html><html><body>
      <div class="newsletter-shell">
        <p class="sponsor-slot">Together with Acme Cloud</p>
        <p class="sponsor-logo"><a href="https://acme-sponsor.example"><img src="https://cdn.digest.dev/acme-banner.png" alt="Acme"></a></p>
        <h2>Storage Section</h2>
        <p>${"NVMe-oF TCP queue mapping strategies reduce tail latency under mixed read-modify-write bursts on modern flash arrays. ".repeat(3)}</p>
        <p class="footer-cta">Subscribe to Digest Weekly and share with your team every Tuesday!</p>
      </div>
    </body></html>`;

    const report = testAgentExtractionSpec({
      bytes: encode(issueA),
      url: "https://digest.dev/issues/10",
      budget: BUDGET,
      spec: {
        mode: "recipe",
        rootSelectors: [".newsletter-shell"],
      },
      siblings: [
        {
          id: "sib-11",
          url: "https://digest.dev/issues/11",
          bytes: encode(issueB),
        },
      ],
    });

    expect(report.ok).toBe(true);
    const codes = report.diagnostics.map((d) => d.code);
    expect(codes).toContain("TITLE_DEGRADED_TO_HOSTNAME");
    expect(codes).toContain("CODE_BLOCKS_DROPPED");
    expect(codes).toContain("DATA_TABLES_DROPPED");
    expect(codes).toContain("LEADING_UNCONSTRAINED_EXTERNAL_MEDIA");
    expect(codes).toContain("REPEATED_TEMPLATE_BOUNDARY");

    expect(report.mediaOutline).toHaveLength(2);
    expect(report.mediaOutline[0]).toMatchObject({
      index: 0,
      role: "unknown",
      locator: "remote",
      url: "https://cdn.digest.dev/acme-banner.png",
      position: "before_first_heading",
      externalLink: true,
      linkHost: "acme-sponsor.example",
    });
    expect(report.mediaOutline[1]).toMatchObject({
      index: 1,
      role: "unknown",
      locator: "remote",
      url: "https://cdn.digest.dev/icon.png",
      position: "in_body",
      maxDisplayWidth: 20,
      externalLink: false,
    });

    expect(report.siblingReports).toHaveLength(1);
    expect(report.siblingReports?.[0]?.ok).toBe(true);
    expect(report.repeatedBoundaryBlocks).toEqual(
      expect.arrayContaining([
        "Together with Acme Cloud",
        "Subscribe to Digest Weekly and share with your team every Tuesday!",
        "[media:before_first_heading] https://cdn.digest.dev/acme-banner.png",
      ]),
    );
  });
});
