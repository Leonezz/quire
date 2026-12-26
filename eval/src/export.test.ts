// EXPORT=1 writes review material: eval/out/<slug>/{source.txt,extracted.md,summary.json}
// and a browsable copy of the corpus for the renderer preview (public/dev/corpus).
// EXPORT_SLUGS=a,b limits it to those slugs (merged into the existing index); EXPORT_RESULT=<path>
// writes the ExportResult as JSON (the render capture reads it). The logic lives in ./export.
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { DOCUMENT_SCHEMA, type ContentDocument } from "@read/content";
import type { ArticleNormalizationOutcome } from "@read/normalize";
import { expect, it } from "vitest";
import { planLinkFacts } from "../render/page-facts";
import { captureInventory, exportCorpus, preparePreview, previewId } from "./export";
import { readArticleContent, summarize } from "./summarize";

it("exports the stored web view and the same bibliographic summary without leaking the body into the index", () => {
  const finalUrl = "https://example.org/publications/article";
  const fetchedAt = "2026-12-15T07:30:00.000Z";
  const prepared = preparePreview({
    slug: "sample", url: "https://example.org/redirect", finalUrl, fetchedAt, framework: "html", generator: "", tags: ["tables"],
    bytes: new TextEncoder().encode(`<html><head><title>Field notes</title>
      <meta name="citation_journal_title" content="Field Journal">
      <meta name="citation_author" content="Ada Lovelace"></head>
      <body><article><h1>Field notes</h1><p>${"Every record names the captured page and stores an independent copy of the observations. ".repeat(10)}</p></article></body></html>`),
  });
  if (!prepared.ok) throw new Error(prepared.summary.problems.join(", "));
  const { record, entry } = prepared;
  expect(record).toMatchObject({
    id: previewId({ slug: "sample", finalUrl }), primaryView: "web", readyViews: ["web"], tags: [],
    views: [{ id: "web", status: "ready", mediaType: "text/html", url: finalUrl, fetchedAt }],
    reader: { schema: DOCUMENT_SCHEMA }, kind: "journalArticle", publication: "Field Journal",
  });
  expect(record.id).toMatch(/^[a-f0-9]{16}$/);
  expect(previewId({ slug: "same-url-different-capture", finalUrl })).not.toBe(record.id);
  expect(record.meta).toEqual(record.extracted);
  expect(entry).toMatchObject({ id: record.id, slug: "sample", readyViews: record.readyViews, kind: record.kind, byline: record.byline, publication: record.publication });
  for (const field of ["reader", "plain", "markdown", "meta", "extracted", "problems"]) expect(entry).not.toHaveProperty(field);
});

