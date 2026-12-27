import { z } from "zod";
import { count, direction, id, nonEmpty, positive, uniqueIds } from "./fields";

export type { Dir, Id } from "./fields";

export const PLAN_SCHEMA = "reader.plan.v1";
export const PLAN_LIMITS = Object.freeze({ maxOps: 100_000, maxDepth: 128, maxColSpan: 1_000, maxRowSpan: 65_534 });
const viewKey = z.strictObject({ projectionId: id, documentId: id, revision: id, outputIdentity: nonEmpty });
const copy = z.strictObject({ id, value: z.string() });
const binding = z.strictObject({ id, binding: id });
const outlineItem = z.strictObject({ target: id, level: positive, label: id, summary: id.optional() });
const textRange = z.strictObject({ start: count, end: count });
const cue = z.strictObject({
  target: id, clock: id, startMs: count, endMs: count, utf16: textRange.optional(),
});

// Explicit tokens are the entire style interface. Source HTML, URLs and styles are not accepted.
const style = z.enum([
  "normal", "document", "masthead", "title", "byline", "meta", "strip", "summary", "secondary",
  "heading", "lead", "body", "compact", "row", "stack", "gallery", "comparison", "notice", "tip",
  "important", "caution", "warning", "positive", "muted", "accent", "quote", "link", "command",
  "chip", "compact-link", "poster", "caption", "credit", "note", "footnote", "raised", "lowered",
  "code", "code-block", "math-inline", "math-block", "table", "row-head", "col-head", "data-cell",
  "video", "audio", "divider", "speaker", "time", "marker", "supplement", "unresolved", "plain",
  "bold", "italic", "strike", "highlight", "key", "bidi", "ruby", "pronunciation", "status", "badge",
  "algorithm", "algorithm-line", "numbered-equation",
]);
const element = z.enum([
  "article", "header", "footer", "main", "section", "aside", "nav", "figure", "figcaption", "blockquote",
  "h1", "h2", "h3", "h4", "h5", "h6", "div", "p", "span", "strong", "em", "mark", "s", "sub", "sup",
  "ins", "del", "kbd", "cite", "q", "abbr", "time", "dfn", "bdi", "bdo", "ruby", "rt", "pre", "code",
  "ol", "ul", "li", "dl", "dt", "dd", "table", "caption", "thead", "tbody", "tfoot", "tr", "label", "small",
]);

export const PLAN_ELEMENTS = Object.freeze(element.options);
const children = z.array(id);
const box = z.strictObject({
  op: z.literal("box"), id, element, style, children, hidden: z.literal(true).optional(),
  lang: nonEmpty.optional(), dir: direction.optional(), name: id.optional(),
  ariaLevel: positive.optional(), headingLevel: positive.optional(),
  start: z.int().optional(), reversed: z.boolean().optional(), ordinal: z.int().optional(),
  checked: z.boolean().optional(), description: id.optional(), datetime: nonEmpty.optional(),
  indent: count.optional(),
});
const text = z.strictObject({ op: z.literal("text"), id, copy: id });
const separator = z.strictObject({ op: z.literal("break"), id, kind: z.enum(["line", "rule"]) });
const imageError = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("label"), copy: id }),
  z.strictObject({ kind: z.literal("placeholder"), copy: id }),
  z.strictObject({ kind: z.literal("omit") }),
]);
const image = z.strictObject({
  op: z.literal("image"), id, asset: id, alt: id, title: id.optional(),
  size: z.enum(["inline-em", "glyph-s", "avatar-s", "logo-s", "natural", "fit-column", "bounded"]),
  widthPx: positive.optional(), heightPx: positive.optional(), density: z.number().positive().optional(),
  maxPx: positive.optional(), fit: z.enum(["contain", "cover", "natural"]),
  onError: imageError, retry: z.boolean().optional(),
}).refine((x) => (x.size === "bounded") === (x.maxPx !== undefined));
const control = z.strictObject({
  op: z.literal("control"), id, as: z.enum(["button", "anchor"]), style,
  name: id, title: id.optional(), action: id, children: children.min(1),
  nameDisplay: z.enum(["accessible", "after"]),
});
const fold = z.strictObject({
  op: z.literal("fold"), id, style, summary: id, summaryChildren: children.min(1).optional(),
  initial: z.enum(["closed", "open"]), children: children.min(1),
});
const cell = z.strictObject({
  op: z.literal("cell"), id, as: z.enum(["td", "th"]), style, rowSpan: positive, colSpan: positive,
  headers: uniqueIds, scope: z.enum(["row", "col", "rowgroup", "colgroup"]).optional(),
  align: z.enum(["left", "right", "center", "start", "end"]).optional(), children,
});
const surface = z.strictObject({
  op: z.literal("surface"), id, style, asset: id, label: id, failure: id,
  adapter: z.enum(["mathml", "tex", "typst-math", "audio", "video", "code-highlighter", "pdf-page"]),
  syntax: id.optional(), poster: id.optional(),
});
const op = z.discriminatedUnion("op", [box, text, separator, image, control, fold, cell, surface]);

export const readerPlanSchema = z.strictObject({
  schema: z.literal(PLAN_SCHEMA), key: viewKey, root: id, ops: z.array(op).min(1),
  copy: z.array(copy), assets: z.array(binding), actions: z.array(binding),
  outline: z.array(outlineItem), cues: z.array(cue),
});

export type ReaderPlan = z.infer<typeof readerPlanSchema>;
export type ViewKey = z.infer<typeof viewKey>;
export type Copy = z.infer<typeof copy>;
export type Asset = z.infer<typeof binding>;
export type Action = z.infer<typeof binding>;
export type OutlineItem = z.infer<typeof outlineItem>;
export type TextRange = z.infer<typeof textRange>;
export type Cue = z.infer<typeof cue>;
export type Op = z.infer<typeof op>;
export type Style = z.infer<typeof style>;
export type Box = z.infer<typeof box>;
export type Text = z.infer<typeof text>;
export type Break = z.infer<typeof separator>;
export type Image = z.infer<typeof image>;
export type ImageError = z.infer<typeof imageError>;
export type Control = z.infer<typeof control>;
export type Fold = z.infer<typeof fold>;
export type Cell = z.infer<typeof cell>;
export type Surface = z.infer<typeof surface>;
