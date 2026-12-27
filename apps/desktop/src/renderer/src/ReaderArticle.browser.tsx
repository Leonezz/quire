import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import { planSelection, planTextRange } from "@read/reader";
import { normalizeEmail } from "@read/normalize";
import { NORMALIZE_BUDGET, pickRepresentations } from "../../normalizer/material-content";
import type { MaterialRecord } from "../../shared/contracts";
import { prepareReaderOutput } from "../../shared/reader-output";
import { ReaderArticle } from "./ReaderArticle";
import { DEFAULT_PREFS } from "./readingPrefs";
import { contentOfRecord } from "./materialViews";
import { readerFor } from "./testContent";
import "./styles.css";

vi.mock("./api", () => ({ read: {}, isPreview: false }));
afterEach(cleanup);

const networks = ["facebook", "twitter", "threads", "linkedin"];
const share = "https://link.mail.beehiiv.com/share/";

// Separate layout tables, one missing height, high-resolution bitmaps. Keep
// these inputs synthetic so this test never needs a mailbox or remote images.
function newsletter(): MaterialRecord {
  const cells = networks.map((name, index) =>
    `<td><a href="${share}${name}"><table role="presentation"><tr><td>
       <img alt="share on ${name}" width="18" ${index ? 'height="18"' : ""}
         src="https://media.beehiiv.com/static_assets/header/${name}.png">
     </td></tr></table></a></td>`).join("");
  const title = "A newsletter";
  const html = `<table><tr id="header"><td><table><tr>${cells}</tr></table></td></tr>
    <tr id="content-blocks"><td><p>After the header comes the article and its
    <a href="https://example.org/report">full report</a>.</p><p>中文🦀<strong>研发</strong>周报</p></td></tr></table>`;
  const { materialization, problems } = normalizeEmail({ html, title, budget: NORMALIZE_BUDGET });
  const url = "https://example.org/newsletter";
  const mediaType = "text/html";
  const meta = { title, kind: "newsletter" } as const;
  return {
    id: "0123456789abcdef", origin: "email", url, finalUrl: url, title, kind: meta.kind, tags: [],
    fetchedAt: "2026-12-01T00:00:00Z", readingMinutes: 1, mediaType, extracted: meta, meta,
    primaryView: "web", readyViews: ["web"], views: [{ id: "web", label: "Web", url, mediaType, status: "ready" }],
    quality: materialization.quality, problems, ...pickRepresentations(materialization),
  };
}

function mount(policy: "focus" | "full", image: string | undefined) {
  const material = newsletter();
  const content = contentOfRecord(material);
  const output = prepareReaderOutput(content.reader, { policy, owner: { kind: "material", materialId: material.id, view: content.view } });
  if (!output.ok || !output.selections) throw new Error("Missing compiled newsletter or selection bindings");
  const resolveImage = vi.fn(async () => image);
  const open = vi.fn();
  const view = render(<div className="@container/page">
    <ReaderArticle material={material} content={content} output={output} eager scrolls={false}
      resolveImage={resolveImage} onOpenLink={open} prefs={{ ...DEFAULT_PREFS, contentPolicy: policy }} />
  </div>);
  expect(view.getByRole("link", { name: "full report" }).getBoundingClientRect().width).toBeGreaterThan(0);
  return { ...view, resolveImage, open, selections: output.selections };
}