it("summarizes only verified content, including nested tables and explicit losses", () => {
  const doc: ContentDocument = {
    schema: DOCUMENT_SCHEMA, documentId: "article", revision: "rev1", profiles: ["article"],
    meta: { id: "meta", extent: "partial", titleNode: "title" },
    sources: [{ id: "capture", kind: "html", coverage: "full", retention: "stored" }],
    body: [
      { id: "title", func: "heading", level: 1, body: [{ id: "headline", func: "text", text: "Article" }] },
      { id: "topic", func: "heading", level: 2, body: [{ id: "section", func: "text", text: "Results" }] },
      { id: "actions", func: "q.actions", name: "References", purpose: "navigate", items: [
        { id: "jump", func: "link", name: "Results", purpose: "navigate", dest: { kind: "node", target: "topic" },
          body: [{ id: "jumpText", func: "text", text: "Results" }] },
        { id: "open", func: "link", name: "Details", purpose: "navigate", dest: { kind: "url", url: "https://e.com/details" },
          body: [{ id: "openText", func: "text", text: "Details" }] },
      ] },
      { id: "figure", func: "figure", kind: "table", body: [
        { id: "table", func: "table", rows: 1, columns: 1, headRows: 0, footRows: 0, cells: [
          { id: "cell", func: "table.cell", x: 0, y: 0, rowspan: 1, colspan: 1, header: false, body: [
            { id: "p", func: "par", body: [
              { id: "value", func: "text", text: "Cell text" },
              { id: "img", func: "image", role: "icon", source: "resource" },
            ] },
          ] },
        ] },
      ] },
    ],
    resources: [{ id: "resource", kind: "image", variants: [
      { id: "png", mime: "image/png", locator: { kind: "remote", url: "https://e.com/icon.png" } },
    ] }],
    relations: [], assessments: [],
    provenance: [{ id: "gap", source: "capture", loc: { kind: "dom", path: "article > iframe" }, outcome: "blocked", reason: "external", targets: [] }],
    diagnostics: [{ stage: "select", severity: "warning", code: "EMBED_BLOCKED", detail: "External frame", evidence: ["gap"] }],
  };
  const content = JSON.stringify(doc);
  const hash = (text: string): `sha256:${string}` => `sha256:${createHash("sha256").update(text).digest("hex")}`;
  const identity = hash(content);
  const outcome: ArticleNormalizationOutcome = {
    ok: true, problems: [],
    article: {
      source: "https://e.com/", title: "Article", sourceIdentity: identity, sourceFingerprint: identity,
      materialization: {
        identity, sourceIdentity: identity,
        provenance: {
          captureIdentity: identity, producer: { key: "html", version: "1", evidence: [] }, rulesApplied: [],
          selectedCandidate: { role: "full", sourcePath: "article", mediaType: "text/html" },
        },
        quality: { completeness: "declared_full", conformance: "conformant", safety: "safe", identityConfidence: "strong", warnings: [] },
        representations: [
          { schema: DOCUMENT_SCHEMA, purpose: "reader", content, contentIdentity: identity },
          { schema: "agent.gfm.v1", purpose: "agent", content: "Cell text", contentIdentity: hash("Cell text") },
        ],
      },
    },
  };
  expect(summarize(outcome)).toMatchObject({
    ok: true, first: "Cell text", last: "Cell text", headings: ["Results"], losses: 1, problems: ["EMBED_BLOCKED"],
    counts: { headings: { h2: 1 }, words: 2, figures: 1, tables: 1, images: 1, links: 2 },
  });
  const { imageNodes, links } = captureInventory(doc);
  expect(imageNodes).toMatchObject([{ role: "icon", url: "https://e.com/icon.png", op: expect.any(String) }]);
  const jump = links.find((l) => "target" in l)!;
  const open = links.find((l) => "url" in l)!;
  expect(planLinkFacts([jump.op], links)).toEqual({ links: [], internalLinks: { total: 1, missing: ["Results"] } });
  expect(planLinkFacts([jump.op, jump.target, open.op], links)).toEqual({
    links: ["https://e.com/details"], internalLinks: { total: 1, missing: [] },
  });
  const reps = outcome.article.materialization.representations;
  const reader = reps[0]!;
  reader.content = JSON.stringify({ ...doc, body: [], meta: { id: "meta", extent: "unknown" } });
  expect(readArticleContent(outcome)).toMatchObject({ ok: false, problems: ["CONTENT_DOCUMENT_EMPTY"] });
  reader.content = JSON.stringify({ ...doc, resources: [] });
  expect(summarize(outcome).problems).toContain("CONTENT_DOCUMENT_INVALID");
  reps.shift();
  expect(summarize(outcome)).toMatchObject({ ok: false, problems: ["CONTENT_DOCUMENT_MISSING"] });
});

it.skipIf(!process.env.EXPORT)("exports review material and the preview corpus", () => {
  const slugs = (process.env.EXPORT_SLUGS ?? "").split(",").map((slug) => slug.trim()).filter(Boolean);
  const result = exportCorpus({ slugs });
  if (process.env.EXPORT_RESULT) writeFileSync(process.env.EXPORT_RESULT, JSON.stringify(result));
});
