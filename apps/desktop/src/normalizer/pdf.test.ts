import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { installReadableStreamAsyncIterator } from "../shared/readableStreamPolyfill";
import { inspectPdf, largestTextRun } from "./pdf";

const upright = (str: string, height: number) => ({ str, height, transform: [height, 0, 0, height, 72, 700] });
const rotated = (str: string, height: number) => ({ str, height, transform: [0, height, -height, 0, 20, 300] });

describe("largestTextRun", () => {
  it("joins the first run of the largest upright type and ignores stamps", () => {
    const items = [rotated("arXiv:1706.03762v7 [cs.CL] 2 Aug 2023", 20), upright("Attention Is", 17.2), upright("All You Need", 17.2), upright("Ashish Vaswani", 12), upright("Abstract", 12)];
    expect(largestTextRun(items)).toBe("Attention Is All You Need");
  });

  it("stops at the first smaller item and tolerates slight size differences within the title", () => {
    expect(largestTextRun([upright("Momentum,", 14), upright("revisited", 13.3), upright("by someone", 10)])).toBe("Momentum, revisited");
  });

  it("returns nothing for empty, tiny or unreasonably long candidates", () => {
    expect(largestTextRun([])).toBeUndefined();
    expect(largestTextRun([upright("  ", 30), upright("A", 30)])).toBeUndefined();
    expect(largestTextRun([upright("x".repeat(301), 30)])).toBeUndefined();
  });
});

describe("inspectPdf", () => {
  const fixture = () => readFile(join(__dirname, "__fixtures__", "two-pages.pdf"));

  it("reads metadata and samples text across pages", async () => {
    const inspection = await inspectPdf(new Uint8Array(await fixture()));
    expect(inspection).toMatchObject({
      pages: 2,
      title: "Attention is not all you need",
      author: "A. Researcher",
      textLayer: "available",
    });
    expect(inspection.sampleText).toContain("Second page");
  });

  it("reports a missing text layer and title on an untitled scan", async () => {
    // Blank the Info title and text runs without moving the PDF cross-reference table.
    const source = (await fixture()).toString("latin1");
    const blank = source.replace("/Title (Attention is not all you need)", "/Title (                             )")
      .replace(/\(([^)]*)\) Tj/g, (m) => `(${" ".repeat(m.length - 5)}) Tj`);
    const inspection = await inspectPdf(Uint8Array.from(blank, (c) => c.charCodeAt(0)));
    expect(inspection.title).toBeUndefined();
    expect(inspection.textLayer).toBe("absent");
  });

  it("rejects bytes that only claim to be a PDF", async () => {
    const invalid = new TextEncoder().encode("%PDF-1.7 nothing here");
    await expect(inspectPdf(invalid)).rejects.toMatchObject({ code: "PDF_INVALID" });
  });

  it("extracts text when ReadableStream lacks native Symbol.asyncIterator (WebKit < 27)", async () => {
    const proto = ReadableStream.prototype as unknown as Record<PropertyKey, unknown>;
    const asyncIterDesc = Object.getOwnPropertyDescriptor(proto, Symbol.asyncIterator);
    const valuesDesc = Object.getOwnPropertyDescriptor(proto, "values");
    try {
      delete proto[Symbol.asyncIterator];
      delete proto.values;
      expect(typeof proto[Symbol.asyncIterator]).toBe("undefined");

      installReadableStreamAsyncIterator();
      expect(typeof proto[Symbol.asyncIterator]).toBe("function");

      const inspection = await inspectPdf(new Uint8Array(await fixture()));
      expect(inspection).toMatchObject({
        pages: 2,
        title: "Attention is not all you need",
        textLayer: "available",
      });
      expect(inspection.sampleText).toContain("Second page");
    } finally {
      if (valuesDesc) Object.defineProperty(proto, "values", valuesDesc);
      else delete proto.values;
      if (asyncIterDesc) Object.defineProperty(proto, Symbol.asyncIterator, asyncIterDesc);
      else delete proto[Symbol.asyncIterator];
    }
  });
});
