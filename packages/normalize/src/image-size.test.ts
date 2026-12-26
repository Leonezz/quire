import { createHash } from "node:crypto";
import { compileReaderPlan, writePlainText, type ContentDocument } from "@read/content";
import { describe, expect, it } from "vitest";
import { applyAgentExtractionSpec } from "./agent-extract";
import { normalizeArticleCapture } from "./article";
import { contentFromHtml } from "./content-html";
import { contentNodes, readDocument } from "./content-test";
import { normalizeEmail } from "./email";

function imageUses(document: ContentDocument) {
  const resources = new Map(document.resources.map((r) => [r.id, r.variants[0]!]));
  return new Map(contentNodes(document.body).filter((n) => n.func === "image").map((image) => [
    image.alt, { box: image.sourceBox, variant: resources.get(image.source) },
  ]));
}

describe("image dimensions", () => {
  it("retains declared color-scheme renditions without merging other uses of the same fallback", () => {
    const html = `<p>
      <picture>
        <source type="image/jxl" media="(prefers-color-scheme: dark)" srcset="skip.jxl">
        <source media="(min-width: 640px)" srcset="crop.jpg">
        <source media="(prefers-color-scheme: dark)" srcset="javascript:void(0)">
        <source type="image/webp" media="(prefers-color-scheme: dark)" srcset="a.webp 1x, b.webp 2x">
        <source media="(prefers-color-scheme:dark)" srcset="ignored.png">
        <source media="screen and (prefers-color-scheme: LIGHT)" srcset="c.png">
        <img src="default.png" class="icon" alt="Open">
      </picture>
      <img src="default.png" alt="Same URL">
      <picture><source srcset="generic.png"><source media="(prefers-color-scheme: dark)" srcset="never.png">
        <img src="default.png" alt="First matching source wins"></picture>
    </p>`;
    const budget = { maxDepth: 40, maxNodes: 500, maxOutputBytes: 100_000 };
    const baseUri = "https://x.test/a/";
    const { document, rulesApplied } = contentFromHtml({ html, baseUri, ...budget, outputBudgetErrorCode: "TOO_LONG" });
    expect(rulesApplied).toContain("html.picture-color-scheme@1");
    const variants = [
      { locator: { kind: "remote", url: baseUri + "default.png" } },
      { theme: "dark", mime: "image/webp", density: 2, locator: { kind: "remote", url: baseUri + "b.webp" } },
      { theme: "light", locator: { kind: "remote", url: baseUri + "c.png" } },
    ];
    expect(document.resources).toMatchObject([{ variants }, { variants: [variants[0]] }]);
    const ops = compileReaderPlan(document).plan.ops.filter((op) => op.op === "image");
    expect(ops).toHaveLength(3);
    expect(ops[0]?.size).toBe("glyph-s");
    expect(ops[1]?.asset).not.toBe(ops[0]?.asset);
    expect(ops[2]?.asset).toBe(ops[1]?.asset);
    const email = normalizeEmail({ title: "Test", html, baseUrl: baseUri, budget });
    expect(readDocument(email.materialization.representations).resources[0]?.variants).toMatchObject(variants);
    const bytes = new TextEncoder().encode(`<html><head><title>Charts</title></head><body><article>
      <h1>Charts</h1><p>${"A full article describing how the instrument works. ".repeat(20)}</p>
      <figure><picture><source media="(prefers-color-scheme: dark)" srcset="contrast.png">
        <img src="chart.png" alt="Measurements"></picture><figcaption>Recorded in May</figcaption></figure>
      </article></body></html>`);
    const web = normalizeArticleCapture({
      budget: { ...budget, maxBytes: 100_000 },
      capture: { baseLocator: baseUri, bytes, contentIdentity: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType: "text/html" },
    });
    expect(web.ok).toBe(true);
    if (web.ok) expect(readDocument(web.article.materialization.representations).resources[0]?.variants).toMatchObject([
      { locator: { url: baseUri + "chart.png" } }, { theme: "dark", locator: { url: baseUri + "contrast.png" } },
    ]);
  });

  it("carries declared pixel width and height into the reader image node, ignoring percentages", () => {
    const html = `<html><head><title>T</title></head><body><article><h1>T</h1><p>${"Body text about diagrams. ".repeat(15)}</p><p><img src="https://x.test/a.png" alt="A" width="800" height="450"><img src="https://x.test/b.png" alt="B" width="100%"></p></article></body></html>`;
    const bytes = new TextEncoder().encode(html);
    const result = normalizeArticleCapture({ budget: { maxBytes: 8e6, maxDepth: 100, maxNodes: 100000, maxOutputBytes: 8e6 }, capture: { baseLocator: "https://x.test/post", bytes, contentIdentity: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType: "text/html" } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const document = readDocument(result.article.materialization.representations);
    const images = imageUses(document);
    expect(images.get("A")).toMatchObject({
      box: { widthPx: 800, heightPx: 450 },
      variant: { locator: { kind: "remote", url: "https://x.test/a.png" } },
    });
    expect(images.get("B")?.box).toBeUndefined();
    expect(images.get("B")?.variant?.locator).toEqual({ kind: "remote", url: "https://x.test/b.png" });
    const { plan } = compileReaderPlan(document);
    const ops = plan.ops.filter((op) => op.op === "image");
    expect(ops).toMatchObject([{ size: "bounded", maxPx: 800, widthPx: 800, heightPx: 450 }, { size: "natural" }]);
  });

  it("captures display width limits from single-sided HTML width and inline style width/max-width caps", () => {
    const html = `<html><head><title>T</title></head><body><article><h1>T</h1><p>${"Body text about newsletters and retina icons. ".repeat(15)}</p><p><img src="https://x.test/logo.png" alt="Logo" width="120"></p><p><img src="https://x.test/styled.png" alt="Styled" width="600" height="200" style="width: 110px; max-width: 100%"></p><figure style="max-width: 96px"><img src="https://x.test/badge.png" alt="Badge"></figure></article></body></html>`;
    const bytes = new TextEncoder().encode(html);
    const result = normalizeArticleCapture({
      budget: { maxBytes: 8e6, maxDepth: 100, maxNodes: 100000, maxOutputBytes: 8e6 },
      capture: {
        baseLocator: "https://x.test/post",
        bytes,
        contentIdentity: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        mediaType: "text/html",
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const images = imageUses(readDocument(result.article.materialization.representations));
    expect(images.get("Logo")?.box?.maxWidthPx).toBe(120);
    expect(images.get("Styled")).toMatchObject({
      box: { heightPx: 200, maxWidthPx: 110, widthPx: 600 },
      variant: { locator: { kind: "remote", url: "https://x.test/styled.png" } },
    });
    expect(images.get("Badge")?.box?.maxWidthPx).toBe(96);
  });

  it("propagates ancestor cell/div caps, <style> rules, Tailwind width utilities, CSS ex/rem units, and Retina DPR markers", () => {
    const html = `<html><head><title>Geometry Chain</title><style>
      .brand-wordmark { width: 144px; }
      @media (max-width: 600px) { .brand-wordmark { width: 64px; } }
    </style></head><body><article><h1>Geometry Chain</h1>
      <p>${"Detailed prose about deterministic image display geometry across web and email layouts. ".repeat(12)}</p>
      <div class="brand-wordmark"><a href="https://svix.example"><img src="https://x.test/svix.svg" alt="SVIX" style="width: 100%"></a></div>
      <div class="w-24 md:w-32"><img src="https://x.test/icon-512.png" alt="TailwindIcon" width="512" height="512"></div>
      <p><img src="https://x.test/math.svg" alt="MathSvg" style="width: 18.5ex"></p>
      <p><img src="https://x.test/retina@2x.png" alt="RetinaUrl"></p>
      <p><img srcset="https://x.test/card-1x.png 1x, https://x.test/card-3x.png 3x" alt="SrcsetDpr"></p>
    </article></body></html>`;
    const bytes = new TextEncoder().encode(html);
    const result = normalizeArticleCapture({
      budget: { maxBytes: 8e6, maxDepth: 100, maxNodes: 100000, maxOutputBytes: 8e6 },
      capture: {
        baseLocator: "https://x.test/post",
        bytes,
        contentIdentity: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
        mediaType: "text/html",
      },
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const document = readDocument(result.article.materialization.representations);
    const images = imageUses(document);
    expect(images.get("SVIX")?.box?.maxWidthPx).toBe(144);
    expect(images.get("TailwindIcon")?.box).toMatchObject({ widthPx: 512, heightPx: 512, maxWidthPx: 128 });
    expect(images.get("MathSvg")?.box?.maxWidthPx).toBe(148);
    expect(images.get("RetinaUrl")?.variant?.density).toBe(2);
    expect(images.get("SrcsetDpr")?.variant?.density).toBe(3);
    const { plan } = compileReaderPlan(document);
    expect(plan.ops.filter((op) => op.op === "image")).toMatchObject([
      { size: "bounded", maxPx: 144 }, { size: "bounded", maxPx: 128 }, { size: "bounded", maxPx: 148 },
      { density: 2 }, { density: 3 },
    ]);
  });

  it("preserves <td> and <style> width caps across email layout-table unwrapping and agent email recipe extraction", () => {
    const emailHtml = `<!doctype html><html><head><style>
      .masthead-logo { max-width: 120px; }
    </style></head><body>
      <div class="preheader" style="display:none">Plus TanStack Oracles and hidden preheader preview text.</div>
      <table class="container" role="presentation" width="600">
        <tr><td><a href="https://javascriptweekly.com/issues/814">Read on the Web</a></td></tr>
        <tr><td width="150">Together with <a href="https://svix.com"><img src="https://x.test/svix.png" alt="SVIX" style="width: 100%"></a></td></tr>
        <tr><td><div class="masthead-logo"><img src="https://x.test/jsw.svg" alt="JS"></div></td></tr>
        <tr><td><p>${"Why Not Rewrite ESLint in Rust? As far back as 2021, people have written about Rust replacing JS tooling. ".repeat(8)}</p></td></tr>
      </table>
    </body></html>`;

    const emailNormalized = normalizeEmail({
      html: emailHtml,
      title: "Why ESLint isn't being rewritten in Rust",
      baseUrl: "https://javascriptweekly.com/issues/814",
      budget: { maxDepth: 100, maxNodes: 100000, maxOutputBytes: 4e6 },
    });
    const agentApplied = applyAgentExtractionSpec({
      bytes: new TextEncoder().encode(emailHtml),
      url: "https://javascriptweekly.com/issues/814",
      fallbackTitle: "Why ESLint isn't being rewritten in Rust",
      spec: {
        mode: "recipe",
        rootSelectors: ["table.container"],
      },
      budget: { maxBytes: 8e6, maxDepth: 100, maxNodes: 100000, maxOutputBytes: 4e6 },
    });
    expect(agentApplied.ok).toBe(true);
    if (!agentApplied.ok) return;
    const email = readDocument(emailNormalized.materialization.representations);
    const agent = readDocument(agentApplied.materialization.representations);
    for (const document of [email, agent]) {
      const images = imageUses(document);
      expect(writePlainText(document).text).not.toContain("TanStack Oracles");
      expect(images.get("SVIX")?.box?.maxWidthPx).toBe(150);
      expect(images.get("JS")?.box?.maxWidthPx).toBe(120);
      expect(compileReaderPlan(document).plan.ops.filter((op) => op.op === "image")).toMatchObject([
        { size: "bounded", maxPx: 150 }, { size: "bounded", maxPx: 120 },
      ]);
    }
    expect(writePlainText(agent).text).not.toContain("Read on the Web");
  });
});
