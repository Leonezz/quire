import { z } from "zod";
import { count, direction, id, nonEmpty, positive, tag, uniqueIds } from "./fields";

export type { Dir, Id } from "./fields";
export const DOCUMENT_SCHEMA = "content.document.v1";
const webUrl = nonEmpty.regex(/^https?:\/\/[^\s]+$/u);
const profile = z.enum(["article", "newsletter", "scholarly", "technical", "book", "transcript", "generic"]);
export const confidence = z.enum(["high", "medium", "low", "unknown"]);
const sourceFlow = z.enum(["row", "column", "grid", "unknown"]).optional();
const base = {
  id, label: nonEmpty.optional(), numberText: nonEmpty.optional(), lang: nonEmpty.optional(), dir: direction.optional(),
};

const dest = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("url"), url: webUrl }),
  z.strictObject({ kind: z.literal("email"), address: nonEmpty }),
  z.strictObject({ kind: z.literal("node"), target: id }),
  z.strictObject({ kind: z.literal("resource"), target: id }),
  z.strictObject({ kind: z.literal("unresolved"), original: nonEmpty, fallbackUrl: webUrl.optional() }),
  z.strictObject({ kind: z.literal("moment"), media: id, atMs: count }),
  z.strictObject({
    kind: z.literal("material"), materialId: nonEmpty, documentId: id.optional(), revision: id.optional(), node: id.optional(),
  }).refine((d) => (d.documentId !== undefined) === (d.revision !== undefined) && (!d.node || !!d.documentId)),
]);

const meta = z.strictObject({
  id, titleNode: id.optional(), primaryMedia: id.optional(), authors: z.array(nonEmpty).optional(), publication: nonEmpty.optional(),
  date: nonEmpty.optional(), doi: nonEmpty.optional(), canonical: webUrl.optional(), issue: nonEmpty.optional(),
  extent: z.enum(["full", "abstract", "summary", "excerpt", "index", "partial", "unknown"]),
  workKind: z.enum(["article", "newsletter", "journal-article", "preprint", "paper", "report", "standard",
    "book", "lecture", "conversation", "artifact", "other", "unknown"]).optional(),
  companions: z.array(z.strictObject({
    kind: z.enum(["pdf", "full-text", "original", "media", "supplement"]), dest, name: nonEmpty,
  })).min(1).optional(),
});
const source = z.strictObject({
  id, kind: z.enum(["html", "rss", "atom", "mime", "pdf", "markdown", "transcript", "media", "plain", "generated"]),
  coverage: z.enum(["full", "excerpt", "unknown", "partial"]),
  retention: z.enum(["stored", "reference", "missing"]), snapshot: nonEmpty.optional(), lang: nonEmpty.optional(),
});
const resourceVariant = z.strictObject({
  id, mime: nonEmpty,
  locator: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("blob"), key: nonEmpty }),
    z.strictObject({ kind: z.literal("remote"), url: webUrl }),
    z.strictObject({ kind: z.literal("inline"), data: nonEmpty }),
    z.strictObject({ kind: z.literal("figure"), url: nonEmpty }),
    z.strictObject({ kind: z.literal("part"), source: id, part: nonEmpty }),
    z.strictObject({ kind: z.literal("missing"), reason: nonEmpty }),
  ]),
  digest: nonEmpty.optional(), widthPx: positive.optional(), heightPx: positive.optional(),
  density: z.number().positive().optional(), theme: z.enum(["light", "dark", "any"]).optional(),
});
const resource = z.strictObject({
  id, kind: z.enum(["image", "audio", "video", "document", "dataset", "attachment"]),
  variants: z.array(resourceVariant).min(1), durationMs: count.optional(), name: nonEmpty.optional(),
});

