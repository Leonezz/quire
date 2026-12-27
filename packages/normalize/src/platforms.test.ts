import { describe, expect, it } from "vitest";

import { normalizeArticleCapture } from "./article";
import { normalizeEmail } from "./email";
import { compileReaderPlan, DOCUMENT_SCHEMA, writeMarkdown, writePlainText, type ContentDocument, type ContentNode, type Figure, type Table } from "@read/content";
import { contentNodes, readDocument } from "./content-test";
import { sha256Identity } from "./representations";

const ARTICLE_BUDGET = {
  maxBytes: 8 * 1024 * 1024,
  maxDepth: 120,
  maxNodes: 100_000,
  maxOutputBytes: 8 * 1024 * 1024,
};

const EMAIL_BUDGET = {
  maxDepth: 120,
  maxNodes: 100_000,
  maxOutputBytes: 4 * 1024 * 1024,
};

function captureHtml(html: string, url: string) {
  const bytes = new TextEncoder().encode(html);
  return {
    budget: ARTICLE_BUDGET,
    capture: {
      baseLocator: url,
      bytes,
      contentIdentity: sha256Identity(bytes),
      mediaType: "text/html",
    },
  };
}

function textContent(body: readonly ContentNode[]) {
  return contentNodes(body).filter((n) => n.func === "text").map((n) => n.text).join("");
}

function tableCaption(figures: Figure[], table: Table) {
  const wrapper = figures.find((fig) => fig.body.some((block) => block.id === table.id));
  return textContent(wrapper?.caption ?? []);
}

function texForms(nodes: readonly ContentNode[]) {
  return nodes.filter((n) => n.func === "math.equation").flatMap((eq) =>
    eq.forms.flatMap((form) => form.format === "tex" ? [form.value] : []));
}

describe("Content document projections", () => {
  it("writes callouts, code, tables, math, figures, and footnotes from one validated model", () => {
    const doc: ContentDocument = {
      schema: DOCUMENT_SCHEMA, documentId: "architecture", revision: "r1", profiles: ["technical"],
      meta: { id: "meta", extent: "full" },
      sources: [{ id: "capture", kind: "markdown", coverage: "full", retention: "stored" }],
      body: [
        { id: "notice", func: "q.callout", kind: "key-point", body: [
          { id: "p1", func: "par", body: [{ id: "t1", func: "text", text: "Single IR keeps representations aligned." }] },
        ] },
        { id: "p2", func: "par", body: [
          { id: "t2", func: "text", text: "Inline formula " },
          { id: "equation", func: "math.equation", block: false, agreement: "single", forms: [{ id: "tex", format: "tex", value: "E = mc^2" }] },
          { id: "t3", func: "text", text: " with note" },
          { id: "note-ref", func: "ref", kind: "footnote", dest: { kind: "node", target: "note" }, body: [] },
          { id: "end", func: "text", text: "." },
        ] },
        { id: "fig", func: "figure", kind: "image", body: [
          { id: "p3", func: "par", body: [{ id: "image", func: "image", role: "diagram", source: "arch", alt: "Architecture" }] },
        ], caption: [{ id: "caption", func: "par", body: [{ id: "t4", func: "text", text: "Figure 1: Pipeline" }] }] },
        { id: "data", func: "table", columns: 1, rows: 2, headRows: 1, footRows: 0, cells: [
          { id: "key", func: "table.cell", x: 0, y: 0, colspan: 1, rowspan: 1, header: true, scope: "col",
            body: [{ id: "p4", func: "par", body: [{ id: "t5", func: "text", text: "Stage" }] }] },
          { id: "value", func: "table.cell", x: 0, y: 1, colspan: 1, rowspan: 1, header: false,
            body: [{ id: "p5", func: "par", body: [{ id: "t6", func: "text", text: "Normalize" }] }] },
        ] },
        { id: "code", func: "raw", block: true, syntax: "rust", text: "fn main() {\n    println!(\"ok\");\n}" },
        { id: "note", func: "q.footnote", numberText: "1", body: [
          { id: "p6", func: "par", body: [{ id: "t7", func: "text", text: "Footnote body." }] },
        ] },
      ],
      resources: [{ id: "arch", kind: "image", variants: [
        { id: "png", mime: "image/png", locator: { kind: "remote", url: "https://example.com/arch.png" } },
      ] }],
      assessments: [], provenance: [], diagnostics: [], relations: [],
    };
    const verified = readDocument([{ schema: DOCUMENT_SCHEMA, content: JSON.stringify(doc) }]);
    const gfm = writeMarkdown(verified, { title: "Architecture Note" }).text;
    expect(gfm).toContain("| Normalize |");
    expect(gfm).toContain("# Architecture Note");
    expect(gfm).toContain("> [!IMPORTANT]\n> Single IR keeps representations aligned.");
    expect(gfm).toContain("$E = mc^2$");
    expect(gfm).toContain("[^1]");
    expect(gfm).toContain("![Architecture](https://example.com/arch.png)");
    expect(gfm).toContain("*Figure 1: Pipeline*");
    expect(gfm).toContain("```rust\nfn main()");
    expect(gfm).toContain("[^1]: Footnote body.");

    const plain = writePlainText(verified).text;
    expect(plain).toContain("Normalize");
    expect(plain).toContain("Single IR keeps representations aligned.");
    expect(plain).toContain("Figure 1: Pipeline");
    expect(plain).toContain("Footnote body.");
  });
});

