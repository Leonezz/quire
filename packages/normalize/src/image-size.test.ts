import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { applyAgentExtractionSpec } from "./agent-extract";
import { normalizeArticleCapture } from "./article";
import { normalizeEmail } from "./email";

describe("image dimensions", () => {
  it("carries declared pixel width and height into the reader image node, ignoring percentages", () => {
    const html = `<html><head><title>T</title></head><body><article><h1>T</h1><p>${"Body text about diagrams. ".repeat(15)}</p><p><img src="https://x.test/a.png" alt="A" width="800" height="450"><img src="https://x.test/b.png" alt="B" width="100%"></p></article></body></html>`;
    const bytes = new TextEncoder().encode(html);
    const result = normalizeArticleCapture({ budget: { maxBytes: 8e6, maxDepth: 100, maxNodes: 100000, maxOutputBytes: 8e6 }, capture: { baseLocator: "https://x.test/post", bytes, contentIdentity: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, mediaType: "text/html" } });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const v2 = result.article.materialization.representations.find((r) => r.schema === "reader.document.v2")?.content ?? "";
    expect(v2).toContain('"alt":"A","height":450,"title":null,"type":"image","url":"https://x.test/a.png","width":800');
    expect(v2).toContain('"alt":"B","title":null,"type":"image","url":"https://x.test/b.png"}');
  });

  it("captures maxDisplayWidth from single-sided HTML width and inline style width/max-width caps", () => {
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
    const v2 = JSON.parse(
      result.article.materialization.representations.find((r) => r.schema === "reader.document.v2")?.content ?? "{}",
    );
    const serialized = JSON.stringify(v2);
    expect(serialized).toContain('"alt":"Logo","maxDisplayWidth":120');
    expect(serialized).toContain('"alt":"Styled","height":200,"maxDisplayWidth":110,"title":null,"type":"image","url":"https://x.test/styled.png","width":600');
    expect(serialized).toContain('"alt":"Badge","maxDisplayWidth":96');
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
    const serialized =
      result.article.materialization.representations.find((r) => r.schema === "reader.document.v2")
        ?.content ?? "";
    expect(serialized).toContain('"alt":"SVIX","maxDisplayWidth":144');
    expect(serialized).toContain('"alt":"TailwindIcon","height":512,"maxDisplayWidth":128');
    expect(serialized).toContain('"alt":"MathSvg","maxDisplayWidth":148');
    expect(serialized).toContain('"alt":"RetinaUrl","dpr":2');
    expect(serialized).toContain('"alt":"SrcsetDpr","dpr":3');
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
    const emailV2 =
      emailNormalized.materialization.representations.find((r) => r.schema === "reader.document.v2")
        ?.content ?? "";
    expect(emailV2).not.toContain("TanStack Oracles");
    expect(emailV2).toContain('"alt":"SVIX","maxDisplayWidth":150');
    expect(emailV2).toContain('"alt":"JS","maxDisplayWidth":120');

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
    const agentV2 =
      agentApplied.materialization.representations.find((r) => r.schema === "reader.document.v2")
        ?.content ?? "";
    expect(agentV2).not.toContain("TanStack Oracles");
    expect(agentV2).not.toContain("Read on the Web");
    expect(agentV2).toContain('"alt":"SVIX","maxDisplayWidth":150');
    expect(agentV2).toContain('"alt":"JS","maxDisplayWidth":120');
  });
});
