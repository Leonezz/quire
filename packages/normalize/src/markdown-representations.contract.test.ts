import { describe, expect, it } from "vitest";

import { createMarkdownRepresentations, createRepresentations } from "./representations";

describe("scholarly Markdown representations", () => {
  const markdownDocument = (content: string, extractLeadingTitle = true) =>
    createMarkdownRepresentations({
      baseUri: "https://raw.githubusercontent.com/ruanyf/weekly/master/docs/issue-350.md",
      content,
      extractLeadingTitle,
      maxDepth: 100,
      maxNodes: 10_000,
      maxOutputBytes: 1024 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
  const readerChildren = (result: ReturnType<typeof markdownDocument>) =>
    (JSON.parse(result.representations.find((r) => r.schema === "reader.document.v2")!.content) as {
      children: { type: string; depth?: number }[];
    }).children;

  it("lifts a document's leading plain-text H1 into the title and out of the reader body", () => {
    const result = markdownDocument("# 科技爱好者周刊（第 350 期）：Java 三十周年\n\n这里记录每周值得分享的科技内容。\n\n## 封面图\n\nBody.");
    expect(result.title).toBe("科技爱好者周刊（第 350 期）：Java 三十周年");
    expect(result.rulesApplied).toContain("markdown.leading-title-as-metadata@1");
    const children = readerChildren(result);
    expect(children[0]?.type).toBe("paragraph");
    expect(children.filter((c) => c.type === "heading" && c.depth === 1)).toHaveLength(0);
    // The agent still sees the whole document, title included.
    expect(result.representations.find((r) => r.schema === "agent.gfm.v1")!.content).toMatch(/^# 科技爱好者周刊/u);
  });

  it("keeps a linked or non-leading H1 as content, and leaves documents alone unless asked", () => {
    expect(markdownDocument("# [Charts](https://example.org/charts)\n\nBody.").title).toBeUndefined();
    expect(markdownDocument("Intro paragraph.\n\n# Chapter\n\nBody.").title).toBeUndefined();
    const untouched = markdownDocument("# Title\n\nBody.", false);
    expect(untouched.title).toBeUndefined();
    expect(readerChildren(untouched)[0]?.type).toBe("heading");
  });

  it("preserves headings, code, links, images, and TeX as structured reader nodes", () => {
    const result = createMarkdownRepresentations({
      baseUri: "https://example.test/paper/",
      content: [
        "# Paper",
        "",
        "## Results",
        "",
        "See [evidence](./evidence) and ![plot](./plot.png). Inline $x_1$.",
        "",
        "```python",
        'print("evidence")',
        "```",
        "",
        "$$",
        "x = 1",
        "$$",
      ].join("\n"),
      maxDepth: 100,
      maxNodes: 10_000,
      maxOutputBytes: 1024 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    const reader = result.representations.find((value) => value.schema === "reader.document.v2");
    expect(reader).toBeDefined();
    const document = JSON.parse(reader!.content);
    expect(document.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ depth: 1, type: "heading" }),
      expect.objectContaining({ depth: 2, type: "heading" }),
      expect.objectContaining({ lang: "python", type: "code", value: expect.stringContaining("evidence") }),
      expect.objectContaining({ display: true, format: "tex", type: "math", value: "x = 1" }),
    ]));
    expect(JSON.stringify(document)).toContain("https://example.test/paper/evidence");
    expect(JSON.stringify(document)).toContain("https://example.test/paper/plot.png");
    expect(JSON.stringify(document)).toContain('"display":false');
  });

  it("drops credentialed links instead of exposing them to the reader", () => {
    const result = createMarkdownRepresentations({
      content: "[secret](https://user:password@example.test/private)",
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    expect(result.representations.find((value) => value.schema === "reader.document.v2")?.content).not.toContain("password");
  });

  it("removes unsafe URL attributes from raw HTML in every derived representation", () => {
    const result = createMarkdownRepresentations({
      content: [
        '<a href="https://user:password@example.test/private">credential link</a>',
        '<img alt="unsafe image" src="javascript:alert(1)">',
        '<a href="javascript:alert(1)">script link</a>',
        '[<span data-source="https://user:password@example.test/private">nested label</span>](javascript:alert(1))',
      ].join("\n\n"),
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });

    for (const representation of result.representations) {
      expect(representation.content).not.toContain("password");
      expect(representation.content).not.toContain("javascript:");
      expect(representation.content).not.toContain("user:");
    }
    const selection = result.representations.find((value) => value.schema === "selection.text.v1");
    expect(selection?.content).toContain("credential link");
    expect(selection?.content).toContain("script link");
    expect(selection?.content).toContain("nested label");
  });

  it("resolves safe reference-style links and images without retaining unsafe definitions", () => {
    const result = createMarkdownRepresentations({
      baseUri: "https://example.test/paper/",
      content: [
        "Read the [DOI][paper], inspect ![architecture][figure], and keep [blocked][secret] as text.",
        "",
        '[paper]: https://doi.org/10.1000/reference.example "Canonical record"',
        '[figure]: ./figures/system.png "System diagram"',
        "[secret]: https://user:password@example.test/private",
      ].join("\n"),
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });

    const readerV2 = result.representations.find((value) => value.schema === "reader.document.v2");
    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1");
    const selection = result.representations.find((value) => value.schema === "selection.text.v1");
    for (const representation of result.representations) {
      expect(representation.content).not.toContain("password");
      expect(representation.content).not.toContain("user:");
    }
    expect(readerV2?.content).toContain("https://doi.org/10.1000/reference.example");
    expect(readerV2?.content).toContain("https://example.test/paper/figures/system.png");
    expect(agent?.content).toContain("https://doi.org/10.1000/reference.example");
    expect(agent?.content).toContain("https://example.test/paper/figures/system.png");
    expect(selection?.content).toContain("DOI");
    expect(selection?.content).toContain("architecture");
    expect(selection?.content).toContain("blocked");
  });

  it("preserves parenthesized and bracketed TeX delimiters across representations", () => {
    const result = createMarkdownRepresentations({
      content: [
        "Inline \\(x_1 + \\text{*phase*}\\) remains mathematical.",
        "",
        "\\[",
        "z = x^2",
        "\\]",
      ].join("\n"),
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });

    const readerV2 = JSON.parse(result.representations.find((value) => value.schema === "reader.document.v2")!.content);
    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1")!;
    const selection = result.representations.find((value) => value.schema === "selection.text.v1")!;
    expect(readerV2.children[0].children).toEqual(expect.arrayContaining([
      expect.objectContaining({ display: false, format: "tex", type: "math", value: "x_1 + \\text{*phase*}" }),
    ]));
    expect(readerV2.children).toEqual(expect.arrayContaining([
      expect.objectContaining({ display: true, format: "tex", type: "math", value: "z = x^2" }),
    ]));
    expect(agent.content).toContain("\\(x_1 + \\text{*phase*}\\)");
    expect(agent.content).toContain("\\[\nz = x^2\n\\]");
    expect(selection.content).toContain("\\(x_1 + \\text{*phase*}\\)");
    expect(selection.content).toContain("\\[\nz = x^2\n\\]");
  });

  it("preserves GFM table sections, header cells, and column alignment", () => {
    const result = createMarkdownRepresentations({
      content: [
        "| Method | Score | Note |",
        "| :--- | ---: | :---: |",
        "| Agent | 0.92 | stable |",
      ].join("\n"),
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });

    const readerV2 = JSON.parse(result.representations.find((value) => value.schema === "reader.document.v2")!.content);
    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1")!;
    const table = readerV2.children.find((node: { type: string }) => node.type === "table");
    expect(table).toEqual(expect.objectContaining({
      bodies: [expect.objectContaining({
        children: [expect.objectContaining({
          children: [
            expect.objectContaining({ align: "left", header: false }),
            expect.objectContaining({ align: "right", header: false }),
            expect.objectContaining({ align: "center", header: false }),
          ],
          type: "tableRow",
        })],
        type: "tableSection",
      })],
      head: expect.objectContaining({
        children: [expect.objectContaining({
          children: [
            expect.objectContaining({ align: "left", header: true }),
            expect.objectContaining({ align: "right", header: true }),
            expect.objectContaining({ align: "center", header: true }),
          ],
          type: "tableRow",
        })],
        type: "tableSection",
      }),
      type: "table",
    }));
    expect(agent.content.split("\n")[1]).toMatch(/^\| :--+ \| --+: \| :--+: \|$/u);
  });

  it("drops rowless HTML tables instead of throwing in turndown-plugin-gfm", () => {
    const result = createRepresentations({
      baseUri: "https://example.test/post/",
      content: "<p>Before</p><table></table><table><tbody></tbody></table><p>After</p>",
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      mediaType: "text/html",
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
      producerKey: "generic",
      title: "Post",
    });

    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1");
    expect(agent?.content).toContain("Before");
    expect(agent?.content).toContain("After");
  });
});
