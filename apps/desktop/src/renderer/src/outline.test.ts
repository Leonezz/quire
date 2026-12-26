// @vitest-environment jsdom
import type { ReaderPlan } from "@read/content";
import { describe, expect, it } from "vitest";
import { outlineOf, sectionForRange } from "./outline";

const plan = {
  copy: [{ id: "a", value: "Model" }, { id: "b", value: "Results" }, { id: "c", value: "Editor’s summary" }],
  outline: [
    { target: "p1", label: "a", level: 2, summary: "c" },
    { target: "p2", label: "b", level: 7 },
  ],
} as ReaderPlan;

describe("reader outline", () => {
  it("uses explicit plan labels, levels and summaries without inspecting document text", () => {
    expect(outlineOf(plan)).toEqual([
      { id: "p1", label: "Model", level: 2, summary: "Editor’s summary" },
      { id: "p2", label: "Results", level: 7 },
    ]);
    expect(outlineOf({ ...plan, outline: [] })).toEqual([]);
  });

  it("locates a citation section by plan targets despite unrelated headings", () => {
    const root = document.createElement("article");
    root.innerHTML = '<div data-reader-plan="r-"><div data-reader-op="p1" id="r-p1">First</div>' +
      '<h2>Unrelated</h2><p>Claim</p><div data-reader-op="p2" id="r-p2">Second</div></div>';
    const range = document.createRange();
    range.selectNodeContents(root.querySelector("p")!);
    expect(sectionForRange(root, outlineOf(plan), range)).toBe("Model");
    range.selectNodeContents(root.querySelector("#r-p2")!);
    expect(sectionForRange(root, outlineOf(plan), range)).toBe("Model › Results");
  });
});
