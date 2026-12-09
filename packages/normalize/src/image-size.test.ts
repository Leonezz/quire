import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { normalizeArticleCapture } from "./article";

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
});
