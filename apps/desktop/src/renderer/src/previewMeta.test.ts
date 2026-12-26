// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import type { MaterialRecord } from "../../shared/contracts";
import { applyOverrides, mergeOverrides, overlayRecord, overlaySummary } from "./previewMeta";
import sample from "./dev/sample-material.json";

describe("preview metadata model", () => {
  it("merges like the engine: undefined keeps, empty clears, values replace", () => {
    const current = { title: "Mine", creators: [{ role: "author" as const, name: "A" }], tags: ["x"] };
    expect(mergeOverrides(current, { shortTitle: "Short" })).toEqual({ ...current, shortTitle: "Short" });
    expect(mergeOverrides(current, { title: "" })).toEqual({ creators: current.creators, tags: ["x"] });
    expect(mergeOverrides(current, { creators: [] })).toEqual({ title: "Mine", tags: ["x"] });
    expect(mergeOverrides(current, { creators: [{ role: "editor", name: "Lovelace, Ada" }] }).creators).toEqual([{ role: "editor", name: "Lovelace, Ada", given: "Ada", family: "Lovelace" }]);
    expect(mergeOverrides(current, { tags: ["A", "a", " b "] }).tags).toEqual(["A", "b"]);
    expect(mergeOverrides({}, { date: "2024-05" }).date).toBe("2024-05");
    expect(() => mergeOverrides({}, { date: "05/2024" })).toThrow(/YYYY-MM/);
    expect(() => mergeOverrides({}, { kind: "poem" as never })).toThrow(/Unknown material type/);
    expect(() => mergeOverrides({}, { creators: [{ role: "author", name: " " }] })).toThrow(/needs a name/);
  });

  it("keeps explicit metadata and the display byline without deriving either from the URL or punctuation", () => {
    expect(applyOverrides({ title: "E", date: "2020" }, { title: "O" })).toEqual({ title: "O", date: "2020" });
    const byline = "Research and Development; A & B";
    const url = "https://arxiv.org/about";
    const extracted = { kind: "webpage" as const, title: "About", creators: [{ role: "author" as const, name: byline }] };
    const source: MaterialRecord = { ...sample as unknown as MaterialRecord, url, finalUrl: url, byline, extracted, meta: extracted };
    const row = overlaySummary(source, { title: "Edited" });
    expect(row).toMatchObject({ title: "Edited", kind: "webpage", byline });
    expect(overlayRecord(source, undefined)).toMatchObject({ kind: "webpage", byline, meta: extracted });
    const overrides = { kind: "report" as const, creators: [{ role: "author" as const, name: "Ada" }] };
    expect(overlayRecord(source, overrides)).toMatchObject({ byline: "Ada", kind: "report", extracted });
    expect(overlaySummary(source, overrides)).toMatchObject({ byline: "Ada", kind: "report" });
  });
});