export const scalarRange = z.strictObject({ unit: z.literal("scalar"), start: count, end: count });
export const rect = z.strictObject({
  x: z.number().min(0).max(1), y: z.number().min(0).max(1),
  w: z.number().positive().max(1), h: z.number().positive().max(1),
});
export const sourceLoc = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("dom"), path: nonEmpty, part: nonEmpty.optional(), textRange: scalarRange.optional() }),
  z.strictObject({ kind: z.literal("pdf"), page: positive, rects: z.array(rect).min(1) }),
  z.strictObject({ kind: z.literal("bytes"), start: count, end: count }),
  z.strictObject({ kind: z.literal("time"), startMs: count, endMs: count }),
  z.strictObject({ kind: z.literal("path"), path: nonEmpty }),
  z.strictObject({ kind: z.literal("unknown"), reason: nonEmpty }),
]);
const evidence = z.strictObject({
  id, source: id, loc: sourceLoc, outcome: z.enum(["mapped", "merged", "excluded", "blocked", "deferred"]),
  targets: uniqueIds, reason: nonEmpty.optional(),
});
const assessment = z.strictObject({
  node: id, field: tag, method: z.enum(["declared", "rule", "model", "user"]),
  confidence, evidence: uniqueIds, by: nonEmpty.optional(),
}).refine((a) => (a.method !== "rule" && a.method !== "model") || a.by !== undefined);

const relation = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("depictsAt"), from: id, media: id, atMs: count }),
  z.strictObject({ kind: z.literal("timed"), from: id, media: id, startMs: count, endMs: count, range: scalarRange.optional() }),
  z.strictObject({ kind: z.enum(["describes", "supplements", "related", "illustrates", "derivedFrom", "translationOf"]), from: id, to: id }),
  z.strictObject({ kind: z.literal("sameMeaning"), from: id, field: z.enum(["alt", "title", "name"]), to: id }),
]);
export const diagnostic = z.strictObject({
  stage: z.enum(["capture", "select", "normalize", "validate", "project", "render"]),
  code: nonEmpty, severity: z.enum(["info", "warning", "error"]), node: id.optional(),
  evidence: uniqueIds.optional(), detail: nonEmpty,
});

// Resources describe bytes. Decisions such as inline icon vs full illustration belong to each use.
const sourceBox = z.strictObject({
  widthPx: z.number().positive().optional(), heightPx: z.number().positive().optional(),
  maxWidthPx: z.number().positive().optional(),
}).refine((v) => Object.values(v).some((x) => x !== undefined));
const image = z.strictObject({
  ...base, func: z.literal("image"), source: id, alt: z.string().optional(), title: nonEmpty.optional(),
  role: z.enum(["icon", "emoji", "badge", "avatar", "logo", "photo", "illustration", "diagram", "keyframe",
    "formula", "decorative", "unknown"]), sourceBox: sourceBox.optional(),
});
const formulaForm = z.discriminatedUnion("format", [
  z.strictObject({ id, format: z.enum(["tex", "mathml", "typst-math", "text"]), value: nonEmpty }),
  z.strictObject({ id, format: z.literal("image"), source: id }),
]);
const agreement = z.enum(["single", "equivalent", "unverified", "conflict"]);
const equation = {
  ...base, func: z.literal("math.equation"), forms: z.array(formulaForm).min(1), agreement, alt: z.string().optional(),
};
const raw = { ...base, func: z.literal("raw"), text: z.string(), syntax: nonEmpty.optional() };
const extension = { ...base, name: tag, version: positive, data: z.record(z.string(), z.unknown()) };

