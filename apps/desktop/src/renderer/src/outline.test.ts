// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { outlineOf } from "./outline";

function makeArticle(html: string): HTMLElement {
  const article = document.createElement("article");
  article.innerHTML = html;
  return article;
}

describe("outlineOf", () => {
  it("extracts headings and opening prose summaries including list bullets", () => {
    const root = makeArticle(`
      <h2>检查一下 iPhone 18 Pro 最新的一次识别</h2>
      <p>查了最新一次拍摄（今天 23:15:25）：LiDAR 确实在采集数据，但这次没有产出有效尺寸。</p>
      <ul>
        <li><p>已保存 256×192 深度图。</p></li>
        <li>已记录相机内参。</li>
      </ul>
      <h3>细节</h3>
      <p>第二段正文说明。</p>
    `);

    const entries = outlineOf(root);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      label: "检查一下 iPhone 18 Pro 最新的一次识别",
      level: 2,
      summary: "查了最新一次拍摄（今天 23:15:25）：LiDAR 确实在采集数据，但这次没有产出有效尺寸。\n• 已保存 256×192 深度图。\n• 已记录相机内参。",
    });
    expect(entries[1]).toMatchObject({
      label: "细节",
      level: 3,
      summary: "第二段正文说明。",
    });
  });

  it("omits summary when a heading is immediately followed by another heading", () => {
    const root = makeArticle(`
      <h2>Architecture</h2>
      <h3>Encoder</h3>
      <p>Six identical layers.</p>
    `);

    const entries = outlineOf(root);
    expect(entries[0]?.summary).toBeUndefined();
    expect(entries[1]?.summary).toBe("Six identical layers.");
  });

  it("skips figures, code blocks, and tables when pulling a section summary", () => {
    const root = makeArticle(`
      <h2>Benchmarks</h2>
      <figure><figcaption>Figure 1: latency</figcaption></figure>
      <pre><code>const x = 1;</code></pre>
      <table><tr><td>12ms</td></tr></table>
      <p>Median latency dropped by 40% after caching.</p>
    `);

    const entries = outlineOf(root);
    expect(entries[0]?.summary).toBe("Median latency dropped by 40% after caching.");
  });

  it("does not duplicate nested list items or paragraphs inside blockquotes", () => {
    const root = makeArticle(`
      <h2>Notes</h2>
      <blockquote><p>Quoted insight.</p></blockquote>
      <ul>
        <li>
          Top item
          <ul><li>Nested item</li></ul>
        </li>
      </ul>
    `);

    const entries = outlineOf(root);
    expect(entries[0]?.summary).toBe("Quoted insight.\n• Top item\n• Nested item");
  });
});
