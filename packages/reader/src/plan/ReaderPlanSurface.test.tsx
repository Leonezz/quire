import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readerPlanSchema, type Box, type Op, type ReaderPlan } from "@read/content/plan";
import fixtures from "../../../content/src/fixtures/reader.json";
import { findPlanTarget, ReaderPlanSurface, revealPlanTarget, type ReaderPlanSurfaceProps } from "./index";
import { planSelection, planTextRange } from "./selection";
import css from "./plan.css?raw";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const fixture = (key: keyof typeof fixtures) => readerPlanSchema.parse(fixtures[key].plan);
const schemes = ["quire-image:"] as const;
const local = async (binding: string) => "quire-image://cache/" + binding;

let root: Root | undefined;
async function mount(props: ReaderPlanSurfaceProps) {
  root ??= createRoot(document.body.appendChild(document.createElement("div")));
  await act(async () => root!.render(<ReaderPlanSurface {...props} />));
}

afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function fragment(ops: Op[], direct: string[]): ReaderPlan {
  const base = fixture("vid");
  return {
    ...base, root: "article", cues: [],
    ops: [...ops, { id: "article", op: "box", element: "article", style: "document", children: direct }],
  };
}

function target(id: string) {
  const node = findPlanTarget(document.body, id);
  expect(node, "mount " + id).toBeDefined();
  return node!;
}