// Recursion is restricted to named content slots. The discriminants avoid speculative tree walks.
interface InlineChildren extends Array<Inline> {}
const inlines: z.ZodType<InlineChildren> = z.lazy(() => z.array(inline).min(1));
const optionalInlines: z.ZodType<InlineChildren> = z.lazy(() => z.array(inline));
const link = z.strictObject({
  ...base, func: z.literal("link"), dest, body: inlines, name: nonEmpty, title: nonEmpty.optional(),
  purpose: z.enum(["navigate", "share", "download", "subscribe", "contact", "read-original", "citation", "play", "other", "unknown"]),
});
const inline = z.discriminatedUnion("func", [
  z.strictObject({ ...base, func: z.literal("text"), text: nonEmpty }),
  z.strictObject({ ...base, func: z.literal("linebreak") }),
  z.strictObject({ ...base, func: z.literal("emph"), body: inlines }),
  z.strictObject({ ...base, func: z.literal("strong"), body: inlines }),
  z.strictObject({ ...base, func: z.literal("strike"), body: inlines }),
  z.strictObject({ ...base, func: z.literal("sub"), body: inlines }),
  z.strictObject({ ...base, func: z.literal("super"), body: inlines }),
  z.strictObject({ ...base, func: z.literal("highlight"), body: inlines }),
  z.strictObject({
    ...base, func: z.literal("q.span"), body: inlines, value: nonEmpty.optional(), localeGroup: id.optional(),
    meaning: z.enum(["insert", "delete", "keyboard", "cite", "quote", "abbreviation", "time", "term",
      "bidi-isolate", "bidi-override", "other"]).optional(),
  }),
  z.strictObject({ ...base, func: z.literal("q.ruby"), body: inlines, reading: inlines }),
  link,
  z.strictObject({
    ...base, func: z.literal("ref"), dest,
    kind: z.enum(["section", "figure", "table", "equation", "footnote", "bibliography", "material", "other"]),
    body: optionalInlines,
  }),
  image,
  z.strictObject({ ...raw, block: z.literal(false) }),
  z.strictObject({ ...equation, block: z.literal(false) }),
  z.strictObject({ ...extension, func: z.literal("q.inline-ext"), fallback: inlines }),
]);
export type Inline = z.infer<typeof inline>;

interface BlockChildren extends Array<Block> {}
const blocks: z.ZodType<BlockChildren> = z.lazy(() => z.array(block).min(1));
const optionalBlocks: z.ZodType<BlockChildren> = z.lazy(() => z.array(block));
const listItem = z.strictObject({ ...base, func: z.literal("list.item"), body: blocks, checked: z.boolean().optional() });
const enumItem = z.strictObject({
  ...base, func: z.literal("enum.item"), body: blocks, value: z.int().optional(), checked: z.boolean().optional(),
});
const cell = z.strictObject({
  ...base, func: z.literal("table.cell"), x: count, y: count, rowspan: positive, colspan: positive,
  header: z.boolean(), headers: uniqueIds.optional(), scope: z.enum(["row", "col", "rowgroup", "colgroup"]).optional(),
  align: z.enum(["left", "center", "right", "start", "end"]).optional(),
  body: optionalBlocks,
});
const metadataField = z.strictObject({
  id, label: inlines, value: blocks,
  key: z.enum(["status", "version", "venue", "award", "year", "author", "date", "doi", "identifier", "type",
    "replaces", "requires", "other", "unknown"]),
  state: z.enum(["active", "pending", "withdrawn", "informational", "unknown"]).optional(),
}).refine((v) => (v.key === "status") === (v.state !== undefined));

