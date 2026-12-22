import { describe, expect, it } from "vitest";

import { normalizeEmail } from "./email";

const BUDGET = { maxDepth: 100, maxNodes: 100_000, maxOutputBytes: 4 * 1024 * 1024 };

describe("normalizeEmail", () => {
  it("unwraps nested layout tables, strips preheaders, tracking pixels and footers, and extracts Read on the Web", () => {
    const html = `<!DOCTYPE html><html lang="en"><body>
      <div id="preview" class="preheader" style="line-height: 0px; height: 0px; overflow-y: hidden;">Hidden preview summary&#8204;&#8204;</div>
      <!--[if (gte mso 9)|(IE)]><table width="600"><tr><td><![endif]-->
      <table width="100%" cellpadding="0" cellspacing="0">
        <tr><td>
          <table width="100%"><tr>
            <td><p>#500 — December 4, 2026</p></td>
            <td><p><a href="https://react.statuscode.com/issues/500">Read on the Web</a></p></td>
          </tr></table>
          <table width="100%" class="el-item"><tr><td>
            <p><strong><a href="https://nextjs.org/blog/next-16-5">Next.js 16.5 Released</a></strong> — Faster Turbopack builds and React 19.3 support.</p>
            <p>Storybook 11 also landed with first-class Vitest 4 integration.</p>
          </td></tr></table>
          <p><a href="https://react.statuscode.com/edit_subscription/abc">Change your email address</a> or <a href="https://react.statuscode.com/leave/abc">Stop getting this newsletter</a></p>
          <p>© Cooper Press Ltd · Louth, United Kingdom</p>
        </td></tr>
      </table>
      <!--[if (gte mso 9)|(IE)]></td></tr></table><![endif]-->
      <img src="https://react.statuscode.com/open/500/abc" width="3" height="1" alt="n" />
      <a href="https://email.beehiivstatus.com/trap/hclick" style="font-size: 1px;"></a>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "Next.js 16.5 and Storybook 11",
      baseUrl: "quire-mail://cooperpress.com/JzWbOX4nN8Eo2ivu",
      budget: BUDGET,
    });

    expect(res.webUrl).toBe("https://react.statuscode.com/issues/500");
    expect(res.lang).toBe("en");
    const v2 = res.materialization.representations.find((r) => r.schema === "reader.document.v2");
    const md = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1");
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1");

    expect(v2).toBeDefined();
    const doc = JSON.parse(v2!.content) as { children: { type: string }[] };
    expect(doc.children.length).toBeGreaterThan(0);
    expect(doc.children.some((b) => b.type === "table")).toBe(false);

    expect(plain!.content).toContain("Next.js 16.5 Released");
    expect(plain!.content).toContain("Storybook 11 also landed");
    expect(plain!.content).not.toContain("Hidden preview summary");
    expect(plain!.content).not.toContain("Stop getting this newsletter");
    expect(plain!.content).not.toContain("Cooper Press Ltd");
    expect(md!.content).not.toContain("statuscode.com/open/500");
    expect(md!.content).not.toContain("beehiivstatus.com");
  });

  it("preserves genuine multi-column data tables with headers", () => {
    const html = `<html><body>
      <table role="presentation" width="100%"><tr><td>
        <p>Benchmark results:</p>
        <table>
          <thead><tr><th>Runtime</th><th>Cold start</th></tr></thead>
          <tbody>
            <tr><td>Workers</td><td>1 ms</td></tr>
            <tr><td>Lambda</td><td>120 ms</td></tr>
          </tbody>
        </table>
      </td></tr></table>
    </body></html>`;

    const res = normalizeEmail({ html, title: "Benchmarks", budget: BUDGET });
    const v2 = res.materialization.representations.find((r) => r.schema === "reader.document.v2")!;
    const doc = JSON.parse(v2.content) as { children: { type: string }[] };
    expect(doc.children.some((b) => b.type === "table")).toBe(true);
  });

  it("works on plain-text newsletters with a quire-mail:// locator", () => {
    const res = normalizeEmail({
      text: "Hello from Buttondown.\n\nSecond paragraph here.",
      title: "Issue 1",
      baseUrl: "quire-mail://buttondown.email/m1",
      budget: BUDGET,
    });
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1")!;
    expect(plain.content).toContain("Hello from Buttondown.");
    expect(res.materialization.representations.find((r) => r.schema === "reader.document.v2")).toBeDefined();
  });

  it("handles Beehiiv XHTML/VML heads with empty <style></style> tags without dropping body", () => {
    const html = `<!DOCTYPE html><html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office"><head><meta charset="utf-8"><xml><o:OfficeDocumentSettings><o:AllowPNG/></o:OfficeDocumentSettings></xml><style type="text/css">body { margin: 0; }</style><style></style></head><body style="margin:0"><table role="presentation" width="100%"><tr><td><h1>Welcome to The Embedded Rustacean!</h1><p>Weekly embedded Rust news, crates, and resources.</p></td></tr></table></body></html>`;

    const res = normalizeEmail({
      html,
      title: "Welcome to The Embedded Rustacean!",
      baseUrl: "quire-mail://mail.beehiiv.com/Z3-p6GHFUNI3EXFq",
      budget: BUDGET,
    });

    expect(res.lang).toBe("en");
    const v2 = res.materialization.representations.find((r) => r.schema === "reader.document.v2");
    const agent = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1");
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1");
    expect(v2).toBeDefined();
    expect(agent!.content).toContain("# Welcome to The Embedded Rustacean!");
    expect(plain!.content).toContain("Weekly embedded Rust news");
  });

  it("strips Outlook forward signature, #divRplyFwdMsg header, and x_preheader blocks", () => {
    const html = `<html><head><style type="text/css">P {margin:0;}</style></head><body>
      <div id="Signature"><div>All the best,</div><div>alice</div></div>
      <div id="appendonsend"></div>
      <hr tabindex="-1">
      <div id="divRplyFwdMsg"><b>From:</b> JavaScript Weekly &lt;jsw@peterc.org&gt;<br><b>Subject:</b> A month with JS off</div>
      <div id="x_preview" class="x_preheader" style="height:0px;line-height:0px">Hidden forwarded preheader</div>
      <table id="x_main" width="100%"><tr><td>
        <p><a href="https://javascriptweekly.com/issues/765">Read on the Web</a></p>
        <p>Turning off JavaScript for thirty days revealed how resilient modern HTML still is.</p>
      </td></tr></table>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "A month with JS off",
      baseUrl: "quire-mail://peterc.org/BolfENkoO00HZBV3",
      budget: BUDGET,
    });

    expect(res.webUrl).toBe("https://javascriptweekly.com/issues/765");
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1")!;
    expect(plain.content).toContain("Turning off JavaScript for thirty days");
    expect(plain.content).not.toContain("All the best");
    expect(plain.content).not.toContain("From: JavaScript Weekly");
    expect(plain.content).not.toContain("Hidden forwarded preheader");
  });

  it("strips orphaned separator text when removing a generic Read online link", () => {
    const html = `<html><body>
      <p>December 18, 2026 | <a href="https://example.com/issue-87">Read online</a></p>
      <p>Weekly roundup of embedded systems news and crates.</p>
    </body></html>`;

    const res = normalizeEmail({
      html,
      title: "Issue 87",
      baseUrl: "quire-mail://example.com/m2",
      budget: BUDGET,
    });

    expect(res.webUrl).toBe("https://example.com/issue-87");
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1")!;
    expect(plain.content).toContain("December 18, 2026");
    expect(plain.content).not.toContain("December 18, 2026 |");
    expect(plain.content).not.toContain("Read online");
  });
});