function checkBounds(container: HTMLElement) {
  const body = container.querySelector(".reader-body")!;
  expect(body.scrollWidth).toBeLessThanOrEqual(body.clientWidth + 1);
  expect(container.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
}

function mountDocument(reader: ReturnType<typeof readerFor>) {
  const material = { ...newsletter(), reader };
  const output = prepareReaderOutput(reader);
  if (!output.ok) throw new Error(output.reason);
  return render(<div className="@container/page">
    <ReaderArticle material={material} content={contentOfRecord(material)} output={output} eager scrolls={false}
      resolveImage={vi.fn()} onOpenLink={vi.fn()} prefs={DEFAULT_PREFS} />
  </div>);
}

it("keeps inline accents and subscripts visible after resizing and scrolls long MathML locally", async () => {
  await page.viewport(390, 850);
  const { container } = mountDocument(readerFor([
    { func: "par", id: "prose", body: [
      { func: "math.equation", id: "accent", block: false, agreement: "single", forms: [
        { id: "short", format: "mathml", value: "<math><msub><mover><mi>y</mi><mo>¯</mo></mover><mi>K</mi></msub></math>" },
      ] },
      { func: "text", id: "between", text: " followed by " },
      { func: "math.equation", id: "sum", block: false, agreement: "single", forms: [
        { id: "long", format: "mathml", value: "<math><mrow>" + "<mi>x</mi><mo>+</mo>".repeat(35) + "<mn>1</mn></mrow></math>" },
      ] },
    ] },
  ]));
  const [short, long] = container.querySelectorAll<HTMLElement>(".reader-math-inline");
  const checkSubscript = () => {
    const end = short.querySelector("msub > mi")!.getBoundingClientRect().right;
    expect(end).toBeLessThanOrEqual(short.getBoundingClientRect().right + 1);
    expect(short.scrollWidth).toBeLessThanOrEqual(short.clientWidth + 1);
  };
  await waitFor(() => {
    checkSubscript();
    expect(long.scrollWidth).toBeGreaterThan(long.clientWidth);
  });
  const before = short.clientWidth;
  short.style.fontSize = "32px";
  await waitFor(() => {
    expect(short.clientWidth).toBeGreaterThan(before);
    checkSubscript();
  });
  long.scrollLeft = long.scrollWidth;
  expect(long.scrollLeft).toBeGreaterThan(0);
  checkBounds(container);
}, 60_000);

it("wraps a numbered algorithm as prose and keeps a wide equation separate from its number", async () => {
  await page.viewport(390, 850);
  const { container, getByText } = mountDocument(readerFor([
    { func: "par", id: "step", role: "algorithm-line", numberText: "19:", indent: 3, body: [
      { func: "text", id: "verb", text: "Recompute " },
      { func: "math.equation", id: "update", block: false, agreement: "single",
        forms: [{ id: "var", format: "mathml", value: "<math><mi>v</mi><mo>(</mo><mi>y</mi><mo>)</mo></math>" }] },
      { func: "text", id: "connector", text: " and " },
      { func: "strong", id: "emphasis", body: [{ func: "text", id: "word", text: "backpropagate" }] },
      { func: "text", id: "condition", text: " using the previous state." },
    ] },
    { func: "math.equation", id: "formula", block: true, numberText: "(4)", agreement: "unverified", forms: [
      { id: "tex", format: "tex", value: "x+1" },
      { id: "mml", format: "mathml", value: '<math display="block"><mrow>' + "<mi>x</mi><mo>+</mo>".repeat(25) + "<mn>1</mn></mrow></math>" },
    ] },
  ]));
  const formula = container.querySelector<HTMLElement>(".reader-math-display")!;
  await waitFor(() => expect(formula.dataset.readerMathOverflow).toBe("true"));
  expect(formula.querySelector("math")).not.toBeNull();
  expect(formula.getBoundingClientRect().right).toBeLessThan(getByText("(4)").getBoundingClientRect().left);
  formula.scrollLeft = formula.scrollWidth;
  expect(formula.scrollLeft).toBeGreaterThan(0);
  for (const text of ["19:", "backpropagate"]) {
    const range = document.createRange();
    range.selectNodeContents(getByText(text));
    expect(range.getClientRects()).toHaveLength(1);
  }
  checkBounds(container);
}, 60_000);

it.each([390, 780])("lands on the heading when a linked section spans many screens at %ipx", async (width) => {
  await page.viewport(width, 850);
  const reader = readerFor([
    { func: "par", id: "toc", body: [
      { func: "link", id: "link", name: "Section 15", purpose: "navigate", dest: { kind: "node", target: "status" },
        body: [{ func: "text", id: "label", text: "Section 15" }] },
    ] },
    { func: "par", id: "intro", body: [{ func: "text", id: "before", text: "Introductory prose. ".repeat(250) }] },
    { func: "q.section", id: "status", role: "body", body: [
      { func: "heading", level: 2, id: "title", body: [{ func: "text", id: "name", text: "15. Status Codes" }] },
      { func: "par", id: "examples", body: [{ func: "text", id: "description", text: "A long description. ".repeat(500) }] },
    ] },
  ]);
  const { getByRole, container } = mountDocument(reader);
  const title = getByRole("heading", { name: "15. Status Codes" });
  expect(title.getBoundingClientRect().top).toBeGreaterThan(innerHeight);
  await userEvent.click(getByRole("link", { name: "Section 15" }));
  expect(document.activeElement).toBe(title.closest("section"));
  const rect = title.getBoundingClientRect();
  expect(rect.top).toBeGreaterThanOrEqual(0);
  expect(rect.bottom).toBeLessThan(innerHeight);
  checkBounds(container);
}, 60_000);

it.each(["focus", "full"] as const)("keeps the newsletter icons on one line and keyboard accessible in %s", async (policy) => {
  await page.viewport(320, 850);
  const bitmap = document.createElement("canvas");
  bitmap.width = bitmap.height = 256;
  const { container, getByRole, resolveImage, open } = mount(policy, bitmap.toDataURL());
  const disclosure = container.querySelector("summary");
  if (policy === "focus") {
    expect(disclosure).not.toBeNull();
    expect(resolveImage).not.toHaveBeenCalled();
    disclosure!.focus();
    await userEvent.keyboard("{Enter}");
  } else {
    expect(disclosure).toBeNull();
  }
  await waitFor(() => {
    const icons = container.querySelectorAll<HTMLImageElement>("img");
    expect(icons).toHaveLength(4);
    for (const icon of icons) expect(icon.naturalWidth).toBe(256);
  });
  const links = networks.map((name) => getByRole("link", { name: "share on " + name }));
  for (const width of [320, 375, 728]) {
    await page.viewport(width, 850);
    const boxes = links.map((link) => link.querySelector("img")!.getBoundingClientRect());
    for (const box of boxes) {
      expect([box.width, box.height]).toEqual([18, 18]);
      expect(box.y).toBeCloseTo(boxes[0].y, 1);
    }
    checkBounds(container);
  }
  links[0].focus();
  for (const [index, link] of links.entries()) {
    if (index) await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(link);
    await userEvent.keyboard("{Enter}");
  }
  expect(open.mock.calls).toEqual(networks.map((network) => [share + network]));
}, 60_000);

it.each([undefined, "data:image/png;base64,AAAA"])("keeps named, working links after a cache miss or image decode error (%s)", async (image) => {
  await page.viewport(320, 850);
  const { container, getByRole, open } = mount("full", image);
  await waitFor(() => expect(container.querySelectorAll('[data-plan-failure="label"]')).toHaveLength(4));
  for (const name of networks) {
    const link = getByRole("link", { name: "share on " + name });
    expect(link.innerText.trim()).toBe("share on " + name);
    await userEvent.click(link);
  }
  expect(open.mock.calls).toEqual(networks.map((network) => [share + network]));
  checkBounds(container);
}, 60_000);

it("restores the exact passage across inline styles, a policy switch and a narrower column", async () => {
  await page.viewport(728, 850);
  const first = mount("focus", undefined);
  const paragraph = first.getByText("研发").closest("p")!;
  const spans = paragraph.querySelectorAll("[data-plan-text]");
  const selection = window.getSelection()!;
  selection.setBaseAndExtent(spans[0].firstChild!, 2, spans[2].firstChild!, 1);
  const quote = "🦀研发周";
  expect(selection.toString()).toBe(quote);
  const parts = planSelection(first.container, selection);
  const anchor = parts && first.selections.capture(parts);
  if (!anchor) throw new Error("Selection did not bind to the document");
  selection.removeAllRanges();
  first.unmount();

  await page.viewport(320, 850);
  const second = mount("full", undefined);
  const located = second.selections.resolve(anchor);
  if (!located || !("ranges" in located)) throw new Error("Could not restore the passage");
  const restored = planTextRange(second.container, located.ranges);
  expect(restored?.toString()).toBe(quote);
  expect(restored?.getBoundingClientRect().width).toBeGreaterThan(0);
  checkBounds(second.container);
}, 60_000);