const block = z.discriminatedUnion("func", [
  z.strictObject({ ...raw, block: z.literal(true), info: nonEmpty.optional() }),
  z.strictObject({ ...equation, block: z.literal(true) }),
  z.strictObject({
    ...base, func: z.literal("par"), body: inlines, indent: count.optional(),
    role: z.enum(["lead", "body", "caption", "credit", "byline", "note", "unknown", "algorithm-line"]).optional(),
  }),
  z.strictObject({ ...base, func: z.literal("heading"), level: positive, body: inlines }),
  z.strictObject({
    ...base, func: z.literal("q.section"), body: blocks,
    role: z.enum(["body", "abstract", "introduction", "methods", "results", "discussion", "conclusion",
      "acknowledgments", "appendix", "bibliography", "notes", "unknown"]),
  }),
  z.strictObject({
    ...base, func: z.literal("q.group"), body: blocks, sourceFlow, localeGroup: id.optional(),
    purpose: z.enum(["sequence", "gallery", "comparison", "collection", "conversation", "navigation", "algorithm", "other", "unknown"]),
  }),
  z.strictObject({
    ...base, func: z.literal("q.actions"), items: z.array(link).min(1), name: nonEmpty, sourceFlow,
    purpose: z.enum(["share", "download", "subscribe", "contact", "navigate", "mixed", "other", "unknown"]),
  }),
  z.strictObject({ ...base, func: z.literal("q.metadata"), fields: z.array(metadataField).min(1) }),
  z.strictObject({
    ...base, func: z.literal("q.callout"), title: inlines.optional(), body: blocks,
    kind: z.enum(["note", "tip", "important", "key-point", "warning", "caution", "other"]),
  }),
  z.strictObject({ ...base, func: z.literal("quote"), block: z.literal(true), attribution: inlines.optional(), body: blocks }),
  z.strictObject({ ...base, func: z.literal("q.divider") }),
  z.strictObject({
    ...base, func: z.literal("q.aside"), role: z.enum(["sponsor", "related", "sidebar", "secondary", "navigation", "unknown"]), body: blocks,
  }),
  z.strictObject({ ...base, func: z.literal("q.disclosure"), summary: inlines, body: blocks }),
  z.strictObject({ ...base, func: z.literal("list"), tight: z.boolean().optional(), items: z.array(listItem).min(1) }),
  z.strictObject({
    ...base, func: z.literal("enum"), start: z.int().optional(), reversed: z.boolean().optional(),
    tight: z.boolean().optional(), items: z.array(enumItem).min(1),
  }),
  z.strictObject({
    ...base, func: z.literal("terms"),
    entries: z.array(z.strictObject({ id, terms: z.array(inlines).min(1), definitions: z.array(blocks).min(1) })).min(1),
  }),
  z.strictObject({
    ...base, func: z.literal("figure"), body: blocks, caption: blocks.optional(), credit: inlines.optional(),
    kind: z.enum(["image", "table", "listing", "diagram", "plot", "panel", "compound", "keyframe", "algorithm", "other"]),
  }),
  z.strictObject({
    ...base, func: z.literal("table"), columns: positive, rows: positive, headRows: count, footRows: count,
    cells: z.array(cell).min(1), rowGroups: z.array(z.strictObject({ id, y: count, rows: positive })).min(1).optional(),
  }),
  z.strictObject({ ...base, func: z.literal("q.footnote"), body: blocks }),
  z.strictObject({ ...base, func: z.literal("q.bib-entry"), body: blocks, doi: nonEmpty.optional(), url: webUrl.optional() }),
  z.strictObject({ ...base, func: z.literal("q.utterance"), body: blocks, speaker: nonEmpty.optional() }),
  z.strictObject({ ...base, func: z.literal("q.media"), source: id, poster: id.optional(), name: nonEmpty, fallback: blocks.optional() }),
  z.strictObject({ ...base, func: z.literal("q.unresolved"), summary: nonEmpty, dest: dest.optional(), fallback: blocks.optional() }),
  z.strictObject({
    ...base, func: z.literal("q.alternatives"), agreement: z.enum(["equivalent", "unverified", "conflict"]),
    variants: z.array(z.strictObject({ id, lang: nonEmpty.optional(), body: blocks })).min(2),
  }),
  z.strictObject({ ...extension, func: z.literal("q.ext"), fallback: blocks }),
]);
export type Block = z.infer<typeof block>;

export const contentDocumentSchema = z.strictObject({
  schema: z.literal(DOCUMENT_SCHEMA), documentId: id, revision: id,
  profiles: z.array(profile).min(1).refine((values) => new Set(values).size === values.length),
  lang: nonEmpty.optional(), dir: direction.optional(), meta, sources: z.array(source).min(1),
  body: z.array(block), resources: z.array(resource), relations: z.array(relation), provenance: z.array(evidence),
  assessments: z.array(assessment), diagnostics: z.array(diagnostic),
});

