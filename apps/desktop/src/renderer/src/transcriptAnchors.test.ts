// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { deepLinkWithTimestamp, indexReaderCues, rangeForMediaTime, readerSelectionTime, showReaderCues } from "./transcriptAnchors";

describe("transcriptAnchors", () => {
  it("tracks overlapping primary-clock intervals without extending them into gaps", () => {
    const base = { target: "turn", clock: "primary", startMs: 0, endMs: 10_000 };
    const span = { ...base, target: "word", startMs: 500, endMs: 700, utf16: { start: 1, end: 3 } };
    const at = indexReaderCues([base, span, { ...base, target: "later", startMs: 12_000, endMs: 32_000 }]);
    expect(at(.5)).toEqual([span, base]);
    expect(at(.7)).toEqual([base]);
    expect(at(11)).toEqual([]);
    expect(at(32)).toEqual([]);
    const root = document.createElement("article");
    root.innerHTML = '<div data-reader-plan="r-"><section id="r-turn" data-reader-op="turn">' +
      '<span id="r-word" data-reader-op="word">A😀B</span></section></div>';
    const cleanup = showReaderCues(root, [base]);
    expect(root.querySelector("section")!.dataset.activeTurn).toBe("true");
    cleanup();
    expect(root.querySelector("section")!.dataset.activeTurn).toBeUndefined();
    const selection = document.createRange();
    const text = root.querySelector("span")!.firstChild!;
    selection.setStart(text, 1);
    selection.setEnd(text, 3);
    expect(readerSelectionTime(root, [base, span], selection)).toEqual([.5, .7]);
    expect(rangeForMediaTime(root, [base, span], [.5, .7])?.toString()).toBe("😀");
    expect(rangeForMediaTime(root, [base, span], [11, 12])).toBeUndefined();
    expect(rangeForMediaTime(root, [base, { ...base, target: "word" }], [.5, .7])).toBeUndefined();
    expect(rangeForMediaTime(root, [span, { ...span, utf16: { start: 3, end: 4 } }], [.5, .7])).toBeUndefined();
    selection.setStart(text, 3);
    selection.setEnd(text, 4);
    expect(readerSelectionTime(root, [span], selection)).toBeUndefined();
  });

  it("formats timestamped deep links", () => {
    expect(deepLinkWithTimestamp("https://www.youtube.com/watch?v=abc123", 278.9)).toBe("https://www.youtube.com/watch?v=abc123&t=278");
    expect(deepLinkWithTimestamp("https://dwarkesh.example.test/p/ep1", 278.9)).toBe("https://dwarkesh.example.test/p/ep1#t=278");
  });
});
