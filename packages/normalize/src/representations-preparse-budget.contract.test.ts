import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { normalizeFeedCapture } from "./module";
import * as readerDocumentV2 from "./reader-document-v2";
import { createRepresentations } from "./representations";

const ERROR_CODE = "SOURCE_REPRESENTATION_BUDGET_EXCEEDED";

describe("HTML representation pre-parse budget", () => {
  it("rejects over-depth feed HTML before constructing a Reader V2 AST", () => {
    const parseV2 = vi.spyOn(readerDocumentV2, "readerDocumentV2FromHtml");
    const content = `${"<div>".repeat(41)}evidence${"</div>".repeat(41)}`;

    try {
      expect(() =>
        createRepresentations({
          baseUri: "https://example.test/feed/item",
          content,
          maxDepth: 40,
          maxNodes: 10_000,
          maxOutputBytes: 64 * 1024,
          mediaType: "text/html",
          outputBudgetErrorCode: ERROR_CODE,
          producerKey: "generic",
          title: "Bounded feed entry",
        }),
      ).toThrowError(ERROR_CODE);
      expect(parseV2).not.toHaveBeenCalled();
    } finally {
      parseV2.mockRestore();
    }
  });

  it.each([
    "<h1></table>".repeat(60),
    "<h1>".repeat(60),
    "<tr><li>".repeat(60),
    "<tfoot><tbody>".repeat(60),
    "<colgroup>".repeat(60),
    `${"<div>".repeat(39)}<td><th>`,
  ])("rejects parser-repaired malformed HTML before Reader V2 AST parsing", (content) => {
    const parseV2 = vi.spyOn(readerDocumentV2, "readerDocumentV2FromHtml");

    try {
      expect(() =>
        createRepresentations({
          baseUri: "https://example.test/feed/item",
          content,
          maxDepth: 40,
          maxNodes: 10_000,
          maxOutputBytes: 64 * 1024,
          mediaType: "text/html",
          outputBudgetErrorCode: ERROR_CODE,
          producerKey: "generic",
          title: "Bounded feed entry",
        }),
      ).toThrowError(ERROR_CODE);
      expect(parseV2).not.toHaveBeenCalled();
    } finally {
      parseV2.mockRestore();
    }
  });

  it("rejects an over-depth RSS HTML candidate before Reader V2 AST parsing and falls back", () => {
    const parseV2 = vi.spyOn(readerDocumentV2, "readerDocumentV2FromHtml");
    const nested = `${"<div>".repeat(41)}evidence${"</div>".repeat(41)}`;
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel>
        <title>Bounded feed</title>
        <link>https://example.test/</link>
        <description>Research updates</description>
        <item>
          <title>Over-depth entry</title>
          <link>https://example.test/feed/item</link>
          <description><![CDATA[${nested}]]></description>
        </item>
      </channel></rss>`;
    const bytes = new TextEncoder().encode(xml);

    try {
      const result = normalizeFeedCapture({
        budget: {
          maxBytes: 1024 * 1024,
          maxDepth: 40,
          maxEntries: 100,
          maxEntryOutputBytes: 512 * 1024,
          maxNodes: 10_000,
          maxTotalOutputBytes: 4 * 1024 * 1024,
        },
        capture: {
          baseLocator: "https://example.test/feed.xml",
          bytes,
          contentIdentity:
            `sha256:${createHash("sha256").update(bytes).digest("hex")}` as const,
          mediaType: "application/rss+xml",
        },
      });

      expect(result.ok).toBe(true);
      expect(parseV2).not.toHaveBeenCalled();
    } finally {
      parseV2.mockRestore();
    }
  });
});