export type ContentDocument = z.infer<typeof contentDocumentSchema>;
export type Profile = z.infer<typeof profile>;
export type Meta = z.infer<typeof meta>;
export type Source = z.infer<typeof source>;
export type URL = z.infer<typeof webUrl>;
export type Dest = z.infer<typeof dest>;
export type SourceBox = z.infer<typeof sourceBox>;
export type FormulaForm = z.infer<typeof formulaForm>;
export type Agreement = z.infer<typeof agreement>;
export type Resource = z.infer<typeof resource>;
export type ResourceVariant = z.infer<typeof resourceVariant>;
export type Range = z.infer<typeof scalarRange>;
export type Rect = z.infer<typeof rect>;
export type Relation = z.infer<typeof relation>;
export type Evidence = z.infer<typeof evidence>;
export type SourceLoc = z.infer<typeof sourceLoc>;
export type Assessment = z.infer<typeof assessment>;
export type Confidence = z.infer<typeof confidence>;
export type Diagnostic = z.infer<typeof diagnostic>;
export type ListItem = z.infer<typeof listItem>;
export type EnumItem = z.infer<typeof enumItem>;
export type Cell = z.infer<typeof cell>;
export type MetadataField = z.infer<typeof metadataField>;
export type Text = Extract<Inline, { func: "text" }>;
export type Linebreak = Extract<Inline, { func: "linebreak" }>;
export type Emphasis = Extract<Inline, { func: "emph" }>;
export type Strong = Extract<Inline, { func: "strong" }>;
export type Strike = Extract<Inline, { func: "strike" }>;
export type Sub = Extract<Inline, { func: "sub" }>;
export type Super = Extract<Inline, { func: "super" }>;
export type Highlight = Extract<Inline, { func: "highlight" }>;
export type Span = Extract<Inline, { func: "q.span" }>;
export type Ruby = Extract<Inline, { func: "q.ruby" }>;
export type Link = Extract<Inline, { func: "link" }>;
export type XRef = Extract<Inline, { func: "ref" }>;
export type Image = Extract<Inline, { func: "image" }>;
export type InlineRaw = Extract<Inline, { func: "raw" }>;
export type InlineEquation = Extract<Inline, { func: "math.equation" }>;
export type ExtInline = Extract<Inline, { func: "q.inline-ext" }>;
export type Code = Extract<Block, { func: "raw" }>;
export type DisplayEquation = Extract<Block, { func: "math.equation" }>;
export type Paragraph = Extract<Block, { func: "par" }>;
export type Heading = Extract<Block, { func: "heading" }>;
export type Section = Extract<Block, { func: "q.section" }>;
export type Group = Extract<Block, { func: "q.group" }>;
export type Callout = Extract<Block, { func: "q.callout" }>;
export type Quote = Extract<Block, { func: "quote" }>;
export type Break = Extract<Block, { func: "q.divider" }>;
export type Aside = Extract<Block, { func: "q.aside" }>;
export type Disclosure = Extract<Block, { func: "q.disclosure" }>;
export type List = Extract<Block, { func: "list" }>;
export type Enum = Extract<Block, { func: "enum" }>;
export type Terms = Extract<Block, { func: "terms" }>;
export type Figure = Extract<Block, { func: "figure" }>;
export type Table = Extract<Block, { func: "table" }>;
export type Footnote = Extract<Block, { func: "q.footnote" }>;
export type BibItem = Extract<Block, { func: "q.bib-entry" }>;
export type Utterance = Extract<Block, { func: "q.utterance" }>;
export type Media = Extract<Block, { func: "q.media" }>;
export type Unknown = Extract<Block, { func: "q.unresolved" }>;
export type Alternatives = Extract<Block, { func: "q.alternatives" }>;
export type Ext = Extract<Block, { func: "q.ext" }>;
export type Actions = Extract<Block, { func: "q.actions" }>;
export type Metadata = Extract<Block, { func: "q.metadata" }>;