describe("Platform-first Web & Academic extractors", () => {
  it("keeps short OpenAI subheads and sections regardless of their nesting below the headline", () => {
    const html = `<!doctype html><html><body><main><article>
      <div><div><div data-article-hero-copy-region="meta">May 13, 2024 · Milestone</div>
        <div><h1>你好 GPT‑4o</h1></div>
        <p data-article-hero-copy-region="subhead">我们隆重宣布推出新旗舰模型。</p>
        <div data-article-hero-copy-region="support"><a href="/thanks">贡献</a><a href="/try">试用</a>、<a href="/more">更多</a></div>
        <p><a href="/docs"><span>文档</span><span class="sr-only">（在新窗口中打开）</span></a></p>
      </div></div>
      <div><h2>模型评估</h2></div>
      <p>${"新模型能够对音频、视觉内容和文本进行实时推理。".repeat(6)}</p>
      <div><h3>Examples</h3></div><p>A short caption.</p>
    </article></main></body></html>`;
    const outcome = normalizeArticleCapture(captureHtml(html, "https://openai.com/zh-Hans-CN/index/hello-gpt-4o/"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { provenance, representations } = outcome.article.materialization;
    expect(provenance.rulesApplied).toContain("article.site-adapter.openai@1");
    const gfm = representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).not.toContain("Milestone");
    expect(gfm).toContain("[贡献](https://openai.com/thanks) · [试用](https://openai.com/try)、[更多](https://openai.com/more)");
    expect(gfm).toContain("文档");
    expect(gfm).not.toContain("在新窗口中打开");
    expect(gfm).toContain("我们隆重宣布推出新旗舰模型。");
    expect(gfm).toContain("## 模型评估");
    expect(gfm).toContain("### Examples");
    expect(gfm).toContain("A short caption.");
  });

  it("preserves Expressive Code lines, blank rows, indentation and language on Starlight pages", () => {
    const html = `<!doctype html><html><body><h1 id="_top">Writing code</h1><div class="sl-markdown-content">
      <p>${"Code examples should work when pasted into a text editor. ".repeat(4)}</p>
      <div class="expressive-code"><figure><pre data-language="ts"><code>
        <div class="ec-line"><div class="gutter">1</div><div class="code"><span>if</span> (a &lt; b) {</div></div>
        <div class="ec-line"><div class="code">\n</div></div>
        <div class="ec-line"><div class="code">  <span>return</span> a;</div></div>
        <div class="ec-line"><div class="code">}</div></div>
      </code></pre></figure></div>
      <pre><code>plain\ncode</code></pre>
    </div></body></html>`;
    const outcome = normalizeArticleCapture(captureHtml(html, "https://starlight.astro.build/guides/authoring-content/"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { provenance, representations } = outcome.article.materialization;
    expect(provenance.rulesApplied).toContain("article.site-adapter.starlight@1");
    const gfm = representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("```ts\nif (a < b) {\n\n  return a;\n}\n```");
    expect(gfm).toContain("plain\ncode");
  });

  it("keeps one coherent GPS unit system and links script-only drawings back to the original", () => {
    const html = `<!doctype html><html><body><div id="content"><div class="article">
      <h1 class="post_title">GPS</h1>
      <p>At a constant speed of <span class="imperial_word">60 mph</span><span class="metric_word">60 km/h</span>
        we travel <span class="imperial_word">15 mi</span><span class="metric_word">15 km</span> in fifteen minutes.</p>
      <p>Use the controls to <a href="#" onclick="change();return false"><em>change position</em></a> in this demonstration.</p>
      <div class="drawer_container" id="map0"></div>
      <div class="drawer_container" id="static"><img src="/diagram.png" alt="Diagram"></div>
      <p>More on <a href="/orbits/">orbits</a>. A separate example uses <span class="imperial_word">miles</span>.</p>
    </div></div></body></html>`;
    const outcome = normalizeArticleCapture(captureHtml(html, "https://ciechanow.ski/gps/"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { provenance, representations } = outcome.article.materialization;
    expect(provenance.rulesApplied).toContain("article.site-adapter.ciechanowski@1");
    const gfm = representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("60 km/h");
    expect(gfm).toContain("15 km");
    expect(gfm).not.toMatch(/60 mph|15 mi\b/u);
    expect(gfm).toContain("miles");
    expect(gfm).toContain("*change position*");
    expect(gfm).not.toContain("https://ciechanow.ski/gps/#)");
    expect(gfm).toContain("https://ciechanow.ski/gps/#map0");
    expect(gfm).not.toContain("#static");
    expect(gfm).toContain("https://ciechanow.ski/diagram.png");
    expect(gfm).toContain("https://ciechanow.ski/orbits/");
  });

  it("keeps mdBook examples as shown without removing visible Rust entry points", () => {
    const html = `<!doctype html><html><body><div id="mdbook-content"><main>
      <h1>What is Ownership?</h1>
      <p>${"Ownership governs how a Rust program manages memory. ".repeat(4)}</p>
      <pre class="playground"><code class="language-rust"><span class="boring">#![allow(unused)]\n</span><span class="boring">fn main() {\n</span>let s = "hello";\n<span class="boring">}</span></code></pre>
      <pre><code class="language-rust">fn main() {\n    example();\n}</code></pre>
    </main></div></body></html>`;
    const outcome = normalizeArticleCapture(captureHtml(html, "https://doc.rust-lang.org/book/ch04-01-what-is-ownership.html"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const { provenance, representations } = outcome.article.materialization;
    expect(provenance.rulesApplied).toContain("article.site-adapter.mdbook@1");
    const gfm = representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("```rust\nlet s = \"hello\";\n```");
    expect(gfm).toContain("```rust\nfn main() {\n    example();\n}\n```");
  });

  it("extracts Substack posts via .body.markup, keeping subtitle, CaptionedImage figures, and footnotes while stripping SubscribeWidget", () => {
    const html = `<!doctype html><html><head><title>Latent Space</title></head><body>
      <article class="typography newsletter-post post">
        <div class="post-header">
          <h1 class="post-title">The AI Engineer</h1>
          <h3 class="subtitle">Why foundation models create a new discipline</h3>
          <div class="byline-wrapper"><a href="https://substack.com/@swyx">swyx</a></div>
        </div>
        <div class="available-content">
          <div class="body markup">
            <p>${"Foundation models shift software engineering from training to inference orchestration. ".repeat(4)}</p>
            <div class="captioned-image-container">
              <figure>
                <a class="image-link" data-component-name="Image2ToDOM" href="https://substackcdn.com/image.png">
                  <div class="image2-inset">
                    <picture><img data-attrs='{"src":"https://substack-post-media.s3.amazonaws.com/public/images/spectrum.png"}' alt="AI Spectrum"></picture>
                    <div class="image-link-expand"><button class="restack-image">Restack</button></div>
                  </div>
                </a>
                <figcaption class="image-caption">The AI Engineering Spectrum</figcaption>
              </figure>
            </div>
            <div data-component-name="SubscribeWidget" class="subscription-widget-wrap">
              <p>Subscribe now to get every issue in your inbox!</p>
            </div>
            <h2 class="header-anchor-post"><div class="header-anchor-parent"><button aria-label="Link"></button></div></h2>
            <h2 class="header-anchor-post"><div class="header-anchor-parent"></div>Postscript</h2>
            <p>Postscript at the very end with <a class="footnote-anchor" id="footnote-anchor-1" href="#footnote-1">1</a> and <a href="https://github.com/example/repo">one link</a>.</p>
            <div class="footnote" data-component-name="FootnoteToDOM">
              <a id="footnote-1" href="#footnote-anchor-1" class="footnote-number">1</a>
              <div class="footnote-content"><p>Closing footnote kept intact without tail truncation.</p></div>
            </div>
          </div>
        </div>
      </article>
    </body></html>`;

    const outcome = normalizeArticleCapture(captureHtml(html, "https://www.latent.space/p/ai-engineer"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.problems).toEqual([]);
    expect(outcome.article.title).toBe("The AI Engineer");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain("article.site-adapter.substack@1");
    expect(outcome.article.materialization.representations.filter((r) => r.purpose === "reader").map((r) => r.schema)).toEqual([DOCUMENT_SCHEMA]);

    const gfm = outcome.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("*Why foundation models create a new discipline*");
    expect(gfm).toContain("https://substack-post-media.s3.amazonaws.com/public/images/spectrum.png");
    expect(gfm).toContain("*The AI Engineering Spectrum*");
    expect(gfm).not.toContain("Subscribe now to get every issue");
    const doc = readDocument(outcome.article.materialization.representations);
    expect(contentNodes(doc.body).filter((n) => n.func === "heading" && n.id !== doc.meta.titleNode)).toHaveLength(1);
    expect(gfm).toContain("## Postscript");
    expect(gfm).toContain("Closing footnote kept intact without tail truncation.");
  });

  it("extracts Medium posts keeping zoom-wrapped figures and multi-line <br> code blocks", () => {
    const html = `<!doctype html><html><head>
      <meta property="al:ios:app_name" content="Medium">
      <title>Yes you should understand backprop</title>
    </head><body>
      <article>
        <h1 data-testid="storyTitle">Yes you should understand backprop</h1>
        <div><a data-testid="authorName" href="/@karpathy">Andrej Karpathy</a><span data-testid="storyReadTime">8 min read</span></div>
        <p>${"Backpropagation is not a leaky abstraction; failing to understand it causes silent bugs. ".repeat(4)}</p>
        <figure class="paragraph-image">
          <div role="button" tabindex="0">
            <span class="speechify-ignore">Press enter or click to view image in full size</span>
            <picture>
              <source srcSet="https://miro.medium.com/v2/resize:fit:640/fig1.png 640w, https://miro.medium.com/v2/resize:fit:1400/fig1.png 1400w" type="image/webp">
              <img alt="Vanishing gradients" width="700" height="300">
            </picture>
          </div>
          <figcaption>Sigmoid saturation diagram</figcaption>
        </figure>
        <pre><span>z = 1 / (1 + np.exp(-np.dot(W, x)))<br>dx = np.dot(W.T, z * (1 - z))<br>dW = np.outer(z * (1 - z), x)</span></pre>
      </article>
    </body></html>`;

    const outcome = normalizeArticleCapture(captureHtml(html, "https://karpathy.medium.com/yes-you-should-understand-backprop-e2f06eab496b"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.byline).toBe("Andrej Karpathy");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain("article.site-adapter.medium@1");
    const doc = readDocument(outcome.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const figure = nodes.find((n) => n.func === "figure");
    expect(figure).toBeDefined();
    const image = contentNodes(figure!.body).find((n) => n.func === "image");
    expect(doc.resources.find((r) => r.id === image?.source)?.variants[0]?.locator).toEqual({
      kind: "remote", url: "https://miro.medium.com/v2/resize:fit:1400/fig1.png",
    });
    expect(nodes.find((n) => n.func === "raw" && n.block)).toMatchObject({
      func: "raw", block: true,
      text: "z = 1 / (1 + np.exp(-np.dot(W, x)))\ndx = np.dot(W.T, z * (1 - z))\ndW = np.outer(z * (1 - z), x)",
    });
    const gfm = outcome.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).not.toContain("Press enter or click to view image");
  });

  it("extracts WordPress posts cleanly even when dozens of <article class='comment-body'> and mini-post cards exist", () => {
    const html = `<!doctype html><html><head><meta name="generator" content="WordPress 6.6"></head><body class="single-post">
      <main>
        <article id="post-90" class="post-90 post type-post">
          <h1 class="entry-title">The Siege of Gondor</h1>
          <div class="entry-content">
            <p>${"Logistics and morale decide ancient sieges long before walls are breached. ".repeat(4)}</p>
            <figure><img src="https://acoup.blog/wp-content/uploads/map.png" alt="Campaign map"><figcaption> Pelennor Fields </figcaption></figure>
            <article id="mini-post-1" class="in-article-card"><p>Related mini card</p></article>
            <div class="jetpack_subscription_widget"><h2 class="widgettitle"></h2><p>Subscribe now</p></div>
            <h4>The Siege of Gondor</h4>
            <p>Final historical conclusion paragraph kept intact.</p>
            <div class="jp-relatedposts"><p>Related posts widget</p></div>
          </div>
        </article>
        <section id="comments">
          <article id="div-comment-1" class="comment-body"><p>First reader comment</p></article>
          <article id="div-comment-2" class="comment-body"><p>Second reader comment</p></article>
        </section>
      </main>
    </body></html>`;

    const outcome = normalizeArticleCapture(captureHtml(html, "https://acoup.blog/2019/05/10/collections-the-siege-of-gondor/"));
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.materialization.provenance.rulesApplied).toContain("article.site-adapter.wordpress@1");
    const gfm = outcome.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("https://acoup.blog/wp-content/uploads/map.png");
    expect(gfm).toContain("Final historical conclusion paragraph kept intact.");
    expect(gfm).not.toContain("First reader comment");
    expect(gfm).not.toContain("Related mini card");
    expect(gfm).not.toContain("Related posts widget");
    expect(gfm).not.toContain("Subscribe now");
    expect(gfm).toContain("#### The Siege of Gondor");
  });
});

describe("Platform-first Email Newsletter extractors", () => {
  it("transforms Cooperpress newsletter tables into section headings and item cards while stripping sponsor items", () => {
    const html = `<html><body>
      <table class="el-splitbar"><tr><td><a href="https://react.statuscode.com/issues/450">Read on the Web</a></td></tr></table>
      <table class="masthead"><tr><td>React Status Banner</td></tr></table>
      <table class="el-item item"><tr><td>
        <p class="desc"><span class="mainlink"><a href="https://nextjs.org/blog/next-16">Next.js 16.5 Released</a></span> — Faster Turbopack builds and server caching improvements.</p>
        <p class="name">Vercel Team</p>
      </td></tr></table>
      <table class="el-item item tag-sponsor"><tr><td>
        <p class="desc"><span class="mainlink"><a href="https://sponsor.example.com">Buy Our SaaS</a></span> — Sponsored pitch.</p>
        <p class="name">Sponsor <span class="som">sponsor</span></p>
      </td></tr></table>
      <table class="el-heading"><tr><td><p>Code &amp; Tools</p></td></tr></table>
      <table class="el-item item"><tr><td>
        <p class="desc"><span class="mainlink"><a href="https://storybook.js.org/releases/11">Storybook 11</a></span> — Component testing overhaul.</p>
        <p class="name">Storybook Maintainers</p>
      </td></tr></table>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "Next.js 16.5 and Storybook 11",
      baseUrl: "quire-mail://cooperpress.com/JzWbOX4nN8Eo2ivu",
      budget: EMAIL_BUDGET,
    });

    expect(res.webUrl).toBe("https://react.statuscode.com/issues/450");
    expect(res.rulesApplied).toContain("email.platform.cooperpress@1");
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("### [Next.js 16.5 Released](https://nextjs.org/blog/next-16)");
    expect(gfm).toContain("Faster Turbopack builds and server caching improvements.");
    expect(gfm).toContain("## Code & Tools");
    expect(gfm).toContain("### [Storybook 11](https://storybook.js.org/releases/11)");
    expect(gfm).not.toContain("Buy Our SaaS");
    expect(gfm).not.toContain("React Status Banner");
  });

  it("unprefixes Outlook-forwarded x_ classes so forwarded Cooperpress newsletters get full structured extraction", () => {
    const html = `<html><body>
      <div id="Signature">All the best, user</div>
      <hr>
      <div id="divRplyFwdMsg"><b>发件人:</b> JavaScript Weekly &lt;jsw@cooperpress.com&gt;</div>
      <div id="x_preview" class="x_preheader x_noarchive">Preview text</div>
      <table class="x_el-splitbar"><tr><td><a href="https://javascriptweekly.com/issues/780">Read on the Web</a></td></tr></table>
      <table class="x_el-masthead"><tr><td>JavaScript Weekly Masthead</td></tr></table>
      <table class="x_el-item x_item"><tr><td>
        <p class="x_desc"><span class="x_mainlink"><a href="https://example.com/js-off">A month with JavaScript off</a></span> — Practical notes from browsing without JS.</p>
        <p class="x_name">Jane Developer</p>
      </td></tr></table>
      <table class="x_el-item x_item"><tr><td>
        <p class="x_desc"><span class="x_mainlink"><a href="https://sponsor.example.com">Cloud Ad</a></span> — Ad copy.</p>
        <p class="x_name">Acme <span class="x_som"><span class="x_tag-sponsor">sponsor</span></span></p>
      </td></tr></table>
      <table class="x_el-subtable x_classifieds"><tr><td>Classifieds paid blurb</td></tr></table>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "JavaScript Weekly Issue 780",
      baseUrl: "quire-mail://outlook.com/8j9emp4LQaqVgokB",
      budget: EMAIL_BUDGET,
    });

    expect(res.webUrl).toBe("https://javascriptweekly.com/issues/780");
    expect(res.rulesApplied).toContain("email.platform.unprefix-outlook@1");
    expect(res.rulesApplied).toContain("email.platform.cooperpress@1");
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("### [A month with JavaScript off](https://example.com/js-off)");
    expect(gfm).not.toContain("All the best");
    expect(gfm).not.toContain("Cloud Ad");
    expect(gfm).not.toContain("Classifieds paid blurb");
    expect(gfm).not.toContain("JavaScript Weekly Masthead");
  });

  it("layers ConvertKit ESP cleanup under the shared This Week In React producer and specializes the title", () => {
    const ckLink = (dest: string) => {
      const encoded = Buffer.from(dest, "utf8").toString("base64url");
      return `https://76518bdd.click.convertkit-mail4.com/5quw58342qc/g3hnhwu6/${encoded}`;
    };
    const html = `<!doctype html><html><body>
      <div class="message-content">
        <p style="text-align:center"><a href="${ckLink("https://thisweekinreact.com/newsletter")}" class="ck-link"><span>🌐 Read Online </span></a></p>
        <p>Hi everyone, <a href="${ckLink("https://x.com/sebastienlorber")}" class="ck-link">Seb</a> and <a href="${ckLink("https://x.com/jaworek3211")}" class="ck-link">Jan</a> here!</p>
        <p>${"To close the year, we give you a sneak peek of what is coming in React and React Native across the ecosystem. ".repeat(3)}</p>
        <h2><strong>💸 </strong><u><strong>Sponsor</strong></u></h2>
        <p><a href="${ckLink("https://coderabbit.link/ad-twir-001")}" class="ck-link">Fewer findings. Only real risks.</a></p>
        <p>CodeRabbit Security continuously reviews your codebase.</p>
        <h2><strong>⚛️ </strong><strong>React</strong></h2>
        <ul><li><a href="${ckLink("https://github.com/react/react/pull/38728")}" class="ck-link">Concurrent Stores PR</a> — exploring a built-in external store API.</li></ul>
        <h2><strong>💸 </strong><u><strong>Sponsor</strong></u></h2>
        <p>Codemagic OTA hotfixes.</p>
        <h2><strong>📱 </strong><strong>React Native</strong></h2>
        <ul><li>ExecuTorch 1.0 reached general availability.</li></ul>
        <div class="footer-social"><table><tr><td>
          <a href="${ckLink("https://x.com/sebastienlorber")}"><img src="https://thisweekinreact.com/social/x.png" alt="X / Twitter link" width="48" height="48"></a>
        </td></tr></table></div>
        <div class="footer"><table><tr><td>
          <a href="https://76518bdd.unsubscribe.convertkit-mail4.com/5quw58342qc">Unsubscribe</a> |
          <a href="https://preferences.convertkit-mail4.com/5quw58342qc">Email Preferences</a> |
          <a href="${ckLink("https://thisweekinreact.com/sponsor")}">Advertise</a>
        </td></tr></table></div>
      </div>
      <img src="https://76518bdd.open.convertkit-mail4.com/5quw58342qc" alt="">
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "⚛️ This Week In React #310: Concurrent Stores, cache(), Suspense, Next.js | ExecuTorch, RN Web | Node.js, Temporal",
      baseUrl: "https://76518bdd.click.convertkit-mail4.com/5quw58342qc/g3hnhwu6/aHR0cHM6Ly90aGlzd2Vla2lucmVhY3QuY29tL25ld3NsZXR0ZXI=",
      budget: EMAIL_BUDGET,
    });

    expect(res.title).toBe("This Week In React #310");
    expect(res.webUrl).toBe("https://thisweekinreact.com/newsletter/310");
    expect(res.rulesApplied.find((rule) => rule.startsWith("email.platform."))).toBe("email.platform.this-week-in-react@1");
    expect(res.rulesApplied).toContain("email.esp.convertkit@1");
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("# This Week In React #310");
    expect(gfm).toContain("https://github.com/react/react/pull/38728");
    expect(gfm).toContain("https://x.com/sebastienlorber");
    expect(gfm).toContain("ExecuTorch 1.0");
    expect(gfm).not.toContain("convertkit-mail4.com");
    expect(gfm).not.toContain("Read Online");
    expect(gfm).not.toContain("Sponsor");
    expect(gfm).not.toContain("CodeRabbit");
    expect(gfm).not.toContain("Codemagic");
    expect(gfm).not.toContain("Unsubscribe");
    expect(gfm).not.toContain("social/x.png");
    expect(gfm).not.toContain("Advertise");
  });

  it("cleans ConvertKit chrome from an unknown newsletter without claiming an extraction contract", () => {
    const dest = Buffer.from("https://example.org/deep-dive", "utf8").toString("base64url");
    const html = `<html><body>
      <p><a href="https://abc.click.convertkit-mail4.com/tok/id/${dest}" class="ck-link">Read the post</a></p>
      <p>${"An independent newsletter delivered via ConvertKit with thoughtful commentary. ".repeat(5)}</p>
      <div><a href="https://abc.unsubscribe.convertkit-mail4.com/tok">Unsubscribe</a></div>
    </body></html>`;

    const res = normalizeEmail({ html, title: "Independent Note", budget: EMAIL_BUDGET });
    expect(res.rulesApplied).toContain("email.esp.convertkit@1");
    expect(res.rulesApplied.some((rule) => rule.startsWith("email.platform."))).toBe(false);
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("https://example.org/deep-dive");
    expect(gfm).not.toContain("convertkit-mail4.com");
    expect(gfm).not.toContain("Unsubscribe");
  });

  it("extracts This Week In React web archive issues with specialized title and stripped sponsor sections", () => {
    const html = `<!doctype html><html><head>
      <title>This Week In React #260: TanStack, Actions | Vercel v0 | This Week In React</title>
      <meta property="og:title" content="This Week In React #260: TanStack, Actions | Vercel v0 | This Week In React">
      <meta property="article:published_time" content="2025-11-26T00:00:00.000Z">
    </head><body>
      <article>
        <header><h1>This Week In React #260: TanStack, Actions | Vercel v0</h1><time datetime="2025-11-26T00:00:00.000Z">Nov 26, 2025</time></header>
        <div class="markdown">
          <p>${"Hi everyone! Here is what happened across React and React Native this week. ".repeat(3)}</p>
          <h2>💸 Sponsor</h2>
          <p>Sponsored ad blurb for a cloud product.</p>
          <h2>⚛️ React</h2>
          <p>TanStack released a new version with full Actions support.</p>
        </div>
      </article>
    </body></html>`;

    const outcome = normalizeArticleCapture(
      captureHtml(html, "https://thisweekinreact.com/newsletter/260"),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.article.title).toBe("This Week In React #260");
    expect(outcome.article.byline).toBe("Sébastien Lorber");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain(
      "article.site-adapter.this-week-in-react@1",
    );
    const gfm = outcome.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("TanStack released");
    expect(gfm).not.toContain("Sponsor");
    expect(gfm).not.toContain("Sponsored ad blurb");
  });

  it("layers the Mailchimp ESP cleanup under the shared This Week in Rust producer contract", () => {
    const prose = "Hello and welcome to another issue of This Week in Rust, a weekly summary of the progress of the Rust community. ";
    const html = `<!doctype html><html><head><style>.x{}</style></head><body>
      <table class="body"><tr><td class="container">
        <table class="row"><tr><td class="row-header-01">
          <span>Email isn't displaying correctly?<br></span>
          <a href="https://this-week-in-rust.org/blog/2026/12/16/this-week-in-rust-682/">Read this e-mail on the Web</a>
        </td></tr></table>
        <table class="row"><tr><td class="row-header-02"><span class="wrapper-header-01">This Week in Rust</span><span class="wrapper-header-02">issue 682 — 16 DEC 2026</span></td></tr>
          <tr><td class="rust-container"><table class="rust-row"><tr><td>
            <p>${prose.repeat(3)}</p>
            <h2 id="updates"><a class="toclink" href="#updates">Updates from Rust Community</a></h2>
            <ul><li><a href="https://blog.rust-lang.org/2026/12/11/announcing">Announcing Rust 1.99</a></li></ul>
            <p><small><a href="https://www.reddit.com/r/rust/comments/x/this_week_in_rust_682/">Discuss on r/rust</a></small></p>
          </td></tr></table></td></tr>
          <tr class="footer"><td class="wrapper last"><table><tr><td class="center"><small>
            mastodon: <a href="https://mastodon.social/@thisweekinrust">@thisweekinrust</a><br>
            <a href="https://this-week-in-rust.us11.list-manage.com/unsubscribe?u=1&amp;id=2">Unsubscribe</a> |
            <a href="https://this-week-in-rust.us11.list-manage.com/profile?u=1&amp;id=2">Change email address</a> |
            <a href="https://this-week-in-rust.org/blog/2026/12/16/this-week-in-rust-682/">Read this issue on the Web</a>
          </small></td></tr></table></td></tr>
        </table>
      </td></tr></table>
      <div style="display:none;"><img src="https://us.list-manage.com/track?e=1" height="1" width="1"></div>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "This Week in Rust #682",
      baseUrl: "quire-mail://rust-lang.org/rCgcR6FJjd8pQjrM",
      budget: EMAIL_BUDGET,
    });

    expect(res.webUrl).toBe("https://this-week-in-rust.org/blog/2026/12/16/this-week-in-rust-682/");
    // The producer contract leads provenance; the ESP layer is recorded but is not a contract.
    expect(res.rulesApplied.find((rule) => rule.startsWith("email.platform."))).toBe("email.platform.this-week-in-rust@1");
    expect(res.rulesApplied).toContain("email.esp.mailchimp@1");
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("## Updates from Rust Community");
    expect(gfm).not.toContain("](#updates)");
    expect(gfm).toContain("[Announcing Rust 1.99]");
    expect(gfm).toContain("Discuss on r/rust");
    expect(gfm).not.toContain("displaying correctly");
    expect(gfm).not.toContain("issue 682 — 16 DEC");
    expect(gfm).not.toContain("Unsubscribe");
    expect(gfm).not.toContain("mastodon:");
  });

  it("cleans Mailchimp chrome from an unknown template without claiming an extraction contract", () => {
    const html = `<html><body>
      <table><tr><td>
        <h2>Field notes</h2>
        <p>${"A long editorial paragraph from an independent sender that uses its own Mailchimp template. ".repeat(4)}</p>
      </td></tr>
      <tr><td><p>You are receiving this because you signed up. <a href="https://example.us5.list-manage.com/unsubscribe?u=a&amp;id=b">Unsubscribe</a> · <a href="https://example.us5.list-manage.com/profile?u=a&amp;id=b">Update preferences</a></p></td></tr>
      </table>
    </body></html>`;

    const res = normalizeEmail({ html, title: "Weekly digest", budget: EMAIL_BUDGET });

    expect(res.rulesApplied).toContain("email.esp.mailchimp@1");
    expect(res.rulesApplied.some((rule) => rule.startsWith("email.platform."))).toBe(false);
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("## Field notes");
    expect(gfm).toContain("independent sender");
    expect(gfm).not.toContain("Unsubscribe");
  });

  it("extracts Substack and Beehiiv HTML emails while stripping ESP utility chrome", () => {
    const beehiivHtml = `<html><body>
      <table><tr><td><a href="https://www.theembeddedrustacean.com/p/issue-42">Read Online</a> | <a href="https://www.theembeddedrustacean.com/subscribe">Sign Up</a></td></tr></table>
      <h2>Embedded Rust News</h2>
      <p>Hello Rustacean! Here is what shipped in embassy-rs this week.</p>
      <table><tr><td><p class="copyright">© 2026 The Embedded Rustacean</p></td></tr></table>
      <table><tr><td><p>Update your email preferences or <a href="https://link.mail.beehiiv.com/unsub">unsubscribe here</a></p></td></tr></table>
      <table><tr><td><a href="https://www.beehiiv.com">Powered by beehiiv</a></td></tr></table>
    </body></html>`;

    const res = normalizeEmail({
      html: beehiivHtml,
      title: "The Embedded Rustacean #42",
      budget: EMAIL_BUDGET,
    });

    expect(res.webUrl).toBe("https://www.theembeddedrustacean.com/p/issue-42");
    expect(res.rulesApplied).toContain("email.platform.beehiiv@1");
    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("## Embedded Rust News");
    expect(gfm).toContain("embassy-rs");
    expect(gfm).not.toContain("Powered by beehiiv");
    expect(gfm).not.toContain("© 2026 The Embedded Rustacean");
    expect(gfm).not.toContain("Update your email preferences");
  });

  it("normalizes structured Beehiiv #content-blocks issues, separates sponsorships and sharing, converts quotes & headings, and preserves TOC anchors", () => {
    const adPrefix = `u001.${"AbCdEfGhIjKlMnOpQrStUvWxYz0123456789".repeat(3)}AdNet`;
    const adLogoHref = `https://link.mail.beehiiv.com/ss/c/${adPrefix}_LOGO_00001/4wo/abc/h5/sig`;
    const adImgHref = `https://link.mail.beehiiv.com/ss/c/${adPrefix}_IMG__00002/4wo/abc/h107/sig`;
    const adTextHref = `https://link.mail.beehiiv.com/ss/c/${adPrefix}_TEXT_00003/4wo/abc/h108/sig`;
    const adCtaHref = `https://link.mail.beehiiv.com/ss/c/${adPrefix}_CTA__00004/4wo/abc/h109/sig`;
    const readOnlineHref = "https://link.mail.beehiiv.com/ss/c/u001.ReadOnlineDifferentToken1234567890/4wo/abc/h0/sig";
    const editorialHref = "https://link.mail.beehiiv.com/ss/c/u001.EditorialCompletelyDifferentToken1234567890/4wo/abc/h13/sig";

    const beehiivHtml = `<!doctype html><html lang="en"><body>
      <table><tr><td>
        <table>
          <tr id="header"><td>
            <table>
              <tr><td class="f"><p>December 18, 2026 &nbsp; | &nbsp; <a data-read-online-tooltip="true" href="${readOnlineHref}">Read online</a></p></td></tr>
              <tr><td><h1>The Embedded Rustacean Issue #87</h1></td></tr>
              <tr><td><table class="social-mobile"><tr>
                <td><a href="https://link.mail.beehiiv.com/fb"><img alt="share on facebook" width="18" src="https://media.beehiiv.com/static_assets/header/facebook.png"></a></td>
                <td><a href="https://link.mail.beehiiv.com/x"><img alt="share on twitter" width="18" height="18" src="https://media.beehiiv.com/static_assets/header/x.png"></a></td>
              </tr></table></td></tr>
              <tr><td><div data-open-tracking="true"><img src="https://link.mail.beehiiv.com/ss/o/pixel/ho.gif" width="1" height="1" alt=""></div></td></tr>
            </table>
          </td></tr>
          <tr id="content-blocks"><td class="email-card-body">
            <table>
              <tr><td><p><b>In partnership with</b></p><a href="${adLogoHref}"><img width="300" src="https://beehiiv-images-production.s3.amazonaws.com/uploads/ad_network/advertiser/logo/123/atlassian.png" alt=""></a></td></tr>
              <tr><td>
                <table><tr>
                  <td><a href="https://link.mail.beehiiv.com/jb"><img width="180" alt="" src="https://media.beehiiv.com/uploads/jetbrains.png"></a><p>Copyright ©️ 2026 JetBrains s.r.o.</p></td>
                  <td><a href="https://link.mail.beehiiv.com/seeed"><img width="195" alt="" src="https://media.beehiiv.com/uploads/seeed.png"></a></td>
                </tr></table>
              </td></tr>
              <tr><td><p><b>Want something mentioned?</b> email us.</p></td></tr>
              <tr><td><h4><span>We are</span> <b>5,613 </b><span>Rustaceans</span> 🦀</h4></td></tr>
              <tr><td>
                <h1>🚨<br><span style="color:#d1462a;"><b>Issue Highlights</b></span></h1>
                <p>esp-radio reaches 1.0 release candidate</p>
              </td></tr>
              <tr><td>
                <h1>📜<br><span style="color:#d1462a;"><b>Table of Contents</b></span></h1>
                <ol><li><p><a href="#news-article-roundup">News &amp; Article Roundup</a></p></li></ol>
              </td></tr>
              <tr><td>
                <h1>💬<br><span style="color:#d1462a;"><b>Quote of the Issue</b></span></h1>
                <table class="d"><tr><td class="i"><p>Premature optimization is the root of all evil.</p></td></tr><tr><td class="h">Donald Knuth</td></tr></table>
              </td></tr>
              <tr><td>
                <table id="news-article-roundup"><tr><td>
                  <h1>📰<br><span style="color:#d1462a;"><b>News &amp; Article Roundup</b></span></h1>
                  <p><a href="#table-of-contents"><i>Back to Top</i></a></p>
                  <p><span style="background-color:#f5e97a;"><b>Embedded Rust News</b></span><b> </b>📰</p>
                  <ul><li><p><a href="${editorialHref}">esp-radio v1.0.0-rc.0 released</a></p></li></ul>
                </td></tr></table>
              </td></tr>
              <tr><td><p><b>That’s a wrap!</b></p><p><b>- Omar</b></p></td></tr>
              <tr><td><h3>AI made individual PMs faster. Multiplayer mode is still broken.</h3></td></tr>
              <tr><td><a href="${adImgHref}"><img width="630" alt="" src="https://media.beehiiv.com/uploads/ad_banner.png"></a></td></tr>
              <tr><td><p>A PM can summarize research and draft a PRD before lunch.</p></td></tr>
              <tr><td><p><a href="${adTextHref}">Jira Product Discovery</a> helps product teams prioritize ideas.</p></td></tr>
              <tr><td><p><a href="${adCtaHref}"><i>Get Started for Free</i></a></p></td></tr>
            </table>
          </td></tr>
        </table>
      </td></tr>
      <tr><td class="b"><p>Update your email preferences or unsubscribe <a href="https://link.mail.beehiiv.com/unsub">here</a></p><p class="copyright">© 2026 The Embedded Rustacean</p><a href="https://www.beehiiv.com">Powered by beehiiv</a></td></tr>
      </table>
    </body></html>`;

    const plainText = [
      "The Embedded Rustacean Issue #87",
      "",
      "You are reading a plain text version of this post. For the best experience, copy and paste this link in your browser to view the post online:",
      "https://www.theembeddedrustacean.com/p/the-embedded-rustacean-issue-87",
    ].join("\n");

    const res = normalizeEmail({
      html: beehiivHtml,
      text: plainText,
      title: "The Embedded Rustacean Issue #87",
      baseUrl: readOnlineHref,
      budget: EMAIL_BUDGET,
    });

    expect(res.webUrl).toBe("https://www.theembeddedrustacean.com/p/the-embedded-rustacean-issue-87");
    expect(res.rulesApplied).toContain("email.platform.beehiiv@1");

    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    const doc = readDocument(res.materialization.representations);
    const nodes = contentNodes(doc.body);
    const share = nodes.find((n) => n.func === "q.actions");
    expect(share).toMatchObject({
      purpose: "share", sourceFlow: "row",
      items: [
        { purpose: "share", name: "share on facebook", dest: { kind: "url", url: "https://link.mail.beehiiv.com/fb" } },
        { purpose: "share", name: "share on twitter", dest: { kind: "url", url: "https://link.mail.beehiiv.com/x" } },
      ],
    });
    const sponsors = nodes.filter((n) => n.func === "q.aside").filter((n) => n.role === "sponsor");
    expect(sponsors).toHaveLength(3);
    const sponsored = sponsors.flatMap((n) => contentNodes(n.body));
    const sponsorText = sponsored.filter((n) => n.func === "text").map((n) => n.text).join(" ");
    for (const text of ["In partnership with", "JetBrains s.r.o.", "Get Started for Free"]) {
      expect(sponsorText).toContain(text);
    }
    const resources = new Set(sponsored.filter((n) => n.func === "image").map((n) => n.source));
    const sponsorImages = doc.resources.filter((r) => resources.has(r.id)).flatMap((r) =>
      r.variants.flatMap((v) => v.locator.kind === "remote" ? [v.locator.url] : []));
    expect(sponsorImages.map((url) => url.split("/").pop())).toEqual(["atlassian.png", "jetbrains.png", "seeed.png", "ad_banner.png"]);
    const adLinks = sponsored.filter((n) => n.func === "link").flatMap((n) => n.dest.kind === "url" ? [n.dest.url] : []);
    expect(adLinks).toEqual(expect.arrayContaining([adLogoHref, adImgHref, adCtaHref]));
    expect(adLinks).not.toContain(adTextHref);
    expect(adLinks).not.toContain(editorialHref);
    expect(sponsorText).not.toMatch(/Want something mentioned|esp-radio|That’s a wrap/u);
    // A neighbouring heading, unlinked copy and a paragraph mixing a tracked
    // link with prose have no independent evidence for folding the entire row.
    const visible = doc.body.filter((node) => node.func !== "q.aside");
    expect(textContent(visible)).toMatch(/Multiplayer mode is still broken.*A PM can summarize.*Jira Product Discovery helps product teams/u);
    const mixedLink = contentNodes(visible).find((node) => node.func === "link" && node.dest.kind === "url" && node.dest.url === adTextHref);
    expect(mixedLink).toBeDefined();

    const focus = compileReaderPlan(doc, { policy: "focus" });
    const full = compileReaderPlan(doc, { policy: "full" });
    for (const group of [share!, ...sponsors]) {
      expect(focus.projection.decisions).toContainEqual(expect.objectContaining({ node: group.id, disposition: "collapsed" }));
      expect(full.projection.decisions).not.toContainEqual(expect.objectContaining({ node: group.id, disposition: "collapsed" }));
    }
    for (const result of [focus, full]) {
      const mapped = new Set(result.projection.map.flatMap((m) => m.inputs.map((i) => i.node)));
      for (const node of [mixedLink!, ...share!.items, ...sponsored.filter((n) => n.func === "link" || n.func === "image")]) {
        expect(mapped.has(node.id)).toBe(true);
      }
    }
    expect(gfm).not.toContain("December 18, 2026 |");
    expect(gfm).not.toContain("Read online");
    expect(gfm).not.toContain("Back to Top");
    expect(JSON.stringify(doc.resources)).not.toContain("pixel/ho.gif");
    expect(gfm).not.toContain("Powered by beehiiv");
    expect(gfm).not.toContain("# The Embedded Rustacean Issue #87\n\nDecember");
    expect(gfm).toContain("Want something mentioned?");
    expect(gfm).toContain("We are **5,613** Rustaceans");
    expect(gfm).toContain("## 🚨 Issue Highlights");
    expect(gfm).toContain("## 📜 Table of Contents");
    expect(gfm).toContain("## 📰 News & Article Roundup");
    expect(gfm).toContain("### Embedded Rust News 📰");
    expect(gfm).toContain("> Premature optimization is the root of all evil.");
    expect(gfm).toContain("> — *Donald Knuth*");
    expect(gfm).toContain("esp-radio v1.0.0-rc.0 released");
    expect(gfm).toContain("That’s a wrap!");

    // The original fragment now resolves directly to the live heading node.
    const target = nodes.find((n) => n.label === "news-article-roundup");
    expect(target).toMatchObject({ func: "heading", level: 2 });
    expect(nodes.some((n) => n.func === "link" && n.dest.kind === "node" && n.dest.target === target?.id)).toBe(true);
    const h4 = nodes.filter((n) => n.func === "heading").find((n) => n.level === 4);
    expect(h4).toBeDefined();
    const bold = contentNodes(h4!.body).find((n) => n.func === "strong");
    expect(textContent(bold!.body).trim()).toBe("5,613");
  });

  it("preserves Beehiiv welcome emails that have #content-blocks without #header", () => {
    const html = `<!doctype html><html lang="en"><body>
      <table><tr id="content-blocks"><td>
        <table>
          <tr><td><h1>Welcome to The Embedded Rustacean!</h1></td></tr>
          <tr><td><p>Thank you for joining! We are thrilled to have you on board.</p></td></tr>
        </table>
      </td></tr>
      <tr><td class="b"><p>Update your email preferences or unsubscribe <a href="https://link.mail.beehiiv.com/unsub">here</a></p><a href="https://www.beehiiv.com">Powered by beehiiv</a></td></tr>
      </table>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "Welcome to The Embedded Rustacean Newsletter!",
      baseUrl: "quire-mail://mail.beehiiv.com/welcome1",
      budget: EMAIL_BUDGET,
    });

    const gfm = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(gfm).toContain("## Welcome to The Embedded Rustacean!");
    expect(gfm).toContain("Thank you for joining!");
    expect(gfm).not.toContain("Powered by beehiiv");
    expect(gfm).not.toContain("Update your email preferences");
  });

  it("extracts Cooperpress web archive issues (javascriptweekly.com/issues/814) with full issue title and zero SVIX sponsor/masthead logos", () => {
    const html = `<!doctype html><html><head>
      <title>JavaScript Weekly Issue 814: December 8, 2026</title>
      <meta property="og:title" content="JavaScript Weekly Issue 814: December 8, 2026">
      <meta property="og:site_name" content="JavaScript Weekly">
    </head><body>
      <div id="content">
        <div class="preheader">Plus TanStack Oracles, how Miro finally removed AngularJS, and a browser engine that runs in your browser.</div>
        <table class="container" role="presentation"><tr><td>
          <table class="el-splitbar"><tr><td>#814 — December 8, 2026 | <a href="https://javascriptweekly.com/issues/814">Read on the Web</a></td></tr></table>
          <table><tr><td>Together with <a href="https://svix.com"><img src="https://res.cloudinary.com/cpress/svix-logo.png" alt="SVIX" width="140"></a></td></tr></table>
          <table class="el-masthead"><tr><td>JavaScript Weekly <img src="https://res.cloudinary.com/cpress/jsw-logo.png" alt="JS" width="120"></td></tr></table>
          <table class="el-item item"><tr><td>
            <p class="desc"><span class="mainlink"><a href="https://humanwhocodes.com/blog/2026/12/eslint-rust/">Why Not Rewrite ESLint in Rust?</a></span> — As far back as 2021, people have written about Rust being used to 'replace' JavaScript tools, and ESLint's creator keeps getting asked why it hasn't followed suit. He explains that ESLint's plugin ecosystem, its volunteer team, and other things matter more.</p>
            <p class="name">Nicholas C. Zakas</p>
          </td></tr></table>
          <table class="el-item item tag-sponsor"><tr><td>
            <p class="desc"><span class="mainlink"><a href="https://svix.com">Webhooks as a Service</a></span> — Enterprise webhook delivery.</p>
            <p class="name">Svix <span class="som">sponsor</span></p>
          </td></tr></table>
          <table class="el-heading"><tr><td><p>Code &amp; Tools</p></td></tr></table>
          <table class="el-item item"><tr><td>
            <p class="desc"><span class="mainlink"><a href="https://tanstack.com/oracles">TanStack Oracles</a></span> — Type-safe reactive query orchestration across edge runtimes and worker pools.</p>
            <p class="name">Tanner Linsley</p>
          </td></tr></table>
        </td></tr></table>
      </div>
    </body></html>`;

    const outcome = normalizeArticleCapture(
      captureHtml(html, "https://javascriptweekly.com/issues/814"),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    expect(outcome.article.title).toBe("JavaScript Weekly Issue 814: December 8, 2026");
    expect(outcome.article.byline).toBe("JavaScript Weekly");
    expect(outcome.article.materialization.provenance.rulesApplied).toContain(
      "article.site-adapter.cooperpress@1",
    );

    const gfm = outcome.article.materialization.representations.find(
      (r) => r.schema === "agent.gfm.v1",
    )!.content;
    expect(gfm).toContain("### [Why Not Rewrite ESLint in Rust?](https://humanwhocodes.com/blog/2026/12/eslint-rust/)");
    expect(gfm).toContain("## Code & Tools");
    expect(gfm).toContain("### [TanStack Oracles](https://tanstack.com/oracles)");
    expect(gfm).not.toContain("svix-logo.png");
    expect(gfm).not.toContain("jsw-logo.png");
    expect(gfm).not.toContain("Together with");
    expect(gfm).not.toContain("Read on the Web");
    expect(gfm).not.toContain("Webhooks as a Service");
  });

  it("extracts VitePress, Docusaurus, Starlight, and MediaWiki pages with semantic callouts, Shiki code languages, and display MathML", () => {
    const vitepressHtml = `<!doctype html><html><head><meta name="generator" content="VitePress v2.0"></head><body>
      <aside class="VPSidebar">Sidebar nav</aside>
      <div id="VPContent"><main class="main"><div class="vp-doc"><div>
        <h1 id="guide">Markdown Extensions <a class="header-anchor" href="#guide">#</a></h1>
        <p>${"VitePress compiles Markdown files into Vue components with Shiki syntax highlighting and custom containers. ".repeat(3)}</p>
        <div class="tip custom-block"><p class="custom-block-title">Custom Tip</p><p>Always pin your Node version in CI.</p></div>
        <div class="language-ts"><button class="copy">Copy</button><span class="lang">ts</span><pre><code>const x: number = 42;</code></pre></div>
      </div></div></main></div>
    </body></html>`;
    const vp = normalizeArticleCapture(captureHtml(vitepressHtml, "https://vitepress.dev/guide/markdown"));
    expect(vp.ok).toBe(true);
    if (vp.ok) {
      expect(vp.article.materialization.provenance.rulesApplied).toContain("article.site-adapter.vitepress@1");
      const gfm = vp.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
      expect(gfm).toContain("> [!TIP]");
      expect(gfm).toContain("Custom Tip");
      expect(gfm).toContain("```ts\nconst x: number = 42;\n```");
      expect(gfm).not.toContain("Sidebar nav");
    }

    const wikiHtml = `<!doctype html><html><head><meta name="generator" content="MediaWiki 1.48"></head><body>
      <h1 id="firstHeading">Attention (machine learning)</h1>
      <div id="mw-content-text"><div class="mw-parser-output">
        <table class="infobox"><tr><td>Infobox chrome</td></tr></table>
        <p>${"In machine learning, attention is a mechanism that computes soft weights over input tokens. ".repeat(3)}</p>
        <p>Scaled dot-product formula: <span class="mwe-math-element"><math display="block"><mi>A</mi><mo>=</mo><mi>Q</mi><msup><mi>K</mi><mi>T</mi></msup></math></span> where Q and K are matrices.</p>
        <h2>Variants <span class="mw-editsection">[<a href="/w/edit">edit</a>]</span></h2>
        <p>Multi-head attention projects queries and keys across parallel subspaces.</p>
      </div></div>
    </body></html>`;
    const wiki = normalizeArticleCapture(
      captureHtml(wikiHtml, "https://en.wikipedia.org/wiki/Attention_(machine_learning)"),
    );
    expect(wiki.ok).toBe(true);
    if (wiki.ok) {
      expect(wiki.article.title).toBe("Attention (machine learning)");
      expect(wiki.article.materialization.provenance.rulesApplied).toContain(
        "article.site-adapter.mediawiki@1",
      );
      const gfm = wiki.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
      expect(gfm).not.toContain("Infobox chrome");
      expect(gfm).not.toContain("[edit]");
      expect(gfm).toContain("Multi-head attention projects queries");
    }
  });

  it("extracts Stripe engineering blog code editors (aria-hidden CodeEditor.finalCode) and Buttondown emails", () => {
    const stripeHtml = `<!doctype html><html><body>
      <article class="BlogPost">
        <h1 class="BlogPost__title">Designing robust APIs with idempotency</h1>
        <div class="BlogPost__authorList"><span class="BlogPost__authorName">Brandur Leach</span></div>
        <time class="BlogPostDate" datetime="2017-02-22T00:00-08:00">February 22, 2017</time>
        <section class="BlogPost__body">
          <p>${"Network failures leave clients uncertain whether a mutation executed on the remote server. ".repeat(3)}</p>
          <div class="BlogBodyCodeSnippet">
            <div class="CodeEditor" aria-hidden="true" data-js-language-mode="bash">
              <div data-js-target="CodeEditor.finalCode" style="display:none">curl https://api.stripe.com/v1/charges -H "Idempotency-Key: k1"</div>
              <code class="CodeEditor__scrollContainer"><pre class="CodeSyntax">~ curl ...</pre></code>
            </div>
          </div>
        </section>
      </article>
    </body></html>`;
    const stripe = normalizeArticleCapture(captureHtml(stripeHtml, "https://stripe.com/blog/idempotency"));
    expect(stripe.ok).toBe(true);
    if (stripe.ok) {
      expect(stripe.article.byline).toBe("Brandur Leach");
      expect(stripe.article.materialization.provenance.rulesApplied).toContain(
        "article.site-adapter.stripe-blog@1",
      );
      const gfm = stripe.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
      expect(gfm).toContain('```bash\ncurl https://api.stripe.com/v1/charges -H "Idempotency-Key: k1"\n```');
    }

    const bdRes = normalizeEmail({
      html: `<html><body>
        <p><a href="https://buttondown.com/cassidoo/archive/issue-390/">View in browser</a></p>
        <div class="email-body"><p>Welcome to this week's rendezvous with web engineering and developer tools.</p></div>
        <div class="buttondown-footer"><p>Powered by <a href="https://buttondown.com/refer/cassidoo">Buttondown</a></p></div>
      </body></html>`,
      title: "Rendezvous with Cassidoo #390",
      budget: EMAIL_BUDGET,
    });
    expect(bdRes.webUrl).toBe("https://buttondown.com/cassidoo/archive/issue-390/");
    expect(bdRes.rulesApplied).toContain("email.platform.buttondown@1");
    const bdGfm = bdRes.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
    expect(bdGfm).toContain("rendezvous with web engineering");
    expect(bdGfm).not.toContain("Powered by");
  });

  it("extracts arXiv LaTeXML HTML papers and /abs/ landing pages cleanly via built-in adapters", () => {
    const latexmlHtml = `<!doctype html><html><head>
      <title>SafeUMM</title>
    </head><body>
      <article class="ltx_document">
        <h1 class="ltx_title ltx_title_document">SafeUMM: Safety Alignment</h1>
        <div class="ltx_authors"><span class="ltx_personname">Viet Nguyen</span><span class="ltx_personname">Chi Tran</span></div>
        <div class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6><p>Unified multimodal models integrate understanding and generation.</p></div>
        <section class="ltx_section"><h2>Introduction</h2><p>${"Safety alignment across both modalities remains challenging in unified frameworks. ".repeat(3)}</p></section>
      </article>
    </body></html>`;
    const htmlOut = normalizeArticleCapture(captureHtml(latexmlHtml, "https://arxiv.org/html/2612.25141"));
    expect(htmlOut.ok).toBe(true);
    if (htmlOut.ok) {
      expect(htmlOut.article.title).toBe("SafeUMM: Safety Alignment");
      expect(htmlOut.article.byline).toBe("Viet Nguyen, Chi Tran");
      expect(htmlOut.article.materialization.provenance.rulesApplied).toContain(
        "article.site-adapter.arxiv-latexml@1",
      );
      const full = readDocument(htmlOut.article.materialization.representations);
      expect(full.meta.extent).not.toBe("abstract");
      expect(full.meta.companions).toBeUndefined();
    }

    const absHtml = `<!doctype html><html><head>
      <title>[2612.25141] SafeUMM: Safety Alignment</title>
      <meta name="citation_title" content="SafeUMM: Safety Alignment" />
      <meta name="citation_date" content="2026/12/15" />
    </head><body>
      <div id="header">Computer Science &gt; Computer Vision and Pattern Recognition</div>
      <div id="content"><div id="abs">
        <div class="dateline">[Submitted on 15 Dec 2026]</div>
        <h1 class="title mathjax"><span class="descriptor">Title:</span>SafeUMM: Safety Alignment</h1>
        <div class="authors"><span class="descriptor">Authors:</span><a href="https://arxiv.org/search/cs">Viet Nguyen</a>, <a href="https://arxiv.org/search/cs">Chi Tran</a></div>
        <div id="download-button-info" hidden>View a PDF</div>
        <a class="mobile-submission-download" href="/pdf/2612.25141">View PDF</a>
        <blockquote class="abstract mathjax"><span class="descriptor">Abstract:</span>${"Unified multimodal models integrate understanding and generation across tasks cleanly. ".repeat(2)}</blockquote>
      </div></div>
    </body></html>`;
    const absOut = normalizeArticleCapture(captureHtml(absHtml, "https://arxiv.org/abs/2612.25141"));
    expect(absOut.ok).toBe(true);
    if (absOut.ok) {
      expect(absOut.article.title).toBe("SafeUMM: Safety Alignment");
      expect(absOut.article.byline).toBe("Viet Nguyen, Chi Tran");
      expect(absOut.article.publishedAt).toContain("2026-12-15");
      expect(absOut.article.materialization.provenance.rulesApplied).toContain(
        "article.site-adapter.arxiv-abs@1",
      );
      const abstract = readDocument(absOut.article.materialization.representations);
      expect(abstract.meta).toMatchObject({ workKind: "preprint", extent: "abstract",
        companions: [{ kind: "pdf", dest: { kind: "url", url: "https://arxiv.org/pdf/2612.25141" } }] });
      expect(abstract.body).toContainEqual(expect.objectContaining({ func: "q.section", role: "abstract" }));
      expect(abstract.assessments).toContainEqual(expect.objectContaining({ field: "companions", by: "html.publication-pdf" }));
      const gfm = absOut.article.materialization.representations.find((r) => r.schema === "agent.gfm.v1")!.content;
      expect(gfm).not.toContain("Abstract:");
      expect(gfm).not.toContain("Title:");
      expect(gfm).not.toContain("View PDF");
      expect(gfm).toContain("Unified multimodal models integrate");
    }
  });

  it("recovers LaTeXML framed paragraphs without importing active content or diagram labels", () => {
    const box = `<foreignObject><span class="ltx_foreignobject_content"><span class="ltx_minipage">
      <span class="ltx_p" id="para"><span class="ltx_font_typewriter">First line<br>of the example.</span>
      <script>unwanted()</script><a href="https://outside.invalid">Caption.</a></span>
      <span class="ltx_p">Second paragraph.<span hidden>Hidden message</span></span>
      </span></span></foreignObject>`;
    const out = normalizeArticleCapture(captureHtml(`<html><head><title>Article</title></head><body>
      <article class="ltx_document"><h1 class="ltx_title_document">Article</h1>
      <p>The following <a href="#box">example</a> illustrates how to interpret the result.
      Its <a href="#para">first paragraph</a> contains the assumptions used throughout this section.</p>
      <div class="ltx_para"><span class="ltx_inline-block"><svg id="box" class="ltx_picture"><g>${box}</g></svg></span></div>
      <svg class="ltx_picture">${box}${box}</svg>
      <svg><foreignObject><p>Unrelated embedded content</p></foreignObject></svg>
      <p>Discussion following the example.</p></article></body></html>`, "https://arxiv.org/html/2409.12345v1"));
    if (!out.ok) throw new Error("Expected a document");
    const doc = readDocument(out.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const text = writePlainText(doc).text;
    expect(text).toContain("First line of the example. Caption.");
    expect(text.match(/Second paragraph\./gu)).toHaveLength(1);
    expect(text).not.toMatch(/unwanted|Hidden message|Unrelated embedded content/u);
    expect(nodes.filter((n) => n.func === "link").map((n) => n.dest.kind)).toEqual(["node", "node"]);
  });

  it("preserves the address of LaTeXML notes cited more than once", () => {
    const out = normalizeArticleCapture(captureHtml(`<html><head><title>Article</title></head><body>
      <article class="ltx_document"><h1 class="ltx_title_document">Article</h1>
      <p>First occurrence<span id="footnote1" class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup>
      <span class="ltx_note_content">The note with its own published identifier.</span></span>.</p>
      <p>Another reference to the same result<sup><a href="#footnote1">1</a></sup> and a final
      reference<sup><a href="https://arxiv.org/html/2409.12345v1#footnote1">1</a></sup>.</p>
      </article></body></html>`, "https://arxiv.org/html/2409.12345v1"));
    if (!out.ok) throw new Error("Expected a document");
    const nodes = contentNodes(readDocument(out.article.materialization.representations).body);
    const notes = nodes.filter((n) => n.func === "q.footnote");
    expect(notes).toMatchObject([{ label: "footnote1" }]);
    expect(nodes.filter((n) => n.func === "ref").map((n) => n.dest)).toEqual(
      Array(3).fill({ kind: "node", target: notes[0]!.id }),
    );
  });

  it("cleans arXiv LaTeXML TeX spacing, equation tables, footnotes, lists, and figure caps", () => {
    const html = `<!doctype html><html><head><title>LaTeXML Cleanup</title></head><body>
      <article class="ltx_document">
        <h1 class="ltx_title ltx_title_document">LaTeXML Paper Title</h1>
        <div class="ltx_authors">
          <span class="ltx_personname">Noam Shazeer<span class="ltx_note ltx_role_footnotemark"><sup class="ltx_note_mark">1</sup>footnotemark: 1</span><br>Google</span>
        </div>
        <div id="abstract1" class="ltx_abstract">
          <h6 class="ltx_title ltx_title_abstract">\\vskip-21.52771pt</h6>
          <p class="ltx_p">${"This abstract introduces our method clearly and thoroughly across benchmarks. ".repeat(2)}</p>
        </div>
        <section class="ltx_section">
          <h2>Method</h2>
          <p class="ltx_p">ORepE resolves both problems through two key shifts<span class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">1</sup>We argue that this formulation applies broadly.</span></span></span>:</p>
          <ol class="ltx_enumerate">
            <li class="ltx_item"><span class="ltx_tag ltx_tag_item">1.</span><div class="ltx_para"><p class="ltx_p">Entity-targeted judgment stimuli pair narratives cleanly.</p></div></li>
            <li class="ltx_item"><span class="ltx_tag ltx_tag_item">2.</span><div class="ltx_para"><p class="ltx_p">Gradients rather than activations isolate directions.</p></div></li>
          </ol>
          <table id="S2.E1" class="ltx_equation ltx_eqn_table">
            <tbody><tr class="ltx_equation ltx_eqn_row ltx_align_baseline">
              <td class="ltx_eqn_cell ltx_eqn_center_padleft"></td>
              <td class="ltx_eqn_cell ltx_align_center"><math id="S2.E1.m1" display="block"><semantics><mrow><mi>J</mi><mo>=</mo><mfrac><msub><mi>V</mi><mi>∞</mi></msub><mrow><mi>n</mi><mi>D</mi></mrow></mfrac><mo>,</mo></mrow><annotation encoding="application/x-tex">J=\\frac{V_{\\infty}}{nD},</annotation></semantics></math></td>
              <td class="ltx_eqn_cell ltx_eqn_center_padright"></td>
              <td class="ltx_eqn_cell ltx_eqn_eqno"><span class="ltx_tag ltx_tag_equation">(1)</span></td>
            </tr></tbody>
          </table>
          <table id="S2.E2" class="ltx_equationgroup ltx_eqn_table">
            <tbody>
              <tr class="ltx_eqn_row"><td class="ltx_eqn_cell"><math display="block"><semantics><annotation encoding="application/x-tex">a = b + c</annotation></semantics></math></td><td rowspan="2" class="ltx_eqn_cell ltx_eqn_eqno"><span class="ltx_tag ltx_tag_equationgroup">(2)</span></td></tr>
              <tr class="ltx_eqn_row"><td class="ltx_eqn_cell"><math display="block"><semantics><annotation encoding="application/x-tex">d = e + f</annotation></semantics></math></td></tr>
            </tbody>
          </table>
          <figure id="S2.F1" class="ltx_figure">
            <img src="2409.12345v1/Thin_Disc_Original.png" class="ltx_graphics" width="234" height="180" alt="Refer to caption">
            <figcaption class="ltx_caption">Figure 1: Thrust coefficient.</figcaption>
          </figure>
          <figure id="S3.F6" class="ltx_figure">
            <div class="ltx_flex_figure">
              <div class="ltx_flex_cell"><figure id="S3.F6.sf1" class="ltx_figure ltx_figure_panel"><img src="2409.12345v1/a.png" class="ltx_graphics" width="234" height="154" alt=""><figcaption>(a) Lift curve</figcaption></figure></div>
              <div class="ltx_flex_cell"><figure id="S3.F6.sf2" class="ltx_figure ltx_figure_panel"><img src="2409.12345v1/b.png" class="ltx_graphics" width="234" height="154" alt=""><figcaption>(b) Drag curve</figcaption></figure></div>
            </div>
            <figcaption class="ltx_caption">Figure 6: Polar curves.</figcaption>
          </figure>
        </section>
      </article>
    </body></html>`;

    const out = normalizeArticleCapture(captureHtml(html, "https://arxiv.org/html/2409.12345"));
    expect(out.ok).toBe(true);
    if (!out.ok) return;

    expect(out.article.byline).toBe("Noam Shazeer");
    const doc = readDocument(out.article.materialization.representations);
    const gfm = out.article.materialization.representations.find(
      (r) => r.schema === "agent.gfm.v1",
    )!.content;

    expect(gfm).not.toContain("\\vskip");
    expect(gfm).toContain("## Abstract");
    expect(gfm).not.toContain("footnotemark");
    expect(gfm).toContain("shifts[^1]:");
    expect(gfm).toContain("[^1]: We argue that this formulation");

    const nodes = contentNodes(doc.body);
    expect(nodes.filter((n) => n.func === "table")).toHaveLength(0);
    const displayMaths = nodes.filter((n) => n.func === "math.equation" && n.block);
    expect(displayMaths).toHaveLength(2);
    const tex = texForms(displayMaths);
    expect(displayMaths).toMatchObject([
      { numberText: "(1)", agreement: "unverified", forms: [
        { format: "tex" }, { format: "mathml", value: expect.stringContaining("<mfrac>") },
      ] },
      { numberText: "(2)", agreement: "single" },
    ]);
    expect(tex[0]).toContain("J=\\frac");
    expect(tex[1]).toContain("\\begin{aligned}");
    expect(tex.join(" ")).not.toContain("\\tag");
    expect(gfm).toContain("(1)");
    expect(gfm).toContain("(2)");

    const note = nodes.find((n) => n.func === "q.footnote");
    expect(note).toBeDefined();
    expect(nodes.find((n) => n.func === "ref" && n.kind === "footnote")).toMatchObject({
      dest: { kind: "node", target: note!.id },
    });
    expect(nodes.find((n) => n.func === "enum")?.items).toHaveLength(2);
    expect(gfm).not.toMatch(/1\.\s+1\./u);

    const figures = nodes.filter((n) => n.func === "figure");
    expect(figures.length).toBeGreaterThanOrEqual(3);
    const image = contentNodes(figures[0]!.body).find((n) => n.func === "image");
    expect(image).toBeDefined();
    expect(image?.sourceBox?.widthPx).toBeUndefined();
    expect(image?.sourceBox?.maxWidthPx).toBeUndefined();
    expect(figures.some((f) => textContent(f.caption ?? []).includes("(a)"))).toBe(true);
    expect(figures.some((f) => textContent(f.caption ?? []).includes("(b)"))).toBe(true);
  });

  it("keeps inline math inline in arXiv LaTeXML algorithms, table cells, and footnotes", () => {
    const html = `<!doctype html><html><head><title>Inline Math</title></head><body>
      <article class="ltx_document">
        <h1 class="ltx_title ltx_title_document">Inline Math in Flow Containers</h1>
        <section class="ltx_section">
          <h2>Method</h2>
          <p class="ltx_p">We follow Algorithm <a href="#alg1">1</a> across multiple teachers<span class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">1</sup>For <math display="inline"><semantics><annotation encoding="application/x-tex">d_k = 64</annotation></semantics></math> we scale.</span></span></span> and evaluate carefully on every benchmark.</p>
          <figure id="alg1" class="ltx_float ltx_float_algorithm">
            <figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_float"><span class="ltx_text ltx_font_bold">Algorithm 1</span> </span> Training loop</figcaption>
            <div class="ltx_listing">
              <div class="ltx_listingline"><span class="ltx_tag ltx_tag_listingline">1:</span><span class="ltx_text ltx_font_bold">while</span> training <span class="ltx_text ltx_font_bold">do</span></div>
              <div class="ltx_listingline"><span class="ltx_tag ltx_tag_listingline">2:</span><span class="ltx_text">\u2003\u2002</span><span class="ltx_text ltx_font_bold">for</span> <math display="inline"><semantics><annotation encoding="application/x-tex">n</annotation></semantics></math> teachers <span class="ltx_text ltx_font_bold">do</span></div>
              <div class="ltx_listingline"><span class="ltx_tag ltx_tag_listingline">3:</span><span class="ltx_text">\u2003\u2003\u2003</span>Student <math display="inline"><semantics><annotation encoding="application/x-tex">\\theta</annotation></semantics></math></div>
            </div>
          </figure>
          <figure class="ltx_table">
            <table class="ltx_tabular">
              <thead><tr><th>AJB (<math display="inline"><semantics><annotation encoding="application/x-tex">K{=}4</annotation></semantics></math>)</th></tr></thead>
              <tbody><tr><td><math display="inline"><semantics><annotation encoding="application/x-tex">10^{-4}</annotation></semantics></math></td></tr></tbody>
            </table>
          </figure>
        </section>
      </article>
    </body></html>`;

    const out = normalizeArticleCapture(captureHtml(html, "https://arxiv.org/html/2612.10977v1"));
    expect(out.ok).toBe(true);
    if (!out.ok) return;

    const doc = readDocument(out.article.materialization.representations);
    const nodes = contentNodes(doc.body);
    const allMaths = nodes.filter((n) => n.func === "math.equation");
    expect(allMaths.filter((m) => m.block)).toHaveLength(0);
    expect(texForms(allMaths)).toEqual(expect.arrayContaining(["d_k = 64", "\\theta", "n", "K{=}4", "10^{-4}"]));

    const algorithm = nodes.filter((n) => n.func === "figure").find((n) => n.kind === "algorithm" && n.label === "alg1");
    expect(algorithm).toBeDefined();
    expect(nodes.some((n) => n.func === "link" && n.dest.kind === "node" && n.dest.target === algorithm!.id)).toBe(true);
    expect(textContent(algorithm!.caption ?? []).replace(/\s+/gu, " ")).toBe("Algorithm 1 Training loop");
    expect(contentNodes(algorithm!.caption ?? []).find((n) => n.func === "strong")).toMatchObject({
      body: [{ func: "text", text: "Algorithm 1" }],
    });
    const tex = (value: string) => ({ func: "math.equation", block: false, forms: [{ format: "tex", value }] });
    const text = (value: string) => ({ func: "text", text: value });
    const strong = (value: string) => ({ func: "strong", body: [text(value)] });
    expect(algorithm!.body).toMatchObject([
      { func: "par", role: "algorithm-line", numberText: "1:", indent: 0, body: [
        strong("while"), text(" training "), strong("do"),
      ] },
      { func: "par", role: "algorithm-line", numberText: "2:", indent: 1, body: [
        strong("for"), text(" "), tex("n"), text(" teachers "), strong("do"),
      ] },
      { func: "par", role: "algorithm-line", numberText: "3:", indent: 2, body: [
        text("Student "), tex("\\theta"),
      ] },
    ]);
    const tableCells = nodes.filter((n) => n.func === "table.cell");
    expect(tableCells).toHaveLength(2);
    expect(tableCells[0]?.body).toMatchObject([{ func: "par", body: [text("AJB ("), tex("K{=}4"), text(")")] }]);
    expect(tableCells[1]?.body).toMatchObject([{ func: "par", body: [tex("10^{-4}")] }]);
    const footnote = nodes.find((n) => n.func === "q.footnote");
    expect(footnote?.body).toMatchObject([{ func: "par", body: [text("For "), tex("d_k = 64"), text(" we scale.")] }]);
  });

  it("preserves resizebox tables, multi-subtable captions, booktabs headers, and highlights", () => {
    const html = `<!doctype html><html><head><title>LaTeXML Tables</title></head><body>
      <article class="ltx_document">
        <h1 class="ltx_title ltx_title_document">Complex LaTeXML Tables</h1>
        <section class="ltx_section">
          <h2>Results</h2>
          <p class="ltx_p">We summarize video transfer, additional applications, and ablation configurations in the tables below.</p>
          <figure id="S4.T1" class="ltx_table">
            <figcaption class="ltx_caption">Table 1: Scaled table.</figcaption>
            <div class="ltx_inline-block ltx_transformed_outer">
              <span class="ltx_transformed_inner" style="transform:scale(0.8);">
                <table class="ltx_tabular">
                  <thead><tr><th class="ltx_td ltx_align_left ltx_th_column">Model</th><th class="ltx_td ltx_align_right ltx_th_column">Score</th><th class="ltx_td ltx_align_right ltx_th_column">Alt</th></tr></thead>
                  <tbody><tr><th class="ltx_td ltx_align_left ltx_th_row">HOPD</th><td class="ltx_td ltx_align_right"><span class="ltx_text ltx_font_bold">96.7</span></td><td class="ltx_td ltx_align_right"><span class="ltx_text ltx_underline">94.2</span></td></tr></tbody>
                </table>
              </span>
            </div>
          </figure>
          <figure id="S4.T4" class="ltx_table">
            <figcaption class="ltx_caption">Table 4: Additional applications.</figcaption>
            <div class="ltx_flex_figure">
              <div class="ltx_flex_cell">
                <div class="ltx_block ltx_figure_panel">
                  <p class="ltx_p">(a) RL</p>
                  <table class="ltx_tabular">
                    <thead><tr><th class="ltx_td ltx_align_left">Method</th><th class="ltx_td ltx_align_right">HPS</th></tr></thead>
                    <tbody><tr><th class="ltx_td ltx_th_row">HOPD</th><td class="ltx_td ltx_align_right">0.48</td></tr></tbody>
                  </table>
                </div>
              </div>
              <div class="ltx_flex_cell">
                <div class="ltx_block ltx_figure_panel">
                  <p class="ltx_p">(b) Few-step distillation</p>
                  <table class="ltx_tabular">
                    <thead><tr><th class="ltx_td ltx_align_left">Method</th><th class="ltx_td ltx_align_right">NFE</th></tr></thead>
                    <tbody><tr><th class="ltx_td ltx_th_row">HOPD</th><td class="ltx_td ltx_align_right">8</td></tr></tbody>
                  </table>
                </div>
              </div>
            </div>
          </figure>
          <figure id="A1.T1" class="ltx_table">
            <figcaption class="ltx_caption">Table S1: Single-row booktabs header.</figcaption>
            <table class="ltx_tabular">
              <tbody>
                <tr><td class="ltx_td ltx_border_tt">Setting</td><td class="ltx_td ltx_align_right ltx_border_tt">Steps</td></tr>
                <tr><td class="ltx_td ltx_border_t">Video</td><td class="ltx_td ltx_align_right ltx_border_t">800</td></tr>
              </tbody>
            </table>
          </figure>
          <figure id="A1.T2" class="ltx_table">
            <figcaption class="ltx_caption">Table S2: Two-row booktabs header.</figcaption>
            <table class="ltx_tabular">
              <tbody>
                <tr><th class="ltx_td ltx_th_row ltx_border_tt"></th><td class="ltx_td ltx_align_center ltx_border_tt" colspan="2">HPDv2</td></tr>
                <tr><th class="ltx_td ltx_th_row">Method</th><td class="ltx_td ltx_align_right ltx_border_t">HPS</td><td class="ltx_td ltx_align_right ltx_border_t">IR</td></tr>
                <tr><th class="ltx_td ltx_th_row ltx_border_t">HOPD</th><td class="ltx_td ltx_align_right ltx_border_t">0.48</td><td class="ltx_td ltx_align_right ltx_border_t">1.33</td></tr>
              </tbody>
            </table>
          </figure>
        </section>
      </article>
    </body></html>`;

    const out = normalizeArticleCapture(captureHtml(html, "https://arxiv.org/html/2612.10977v1"));
    expect(out.ok).toBe(true);
    if (!out.ok) return;

    const doc = readDocument(out.article.materialization.representations);
    expect(doc.provenance.filter((e) => e.reason?.endsWith(".table"))).toEqual([]);
    const nodes = contentNodes(doc.body);
    const tables = nodes.filter((n) => n.func === "table");
    const figures = nodes.filter((n) => n.func === "figure");
    expect(tables).toHaveLength(5);
    const [t1, t4a, t4b, s1, s2] = tables;

    // The scaled wrapper must not change inline emphasis, alignment or row scope.
    expect(tableCaption(figures, t1!)).toBe("Table 1: Scaled table.");
    expect(t1!.headRows).toBe(1);
    expect(t1!.cells.filter((c) => c.y === 0)).toMatchObject([
      { scope: "col", align: "left" },
      { scope: "col", align: "right" },
      { scope: "col", align: "right" },
    ]);
    const row = t1!.cells.filter((c) => c.y === 1);
    expect(row[0]).toMatchObject({ header: true, scope: "row", align: "left" });
    expect(row[1]?.body).toMatchObject([
      { func: "par", body: [{ func: "strong", body: [{ func: "text", text: "96.7" }] }] },
    ]);
    expect(row[2]?.body).toMatchObject([
      { func: "par", body: [{ func: "q.span", meaning: "insert", body: [{ func: "text", text: "94.2" }] }] },
    ]);

    expect(tableCaption(figures, t4a!)).toBe("(a) RL");
    expect(tableCaption(figures, t4b!)).toBe("(b) Few-step distillation");
    expect(textContent(doc.body)).toContain("Table 4: Additional applications.");
    expect(s1).toMatchObject({ headRows: 1, rows: 2, footRows: 0 });
    expect(s1!.cells.filter((c) => c.y === 0)).toMatchObject([
      { header: true, scope: "col" }, { header: true, scope: "col" },
    ]);
    expect(s2).toMatchObject({ headRows: 2, rows: 3, footRows: 0 });
    expect(s2!.cells.filter((c) => c.y === 0)).toMatchObject([
      { header: true, scope: "col", colspan: 1 },
      { header: true, scope: "colgroup", colspan: 2 },
    ]);
    expect(s2!.cells.find((c) => c.y === 2 && c.x === 0)).toMatchObject({ header: true, scope: "row" });
  });

  it("extracts non-listingline arXiv LaTeXML algorithms (list, tabular, and paragraph/br forms)", () => {
    const html = `<!doctype html><html><head><title>Algorithm Variants</title></head><body>
      <article class="ltx_document">
        <h1 class="ltx_title ltx_title_document">Algorithm Variants</h1>
        <section class="ltx_section">
          <h2>Algorithms</h2>
          <p class="ltx_p">We test <a href="#alg-list">Algorithm 1</a>, <a href="#alg-table">Algorithm 2</a>, and <a href="#alg-para">Algorithm 3</a> side by side in one document to make sure each converts cleanly to an algorithm node.</p>
          <figure id="alg-list" class="ltx_float ltx_float_algorithm">
            <figcaption class="ltx_caption">Algorithm 1: List-based loop</figcaption>
            <ol class="ltx_enumerate">
              <li class="ltx_item">
                <span class="ltx_tag ltx_tag_item">1:</span>
                <div class="ltx_para"><span class="ltx_text ltx_font_bold">for</span> each batch <span class="ltx_text ltx_font_bold">do</span></div>
                <ol class="ltx_enumerate">
                  <li class="ltx_item">
                    <span class="ltx_tag ltx_tag_item">2:</span>
                    <div class="ltx_para">Update <math display="inline"><semantics><annotation encoding="application/x-tex">\\theta</annotation></semantics></math></div>
                  </li>
                </ol>
              </li>
            </ol>
          </figure>
          <figure id="alg-table" class="ltx_float ltx_float_algorithm">
            <figcaption class="ltx_caption">Algorithm 2: Tabular pseudocode</figcaption>
            <table class="ltx_tabular">
              <tbody>
                <tr><td>1:</td><td><span class="ltx_text ltx_font_bold">if</span> ready <span class="ltx_text ltx_font_bold">then</span></td></tr>
                <tr><td>2:</td><td style="padding-left: 1.5em;">return output</td></tr>
              </tbody>
            </table>
          </figure>
          <div id="alg-para" class="ltx_algorithm">
            <p class="ltx_p"><span class="ltx_text">1:</span> Initialize <math display="inline"><semantics><annotation encoding="application/x-tex">x_0</annotation></semantics></math><br /><span class="ltx_text">2:</span> \u2003Step forward</p>
          </div>
        </section>
      </article>
    </body></html>`;

    const out = normalizeArticleCapture(captureHtml(html, "https://arxiv.org/html/2612.99999v1"));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const doc = readDocument(out.article.materialization.representations);
    const algorithms = contentNodes(doc.body).filter((n) => n.func === "figure").filter((n) => n.kind === "algorithm");
    expect(algorithms.map((n) => n.label)).toEqual(["alg-list", "alg-table", "alg-para"]);
    for (const algorithm of algorithms) {
      expect(algorithm.body).toMatchObject([
        { func: "par", role: "algorithm-line", numberText: "1:", indent: 0 },
        { func: "par", role: "algorithm-line", numberText: "2:", indent: 1 },
      ]);
    }
  });

  it("preserves nested tabular data, caption-only figure.ltx_table, and broadened booktabs headers without false positives", () => {
    const html = `<!doctype html><html><head><title>Table Edge Cases</title></head><body>
      <article class="ltx_document">
        <h1 class="ltx_title ltx_title_document">Table Edge Cases</h1>
        <section class="ltx_section">
          <h2>Results</h2>
          <p class="ltx_p">These tables cover nested makecell tabulars, captionof table figures, bottom-ruled booktabs headers, single-rule headers, tbody th_column headers, and plain ruled grids.</p>
          <figure id="nested-tbl" class="ltx_table">
            <figcaption class="ltx_caption">Table 1: Nested tabular.</figcaption>
            <table class="ltx_tabular">
              <thead><tr><th>Model</th><th>Score</th></tr></thead>
              <tbody>
                <tr>
                  <td><table class="ltx_tabular"><tbody><tr><td>Alpha</td></tr><tr><td>(v2)</td></tr></tbody></table></td>
                  <td>91.2</td>
                </tr>
              </tbody>
            </table>
          </figure>
          <figure id="A7.T6" class="ltx_table">
            <figcaption class="ltx_caption">Table 2: Detached caption table.</figcaption>
          </figure>
          <div class="ltx_para">
            <table class="ltx_tabular">
              <tbody>
                <tr><td class="ltx_td ltx_border_tt">Task</td><td class="ltx_td ltx_border_tt">Prompt</td></tr>
                <tr><td class="ltx_td ltx_border_b">Role</td><td class="ltx_td ltx_border_b">Sub</td></tr>
                <tr><td class="ltx_td">Choice</td><td class="ltx_td">Pick A</td></tr>
              </tbody>
            </table>
          </div>
          <figure id="S4.T2" class="ltx_table">
            <figcaption class="ltx_caption">Table 3: Single midrule header.</figcaption>
            <table class="ltx_tabular">
              <tbody>
                <tr><th class="ltx_td ltx_th_row">Param</th><td class="ltx_td">Case 1</td></tr>
                <tr><th class="ltx_td ltx_th_row ltx_border_t">Drag</th><td class="ltx_td ltx_border_t">0.12</td></tr>
                <tr><th class="ltx_td ltx_th_row">Lift</th><td class="ltx_td">0.84</td></tr>
              </tbody>
            </table>
          </figure>
          <figure id="S4.T3" class="ltx_table">
            <figcaption class="ltx_caption">Table 4: Column header cells in tbody.</figcaption>
            <table class="ltx_tabular">
              <tbody>
                <tr><td class="ltx_td"></td><th class="ltx_td ltx_th_column">Mean</th><th class="ltx_td ltx_th_column">Std</th></tr>
                <tr><th class="ltx_td ltx_th_row">Ours</th><td class="ltx_td">1.0</td><td class="ltx_td">0.1</td></tr>
              </tbody>
            </table>
          </figure>
          <figure id="plain-grid" class="ltx_table">
            <figcaption class="ltx_caption">Table 5: Plain all-ruled grid.</figcaption>
            <table class="ltx_tabular">
              <tbody>
                <tr><td class="ltx_td">A</td><td class="ltx_td">1</td></tr>
                <tr><td class="ltx_td ltx_border_t">B</td><td class="ltx_td ltx_border_t">2</td></tr>
                <tr><td class="ltx_td ltx_border_t">C</td><td class="ltx_td ltx_border_t">3</td></tr>
              </tbody>
            </table>
          </figure>
        </section>
      </article>
    </body></html>`;

    const out = normalizeArticleCapture(captureHtml(html, "https://arxiv.org/html/2612.88888v1"));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const doc = readDocument(out.article.materialization.representations);
    expect(doc.diagnostics.some((d) => d.code === "FIGURE_WITHOUT_SUPPORTED_MEDIA")).toBe(false);
    expect(doc.provenance.filter((e) => e.reason?.endsWith(".table"))).toEqual([]);
    const nodes = contentNodes(doc.body);
    const tables = nodes.filter((n) => n.func === "table");
    const figures = nodes.filter((n) => n.func === "figure");
    expect(tables).toHaveLength(5);
    expect(nodes.map((n) => n.label)).toContain("A7.T6");
    const nestedCell = tables[0]!.cells.find((c) => c.x === 0 && c.y === 1);
    expect(textContent(nestedCell!.body)).toContain("Alpha");
    expect(textContent(nestedCell!.body)).toContain("(v2)");
    expect(tableCaption(figures, tables[1]!)).toBe("Table 2: Detached caption table.");
    expect(tables[1]).toMatchObject({ headRows: 2, rows: 3, footRows: 0 });
    expect(tables[2]).toMatchObject({ headRows: 1, rows: 3, footRows: 0 });
    expect(tables[3]).toMatchObject({ headRows: 1, rows: 2, footRows: 0 });
    expect(tables[3]!.cells.filter((c) => c.y === 0).every((c) => c.header)).toBe(true);
    // All-ruled grids do not imply a header.
    expect(tables[4]).toMatchObject({ headRows: 0, rows: 3, footRows: 0 });
  });
});