describe("ReaderPlanSurface", () => {
  it("does not classify, rewrite or execute literal text", async () => {
    const plan = fixture("paper");
    const literal = "Abstract [!WARNING] 00:15 ... [0123456789abcdef] <script>alert(1)</script>";
    for (const slot of plan.copy) slot.value = literal;
    await mount({ plan });
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("h1")?.textContent).toBe(literal);
    expect(document.querySelector("h2")?.textContent).toBe(literal);
    expect(document.querySelector("dd")?.dataset.planStyle).toBe("caution");
    expect(document.querySelectorAll("button")).toHaveLength(1);
    expect(document.querySelector("button")?.disabled).toBe(true);
    expect(target(plan.outline[0]!.target).tagName).toBe("H2");
    expect(css).toContain('[data-plan-size="glyph-s"] { inline-size: 1.125rem; block-size: 1.125rem;');
    expect(css).not.toMatch(/:has\(|:only-child|:first-child|:nth-child|\[href/);
  });

  it("keeps 18px action icons grouped and paints explicit labels on transport failure", async () => {
    const plan = fixture("mail");
    const resolveAsset = vi.fn(async () => undefined);
    const onAction = vi.fn();
    await mount({ plan, resolveAsset, onAction, eager: true });
    expect(resolveAsset).toHaveBeenCalledTimes(3);
    expect(document.querySelectorAll('[data-plan-style="row"]')).toHaveLength(2);
    const fold = document.querySelector("details")!;
    expect(fold.open).toBe(false);
    expect(document.querySelectorAll('[data-reader-image="deferred"]')).toHaveLength(4);
    expect(document.querySelectorAll('[data-reader-image="loading"]')).toHaveLength(0);
    expect(target("u15").textContent).toBe("Linux");
    expect(target("u14").hidden).toBe(true);
    await act(async () => {
      revealPlanTarget(document.body, "u3");
      fold.dispatchEvent(new Event("toggle"));
    });
    expect(fold.open).toBe(true);
    expect(resolveAsset).toHaveBeenCalledTimes(7);
    expect([...document.querySelectorAll("a")].map((a) => a.textContent)).toEqual([
      "Facebook", "X", "Threads", "LinkedIn", "Linux", "macOS", "Windows",
    ]);
    expect(target("u3").hasAttribute("href")).toBe(false);
    expect(document.activeElement).toBe(target("u3"));
    target("u3").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    expect(onAction).toHaveBeenLastCalledWith("b1", { external: false });
    target("u15").dispatchEvent(new MouseEvent("click", { ctrlKey: true, bubbles: true }));
    expect(onAction).toHaveBeenLastCalledWith("b9", { external: true });
  });

  it("binds all images in a full plan and preserves icon size through decode failures", async () => {
    const plan = fixture("mailFull");
    await mount({ plan, resolveAsset: local, hostAssetSchemes: schemes, onAction: vi.fn() });
    expect(document.querySelectorAll('img[data-plan-size="glyph-s"]')).toHaveLength(7);
    expect(document.querySelector("details")).toBeNull();
    const first = document.querySelector("img")!;
    expect(first.getAttribute("src")).toBe("quire-image://cache/b0");
    await act(async () => { first.dispatchEvent(new Event("error")); });
    expect(document.querySelector("a")?.textContent).toBe("Facebook");
    expect(document.querySelector('[data-plan-failure="label"]')?.getAttribute("data-plan-size")).toBe("glyph-s");
    expect(document.querySelector("a button")).toBeNull();
  });

  it("never carries a local handle between plans and ignores late answers", async () => {
    const original = fixture("vid");
    const changed = fixture("vid");
    changed.key.revision = "rev2";
    let done!: (value: string) => void;
    const late = new Promise<string>((accept) => { done = accept; });
    const resolveAsset = vi.fn((_binding: string, _signal: AbortSignal) => Promise.resolve("blob:two"))
      .mockImplementationOnce(() => late);
    await mount({ plan: original, resolveAsset });
    const signal = resolveAsset.mock.calls[0]![1];
    expect(target("u0").dataset.readerImage).toBe("loading");
    await mount({ plan: changed, resolveAsset });
    await act(async () => { done("blob:one"); await late; });
    expect(signal.aborted).toBe(true);
    expect(target("u0").getAttribute("src")).toBe("blob:two");
  });

  it("defers host resolution until the placeholder enters the reading window", async () => {
    const plan = fixture("vid");
    const op = plan.ops.find((item) => item.op === "image")!;
    Object.assign(op, { size: "natural", widthPx: 1200, heightPx: 600, density: 3 });
    let intersect!: (target: Element, isIntersecting: boolean) => void;
    const unobserve = vi.fn();
    const disconnect = vi.fn();
    vi.stubGlobal("IntersectionObserver", class {
      constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
        intersect = (target, isIntersecting) => callback([{ target, isIntersecting }]);
      }
      observe() {}
      unobserve = unobserve;
      disconnect = disconnect;
    });
    const resolveAsset = vi.fn(local);
    await mount({ plan, resolveAsset, hostAssetSchemes: schemes });
    const placeholder = target(op.id);
    expect(placeholder.dataset.readerImage).toBe("deferred");
    expect(placeholder.style.maxWidth).toContain("400px");
    intersect(placeholder, false);
    expect(resolveAsset).not.toHaveBeenCalled();
    await act(async () => intersect(placeholder, true));
    expect(resolveAsset).toHaveBeenCalledOnce();
    expect(target(op.id).tagName).toBe("IMG");
    expect(target(op.id).style.maxWidth).toContain("400px");
    expect(unobserve).toHaveBeenCalledWith(placeholder);
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("keeps the caption, UTF-16 cue and action binding independent", async () => {
    const plan = fixture("vid");
    plan.copy.find((s) => s.id === "c2")!.value = "00:03 without inferred seek";
    const onAction = vi.fn();
    await mount({ plan, onAction });
    expect(document.querySelector("figcaption")?.textContent).toBe("00:03 without inferred seek");
    document.querySelector("figcaption")!.click();
    expect(onAction).not.toHaveBeenCalled();
    document.querySelector("button")!.click();
    expect(onAction).toHaveBeenCalledWith("b1", { external: false });
    const cue = plan.cues.find((c) => c.utf16)!;
    const { start, end } = cue.utf16!;
    expect(target(cue.target).textContent!.slice(start, end)).toBe("B");
    expect(findPlanTarget(document.querySelector("article")!, cue.target)).toBe(target(cue.target));
    expect(findPlanTarget(document.body, "unknown")).toBeUndefined();
  });

  it("snaps to complete graphemes across rich text leaves and rejects split persisted targets", async () => {
    const plan = fragment([
      { id: "line", op: "box", element: "p", style: "body", children: ["a", "join", "b", "accent"] },
      { id: "a", op: "text", copy: "c0" }, { id: "join", op: "text", copy: "c1" },
      { id: "b", op: "text", copy: "c2" }, { id: "accent", op: "text", copy: "c3" },
    ], ["line"]);
    plan.copy = ["x👩", "\u200d", "🔬e", "\u0301 end"].map((value, index) => ({ id: "c" + index, value }));
    await mount({ plan });
    const root = target("article");
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(target("b").firstChild!, 1);
    range.setEnd(target("b").firstChild!, 3);
    selection.removeAllRanges();
    selection.addRange(range);
    const ranges = planSelection(root, selection)!;
    expect(ranges).toEqual([
      { op: "a", start: 1, end: 3 }, { op: "join", start: 0, end: 1 },
      { op: "b", start: 0, end: 3 }, { op: "accent", start: 0, end: 1 },
    ]);
    expect(planTextRange(root, ranges)?.toString()).toBe("👩‍🔬e\u0301");
    expect(planTextRange(root, [{ op: "b", start: 0, end: 2 }])).toBeUndefined();
    expect(planTextRange(root, [ranges[0]!, ranges[2]!])).toBeUndefined();
    expect(planTextRange(root, [{ op: "a", start: 0, end: 99 }])).toBeUndefined();
    expect(planTextRange(root, [{ op: "bogus", start: 0, end: 1 }])).toBeUndefined();
    range.setStart(target("line"), 0);
    range.setEnd(target("line"), 4);
    expect(planTextRange(root, planSelection(root, selection)!)?.toString()).toBe("x👩‍🔬e\u0301 end");
    selection.removeAllRanges();
  });

  it("rejects unowned or collapsed content in user selections but lets resolved notes navigate into a closed fold", async () => {
    const plan = fragment([
      { id: "intro", op: "text", copy: "c0" },
      { id: "extra", op: "fold", summary: "c1", style: "normal", initial: "closed", children: ["hidden"] },
      { id: "hidden", op: "text", copy: "c2" },
    ], ["intro", "extra"]);
    plan.copy = ["Start", "Generated", "Secret"].map((value, index) => ({ id: "c" + index, value }));
    await mount({ plan });
    const root = target("article");
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.selectNodeContents(target("hidden"));
    selection.removeAllRanges();
    selection.addRange(range);
    expect(planSelection(root, selection)).toBeUndefined();
    expect(planTextRange(root, [{ op: "hidden", start: 0, end: 6 }])?.toString()).toBe("Secret");
    range.selectNodeContents(root.querySelector("summary")!);
    expect(planSelection(root, selection)).toBeUndefined();
    range.selectNodeContents(root);
    expect(planSelection(root, selection)).toBeUndefined();
    range.collapse(true);
    expect(planSelection(root, selection)).toBeUndefined();
    selection.removeAllRanges();
  });

  it("round-trips a Unicode selection across inline operations and a declared line break", async () => {
    const plan = fragment([
      { id: "par", op: "box", element: "p", style: "body", children: ["first", "newline", "strong"] },
      { id: "first", op: "text", copy: "c0" },
      { id: "newline", op: "break", kind: "line" },
      { id: "strong", op: "box", element: "strong", style: "bold", children: ["last"] },
      { id: "last", op: "text", copy: "c1" },
    ], ["par"]);
    plan.copy.find((item) => item.id === "c0")!.value = "prefix A😀";
    plan.copy.find((item) => item.id === "c1")!.value = "第二行。";
    await mount({ plan });
    const selection = window.getSelection()!;
    const range = document.createRange();
    range.setStart(target("first").firstChild!, 7);
    range.setEnd(target("last").firstChild!, 3);
    selection.removeAllRanges();
    selection.addRange(range);
    const result = planSelection(target("article"), selection)!;
    expect(result).toEqual([{ op: "first", start: 7, end: 10 }, { op: "last", start: 0, end: 3 }]);
    const located = planTextRange(target("article"), result)!;
    expect(located.toString()).toBe("A😀第二行");
    expect(located.startContainer).toBe(range.startContainer);
    expect(located.endContainer).toBe(range.endContainer);
    expect([located.startOffset, located.endOffset]).toEqual([7, 3]);
    selection.removeAllRanges();
  });

  it("preserves header references, row spans and names in parallel surfaces", () => {
    const plan = fixture("tab");
    document.body.innerHTML = renderToStaticMarkup(<><ReaderPlanSurface plan={plan} /><ReaderPlanSurface plan={plan} /></>);
    const surfaces = [...document.querySelectorAll<HTMLElement>("[data-reader-plan]")];
    expect(surfaces).toHaveLength(2);
    for (const surface of surfaces) {
      const cell = findPlanTarget(surface, "u26") as HTMLTableCellElement;
      expect(cell.textContent).toBe("2W");
      const heads = cell.headers.split(" ").map((id) => document.getElementById(id)!);
      expect(heads.every((el) => surface.contains(el))).toBe(true);
      expect(heads.map((el) => el.textContent)).toEqual(["A", "V2", "功耗"]);
      expect(heads[0]!.getAttribute("rowspan")).toBe("2");
      expect(heads[0]!.getAttribute("scope")).toBe("rowgroup");
      expect(surface.querySelector('[role="region"]')?.getAttribute("tabindex")).toBe("0");
    }
    expect(findPlanTarget(surfaces[0]!, "u26")!.id).not.toBe(findPlanTarget(surfaces[1]!, "u26")!.id);
  });

  it("uses declared dimensions, title, failure branch and opt-in retry", async () => {
    const plan = fixture("vid");
    const image = plan.ops.find((op) => op.op === "image")!;
    Object.assign(image, { widthPx: 800, heightPx: 400, size: "bounded", maxPx: 390, title: "c2", retry: true });
    const resolveAsset = vi.fn(local).mockResolvedValueOnce("https://example.org/image");
    await mount({ plan, resolveAsset, hostAssetSchemes: schemes });
    expect(target("u0").dataset.planFailure).toBe("placeholder");
    expect(document.querySelector("img")).toBeNull();
    await act(async () => target("u0").querySelector("button")!.click());
    expect(target("u0").getAttribute("width")).toBe("800");
    expect(target("u0").getAttribute("height")).toBe("400");
    expect(target("u0").title).toBe("总线接线");
    expect(target("u0").style.maxWidth).toContain("390px");
    expect(resolveAsset).toHaveBeenCalledTimes(2);
  });

  it("dispatches formula, code, video, page and unsupported assets by explicit adapter", async () => {
    const plan = fragment([
      { op: "surface", id: "eq", adapter: "mathml", style: "math-inline", asset: "r0", label: "c0", failure: "c1" },
      { op: "surface", id: "code", adapter: "code-highlighter", style: "code-block", asset: "r1", label: "c0", failure: "c1" },
      { op: "surface", id: "video", adapter: "video", style: "video", asset: "r2", label: "c0", failure: "c1", poster: "r3" },
      { op: "surface", id: "page", adapter: "pdf-page", style: "poster", asset: "r4", label: "c0", failure: "c1" },
      { op: "surface", id: "missing", adapter: "typst-math", style: "math-inline", asset: "r5", label: "c0", failure: "c1" },
    ], ["eq", "code", "video", "page", "missing"]);
    plan.assets = Array.from({ length: 6 }, (_, i) => ({ id: "r" + i, binding: "b" + i }));
    const literal = "  [!NOTE] <b>code</b>\n\n";
    const getSource = vi.fn((binding: string) => binding === "b0"
      ? '<math xmlns="http://www.w3.org/1998/Math/MathML"><mi>x</mi></math>' : literal);
    await mount({
      plan, getSource,
      resolveAsset: async (binding) => binding === "b5" ? undefined : "blob:" + binding,
      resolveStream: async (binding) => "blob:stream-" + binding,
    });
    expect(target("eq").querySelector("math mi")?.textContent).toBe("x");
    expect(target("code").querySelector("pre code")?.textContent).toBe(literal);
    expect(target("code").querySelector("b")).toBeNull();
    expect(target("video").querySelector("video")?.getAttribute("src")).toBe("blob:stream-b2");
    expect(target("video").querySelector("video")?.getAttribute("poster")).toBe("blob:b3");
    expect(target("page").querySelector("img")?.alt).toBe("总线接线");
    expect(target("missing").textContent).toBe("播放此处");
    expect(getSource.mock.calls.map(([id]) => id)).toEqual(["b0", "b1"]);
    await mount({ plan, getSource: () => { throw new Error("expired"); } });
    expect(target("eq").textContent).toBe("播放此处");
    expect(target("code").textContent).toBe("播放此处");
  });

  it("preserves MathML spans and vector variants without forwarding executable attributes", async () => {
    const plan = fragment([
      { op: "surface", id: "eq", adapter: "mathml", style: "math-inline", asset: "r0", label: "c0", failure: "c1" },
    ], ["eq"]);
    await mount({ plan, getSource: () => '<math><mtable><mtr><mtd columnspan="2" rowspan="3" onclick="bad()">' +
      '<mi mathvariant="bold" href="https://example.org">A</mi><mi mathvariant="normal">A</mi></mtd></mtr></mtable></math>' });
    const cell = target("eq").querySelector("math mtd")!;
    expect(cell.getAttribute("columnspan")).toBe("2");
    expect(cell.getAttribute("rowspan")).toBe("3");
    expect([...cell.querySelectorAll("mi")].map((el) => el.getAttribute("mathvariant"))).toEqual(["bold", "normal"]);
    expect(css).toContain('[mathvariant="bold"] { font-weight: 700;');
    expect(css).toContain('[mathvariant="normal"] { font-weight: 400;');
    expect(target("eq").querySelector("[onclick],[href]")).toBeNull();
  });

  it("uses the declared copy on malformed, oversized, or deeply nested MathML", async () => {
    const plan = fragment([
      { op: "surface", id: "eq", adapter: "mathml", style: "math-inline", asset: "r0", label: "c0", failure: "c1" },
    ], ["eq"]);
    for (const source of [
      "<math><script>bad()</script></math>",
      "<math>" + "<mrow>".repeat(129) + "<mi>x</mi>" + "</mrow>".repeat(129) + "</math>",
      "<math><mtext>" + "x".repeat(10_001) + "</mtext></math>",
    ]) {
      await mount({ plan, getSource: () => source });
      expect(target("eq").textContent).toBe("播放此处");
      expect(target("eq").querySelector("[data-plan-failure]")).not.toBeNull();
      expect(target("eq").querySelector('script,[data-reader-math-enhancement="pending"]')).toBeNull();
    }
  });

  it("preserves literal code and copy bytes for unknown syntax and over-budget highlighting", async () => {
    const plan = fragment([
      { op: "surface", id: "code", adapter: "code-highlighter", style: "code-block", asset: "r0", label: "c0", failure: "c1", syntax: "c2" },
    ], ["code"]);
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    for (const [syntax, source] of [
      ["constructor", "function test() { return true; }\r\n"],
      ["js other-class", "<script>alert(1)</script>\n\n"],
      ["ts", "a".repeat(80_001)],
    ] as const) {
      const variant = { ...plan, copy: plan.copy.map((copy) => copy.id === "c2" ? { ...copy, value: syntax } : copy) };
      await mount({ plan: variant, getSource: () => source });
      const pre = target("code").querySelector("pre")!;
      expect(pre.dataset.readerCode).toBe("raw");
      expect(pre.dataset.readerCodeEnhancement).toBe("skipped");
      expect(pre.textContent).toBe(source);
      expect(pre.classList.contains("other-class")).toBe(false);
      expect(pre.querySelector("script")).toBeNull();
      await act(async () => target("code").querySelector("button")!.click());
      expect(writeText).toHaveBeenLastCalledWith(source);
    }
  });

  it("settles the declared highlighter and never shows its tokens after the source changes", async () => {
    const plan = fragment([
      { op: "surface", id: "code", adapter: "code-highlighter", style: "code-block", asset: "r0", label: "c0", failure: "c1", syntax: "c2" },
    ], ["code"]);
    plan.copy.find((item) => item.id === "c2")!.value = "js";
    const source = "  const value = '<img>';\n\n";
    await mount({ plan, getSource: () => source });
    const pre = target("code").querySelector("pre")!;
    for (let i = 0; i < 100 && pre.dataset.readerCodeEnhancement === "pending"; i++) {
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    }
    expect(pre.dataset.readerCodeEnhancement).toBe("settled");
    expect(pre.dataset.readerCode).toBe("highlighted");
    expect(pre.querySelector(".reader-code-token")).not.toBeNull();
    expect(pre.textContent).toBe(source);
    expect(pre.querySelector("img")).toBeNull();
    const next = "a".repeat(80_001);
    await mount({ plan, getSource: () => next });
    expect(pre.dataset.readerCodeEnhancement).toBe("skipped");
    expect(pre.textContent).toBe(next);
  });

  it("mounts long nested sections progressively without splitting a flow item", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (fn: FrameRequestCallback) => frames.push(fn));
    vi.stubGlobal("cancelAnimationFrame", () => {});
    const blocks: Box[] = Array.from({ length: 120 }, (_, i) => ({
      id: "p" + i, op: "box", element: "p", style: "body", children: ["t" + i],
    }));
    const plan = fragment([
      { op: "box", id: "s", element: "section", style: "normal", children: blocks.map((b) => b.id) },
      ...blocks, ...blocks.map<Op>((_block, i) => ({ id: "t" + i, op: "text", copy: "c0" })),
    ], ["s"]);
    const complete = vi.fn();
    await mount({ plan, onContentComplete: complete });
    expect(document.querySelectorAll("p")).toHaveLength(24);
    const section = target("s");
    section.scrollIntoView = vi.fn();
    revealPlanTarget(document.body, "s");
    expect(document.activeElement).toBe(section);
    expect(section.scrollIntoView).toHaveBeenCalledWith({ block: "start", inline: "nearest" });
    expect(target("p23").textContent).toBe("总线接线");
    expect(complete).not.toHaveBeenCalled();
    expect(revealPlanTarget(document.body, "p119")).toBeUndefined();
    await act(async () => frames.shift()!(1));
    expect(document.querySelectorAll("p")).toHaveLength(72);
    await act(async () => frames.shift()!(2));
    expect(document.querySelectorAll("p")).toHaveLength(120);
    expect(complete).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(target("p119"));
  });
});
