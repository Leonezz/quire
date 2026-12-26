import { describe, expect, it } from "vitest";

import { normalizeEmail } from "./email";
import { contentNodes, readDocument } from "./content-test";
import { compileReaderPlan, validateReaderPlan, validateReaderProjection, type ContentDocument } from "@read/content";

const BUDGET = { maxDepth: 100, maxNodes: 100_000, maxOutputBytes: 4 * 1024 * 1024 };

function visibleText(doc: ContentDocument, policy: "focus" | "full") {
  const { plan, projection, bindings } = compileReaderPlan(doc, { policy });
  expect(validateReaderPlan(plan)).toEqual([]);
  expect(validateReaderProjection(doc, plan, projection, bindings, { policy })).toEqual([]);
  const ops = new Map(plan.ops.map((op) => [op.id, op]));
  const copy = new Map(plan.copy.map((entry) => [entry.id, entry.value]));
  function text(id: string): string {
    const op = ops.get(id)!;
    if (op.op === "text") return copy.get(op.copy)!;
    if (op.op === "fold" && op.initial === "closed") return copy.get(op.summary)!;
    return "children" in op ? op.children.map(text).join("") : "";
  }
  return text(plan.root);
}

describe("normalizeEmail", () => {
  it("never reports an empty or fully removed MIME body as a successful extraction", () => {
    for (const input of [{}, { text: " \n " }, { html: "<head><title>Title</title></head><script>hidden()</script>" }]) {
      const result = normalizeEmail({ ...input, title: "Only a subject", budget: BUDGET });
      expect(result.materialization.representations).toEqual([]);
      expect(result.materialization.quality).toMatchObject({ completeness: "none", safety: "rejected" });
      expect(result.problems).toContainEqual(expect.objectContaining({ code: "EMAIL_NO_READABLE_BODY" }));
    }
    const fallback = normalizeEmail({ html: "<style>body {}</style>", text: "Plain body", title: "Issue", budget: BUDGET });
    expect(fallback.materialization.quality).toMatchObject({ safety: "degraded_plaintext", completeness: "ambiguous" });
    expect(readDocument(fallback.materialization.representations).meta.extent).toBe("partial");
    const image = normalizeEmail({ html: '<img alt="" src="https://example.test/chart.png" width="460">', title: "Chart", budget: BUDGET });
    expect(contentNodes(readDocument(image.materialization.representations).body).some((n) => n.func === "image")).toBe(true);
  });

  it("keeps the four separately wrapped Beehiiv actions, including a width-only icon, and preserves adjacent body and sponsor links", () => {
    const icons = ["facebook", "twitter", "threads", "linkedin"].map((network, index) =>
      '<td><a href="https://link.mail.beehiiv.com/share/' + network + '"><table role="presentation"><tr><td>' +
      '<img alt="share on ' + network + '" width="18" ' + (index ? 'height="18"' : "") +
      ' src="https://media.beehiiv.com/static_assets/header/' + network + '.png"></td></tr></table></a></td>').join("");
    const html = '<table><tr id="header"><td><table><tr>' + icons + '</tr></table></td></tr>' +
      '<tr id="content-blocks"><td><table><tr><td><p>In partnership with</p>' +
      '<a href="https://vendor.example/"><img width="180" alt="Partner" src="https://cdn.example/uploads/ad_network/ad.png"></a></td></tr>' +
      '<tr><td><p>The next paragraph contains an <a href="https://example.org/action">important download</a> that must remain available.</p></td></tr>' +
      '</table></td></tr></table>';
    const result = normalizeEmail({ html, budget: BUDGET, title: "Newsletter" });
    const doc = readDocument(result.materialization.representations);
    const group = doc.body.find((node) => node.func === "q.actions")!;
    expect(group).toMatchObject({ purpose: "share", sourceFlow: "row" });
    expect(group.items).toHaveLength(4);
    expect(group.items.map((link) => link.name)).toEqual(["share on facebook", "share on twitter", "share on threads", "share on linkedin"]);
    const sponsor = doc.body.find((node) => node.func === "q.aside" && node.role === "sponsor");
    expect(sponsor).toBeDefined();
    expect(doc.body.at(-1)?.func).toBe("par");
    for (const policy of ["focus", "full"] as const) {
      const { plan, bindings, projection } = compileReaderPlan(doc, { policy });
      expect(validateReaderProjection(doc, plan, projection, bindings)).toEqual([]);
      expect(plan.actions).toHaveLength(6);
      expect(plan.ops.filter((op) => op.op === "image" && op.size === "glyph-s")).toHaveLength(4);
      expect(plan.ops.filter((op) => op.op === "fold" && op.initial === "closed")).toHaveLength(policy === "focus" ? 2 : 0);
    }
    const active = compileReaderPlan(doc, { protectedNodes: [group.items[0]!.id, sponsor!.id] });
    expect(active.plan.ops.some((op) => op.op === "fold")).toBe(false);
  });

  it("keeps an in-body mention of unsubscribe without requiring a genuine footer", () => {
    const html = "<p>Issue start.</p><p>Our report found 22% unsubscribe because the form is broken.</p><p>Issue end.</p>";
    const result = normalizeEmail({ html, title: "Study", budget: BUDGET });
    expect(result.rulesApplied).not.toContain("email.strip-footer@1");
    const doc = readDocument(result.materialization.representations);
    expect(visibleText(doc, "focus")).toContain("22% unsubscribe because the form is broken.");
    expect(visibleText(doc, "full")).toContain("22% unsubscribe because the form is broken.");
  });

  it("keeps narrative and mixed-purpose links while trimming a genuine subscription footer", () => {
    const html = `<p>Issue start.</p>
      <p>调查发现，用户因步骤太多而取消订阅。</p>
      <p>Copyright law affects publishers.</p>
      <p>Compare <a href="https://example.test/report">the survey</a> with the
        <a href="https://example.test/demo">Unsubscribe</a> button.</p>
      <p>Issue end.</p>
      <p><a href="https://example.test/prefs">Manage preferences</a> · <a href="https://example.test/leave">Unsubscribe</a></p>
      <p>© 2026 Example Media</p>`;
    const result = normalizeEmail({ html, title: "Study", budget: BUDGET });
    const doc = readDocument(result.materialization.representations);
    const links = contentNodes(doc.body).filter((node) => node.func === "link");
    expect(links.map((link) => link.dest)).toEqual([
      { kind: "url", url: "https://example.test/report" }, { kind: "url", url: "https://example.test/demo" },
    ]);
    for (const policy of ["focus", "full"] as const) {
      const text = visibleText(doc, policy);
      expect(text).toContain("用户因步骤太多而取消订阅");
      expect(text).toContain("Copyright law affects publishers.");
      expect(text).toContain("Unsubscribe button.");
      expect(text).not.toMatch(/Manage preferences|Example Media/u);
    }
  });

  it("does not treat a final editorial paragraph as footer chrome even on a Beehiiv fallback", () => {
    const html = `<p>Opening.</p><p>Readers can update your email preferences in the demo and
      <a href="https://example.test/test">unsubscribe</a> during the study.</p>`;
    for (const baseUrl of ["https://example.test", "https://sample.beehiiv.com"]) {
      const result = normalizeEmail({ html, baseUrl, title: "Study", budget: BUDGET });
      const doc = readDocument(result.materialization.representations);
      expect(visibleText(doc, "focus")).toContain("unsubscribe during the study.");
    }
  });

  it("folds only individually supported Beehiiv rows and preserves the editorial order and actions between them", () => {
    const rows = [
      '<h2>Trial results</h2>',
      '<a href="https://example.test/book?bhcl_id=a">Book a demo</a>',
      '<p>The trial result was a 12% decrease in costs.</p>',
      '<a href="https://example.test/try?bhcl_id=b">Try the service</a>',
      '<p>Compare <a href="https://example.test/ref?bhcl_id=c">a sponsored reference</a> with the control.</p>',
      '<a href="https://example.test/offer?bhcl_id=d">Offer</a> <a href="https://example.test/raw">Raw data</a>',
      '<p>End of report.</p>',
    ];
    const html = '<table><tr id="content-blocks"><td><table>' + rows.map((s) => "<tr><td>" + s + "</td></tr>").join("") +
      "</table></td></tr></table>";
    const result = normalizeEmail({ html, title: "Report", budget: BUDGET, baseUrl: "https://sample.beehiiv.com" });
    const doc = readDocument(result.materialization.representations);
    const focus = visibleText(doc, "focus");
    expect(focus).toMatch(/Trial results.*Sponsored.*12% decrease.*Sponsored.*Compare a sponsored reference.*Offer.*Raw data.*End of report/u);
    expect(focus).not.toMatch(/Book a demo|Try the service/u);
    expect(visibleText(doc, "full")).toMatch(/Trial results.*Book a demo.*12% decrease.*Try the service.*End of report/u);
    expect(compileReaderPlan(doc).plan.actions).toHaveLength(5);
  });

  it("does not absorb an adjacent icon-only navigation row into a Beehiiv partner banner", () => {
    const html = `<table><tr id="content-blocks"><td><table>
      <tr><td><p>In partnership with</p><a href="https://vendor.example/"><img alt="Partner" width="180" src="https://vendor.example/logo.png"></a></td></tr>
      <tr><td>
        <a href="https://example.test/files"><img alt="Files" width="24" height="24" src="https://example.test/files.png"></a>
        <a href="https://example.test/map"><img alt="Map" width="24" height="24" src="https://example.test/map.png"></a>
      </td></tr>
    </table></td></tr></table>`;
    const result = normalizeEmail({ html, title: "Resources", budget: BUDGET, baseUrl: "https://sample.beehiiv.com" });
    const doc = readDocument(result.materialization.representations);
    const visible = contentNodes(doc.body.filter((n) => n.func !== "q.aside"));
    expect(visible.filter((n) => n.func === "link").map((n) => n.name)).toEqual(["Files", "Map"]);
    const focus = compileReaderPlan(doc);
    expect(focus.plan.actions).toHaveLength(3);
    expect(focus.projection.decisions.filter((d) => d.disposition === "collapsed")).toHaveLength(1);
  });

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
    const md = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1");
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1");

    const doc = readDocument(res.materialization.representations);
    expect(doc.body.length).toBeGreaterThan(0);
    expect(contentNodes(doc.body).some((b) => b.func === "table")).toBe(false);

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
    const doc = readDocument(res.materialization.representations);
    expect(contentNodes(doc.body).some((b) => b.func === "table")).toBe(true);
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
    expect(res.materialization.representations.find((r) => r.schema === "content.document.v1")).toBeDefined();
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
    const doc = readDocument(res.materialization.representations);
    const agent = res.materialization.representations.find((r) => r.schema === "agent.gfm.v1");
    const plain = res.materialization.representations.find((r) => r.schema === "selection.text.v1");
    expect(doc.sources[0]?.kind).toBe("mime");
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
