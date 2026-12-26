import { describe, expect, it } from "vitest";
import { compileReaderPlan, validateReaderProjection, writePlainText } from "@read/content";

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
  const shareCell = (service: string, alt = "Share on " + service) =>
    `[| ![${alt}](https://images.test/${service})  \n---](https://out.test/${service})`;

  it("recovers a converted layout row of share links without absorbing the next line", () => {
    const services = ["alpha", "beta", "gamma", "delta"];
    const row = "| | | " + services.map((service) => shareCell(service)).join(" | ");
    const { document: doc, rulesApplied } = markdownDocument(row + "  \nOur [research](https://example.test/study).");
    const group = doc.body[0];
    expect(group?.func).toBe("q.actions");
    if (group?.func !== "q.actions") return;
    expect(group).toMatchObject({ purpose: "share", sourceFlow: "row", items: services.map((service) => ({
      name: "Share on " + service, purpose: "share", dest: { kind: "url", url: "https://out.test/" + service },
      body: [{ func: "image", role: "icon", alt: "Share on " + service }],
    })) });
    expect(rulesApplied).toContain("markdown.share-layout-row@1");
    expect(doc.body[1]?.func).toBe("par");
    expect(writePlainText(doc).text).toContain("Our research.");
    for (const policy of ["focus", "full"] as const) {
      const { plan, bindings, projection } = compileReaderPlan(doc, { policy });
      expect(validateReaderProjection(doc, plan, projection, bindings)).toEqual([]);
      expect(plan.actions).toHaveLength(5);
      expect(plan.ops.filter((o) => o.op === "image" && o.size === "glyph-s")).toHaveLength(4);
      expect(plan.ops.filter((o) => o.op === "fold")).toHaveLength(policy === "focus" ? 1 : 0);
    }
    const protectedPlan = compileReaderPlan(doc, { policy: "focus", protectedNodes: [group.items[0]!.id] });
    expect(protectedPlan.plan.ops.some((o) => o.op === "fold")).toBe(false);
  });

  it("leaves a single link, mixed purposes, unsafe targets and surrounding prose ungrouped", () => {
    const first = shareCell("alpha");
    const both = "| " + first + " | " + shareCell("beta");
    for (const source of [
      "| " + first, "| " + first + " | " + shareCell("beta", "Download the chart"),
      both + " Important note", "Intro " + both, both.replace("https://out.test/beta", "javascript:void"),
      both.replace("https://out.test/beta", "#section"), both.replace("---]", "Actual text]"),
    ]) {
      const { document: doc } = markdownDocument(source);
      expect(doc.body.some((n) => n.func === "q.actions")).toBe(false);
      expect(compileReaderPlan(doc, { policy: "focus" }).plan.ops.some((o) => o.op === "fold")).toBe(false);
      if (source.endsWith("Important note")) expect(writePlainText(doc).text).toContain("Important note");
    }
  });

  it("binds a leading plain-text H1 as a title without losing its addressable content", () => {
    const result = markdownDocument("# 科技爱好者周刊（第 350 期）：Java 三十周年\n\n这里记录每周值得分享的科技内容。\n\n## 封面图\n\nBody.");
    expect(result.title).toBe("科技爱好者周刊（第 350 期）：Java 三十周年");
    expect(result.rulesApplied).toContain("markdown.bind-leading-title@1");
    const { body, meta } = result.document;
    expect(body[0]).toMatchObject({ func: "heading", level: 1, id: meta.titleNode });
    expect(body.filter((n) => n.func === "heading" && n.level === 1)).toHaveLength(1);
    expect(body[1]?.func).toBe("par");
    // The agent still sees the whole document, title included.
    expect(result.representations.find((r) => r.schema === "agent.gfm.v1")!.content).toMatch(/^# 科技爱好者周刊/u);
  });

  it("keeps a linked or non-leading H1 as content, and leaves documents alone unless asked", () => {
    expect(markdownDocument("# [Charts](https://example.org/charts)\n\nBody.").title).toBeUndefined();
    expect(markdownDocument("Intro paragraph.\n\n# Chapter\n\nBody.").title).toBeUndefined();
    const untouched = markdownDocument("# Title\n\nBody.", false);
    expect(untouched.title).toBeUndefined();
    expect(untouched.document.body[0]?.func).toBe("heading");
    expect(untouched.document.meta.titleNode).toBeUndefined();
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
    const reader = result.representations.find((value) => value.schema === "content.document.v1");
    expect(reader).toBeDefined();
    const { document } = result;
    expect(JSON.parse(reader!.content)).toEqual(document);
    expect(document.body).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: 1, func: "heading" }),
      expect.objectContaining({ level: 2, func: "heading" }),
      expect.objectContaining({ syntax: "python", func: "raw", text: expect.stringContaining("evidence") }),
      expect.objectContaining({ func: "math.equation", block: true, forms: [expect.objectContaining({ format: "tex", value: "x = 1" })] }),
    ]));
    expect(JSON.stringify(document)).toContain("https://example.test/paper/evidence");
    expect(JSON.stringify(document)).toContain("https://example.test/paper/plot.png");
    expect(JSON.stringify(document)).toContain('"block":false');
  });

  it("drops credentialed links instead of exposing them to the reader", () => {
    const result = createMarkdownRepresentations({
      content: "[secret](https://user:password@example.test/private)",
      maxDepth: 20,
      maxNodes: 100,
      maxOutputBytes: 64 * 1024,
      outputBudgetErrorCode: "SOURCE_REPRESENTATION_BUDGET_EXCEEDED",
    });
    expect(result.representations.find((value) => value.schema === "content.document.v1")?.content).not.toContain("password");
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

    const serialized = result.representations.find((value) => value.schema === "content.document.v1");
    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1");
    const selection = result.representations.find((value) => value.schema === "selection.text.v1");
    for (const representation of result.representations) {
      expect(representation.content).not.toContain("password");
      expect(representation.content).not.toContain("user:");
    }
    expect(serialized?.content).toContain("https://doi.org/10.1000/reference.example");
    expect(serialized?.content).toContain("https://example.test/paper/figures/system.png");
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

    const doc = result.document;
    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1")!;
    const selection = result.representations.find((value) => value.schema === "selection.text.v1")!;
    expect(doc.body).toMatchObject([
      { func: "par", body: [{ text: "Inline " }, { func: "math.equation", block: false, forms: [{ format: "tex", value: "x_1 + \\text{*phase*}" }] }, { text: " remains mathematical." }] },
      { func: "math.equation", block: true, forms: [{ format: "tex", value: "z = x^2" }] },
    ]);
    for (const output of [agent, selection]) {
      expect(output.content).toContain("x_1 + \\text{*phase*}");
      expect(output.content).toContain("z = x^2");
    }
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

    const agent = result.representations.find((value) => value.schema === "agent.gfm.v1")!;
    const table = result.document.body.find((node) => node.func === "table")!;
    expect(table).toMatchObject({ headRows: 1, rows: 2, columns: 3 });
    expect(table.cells.map(({ x, y, header, align }) => ({ x, y, header, align }))).toEqual(
      [0, 1].flatMap((y) => ["left", "right", "center"].map((align, x) => ({ x, y, header: y === 0, align }))),
    );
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
