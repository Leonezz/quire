import { z } from "zod";
import { count, id, nonEmpty, positive, tag } from "./fields";
import { confidence, diagnostic, rect, scalarRange, sourceLoc, type Dest } from "./document";

const view = z.enum(["web", "pdf", "markdown", "artifact", "transcript", "shownotes"]);
const binding = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("material"), materialId: nonEmpty, view }),
  z.strictObject({ kind: z.literal("item"), itemId: nonEmpty }),
]);
const context = z.strictObject({ owner: binding, documentId: id, revision: id });
const nodeTarget = z.strictObject({
  node: id, range: scalarRange.refine(({ start, end }) => start < end).optional(),
});

export const locatorSchema = z.strictObject({
  schema: z.literal("content.locator.v1"), context, targets: z.array(nodeTarget).min(1),
  quote: z.strictObject({ exact: nonEmpty, prefix: z.string(), suffix: z.string() }).optional(),
  fallback: z.array(z.strictObject({ source: id, loc: sourceLoc })).min(1).optional(),
});

const alignment = z.strictObject({
  source: z.array(nodeTarget).min(1), targets: z.array(nodeTarget),
  status: z.enum(["exact", "approximate", "ambiguous", "unresolved"]),
  method: z.enum(["identity", "source", "context", "manual", "model"]), confidence,
}).refine(({ status, targets }) => status === "unresolved" ? targets.length === 0 : targets.length > 0);
export const alignmentSchema = z.strictObject({
  schema: z.literal("content.alignment.v1"), from: context, to: context, links: z.array(alignment).min(1),
});

// Output writers name their unit. The canonical document always uses Unicode scalar offsets.
const outRange = z.strictObject({
  unit: z.enum(["scalar", "utf16", "utf8-byte"]), start: count, end: count,
}).refine(({ start, end }) => start <= end);
const outputTarget = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), range: outRange }),
  z.strictObject({ kind: z.literal("node"), path: nonEmpty, range: outRange.optional() }),
  z.strictObject({ kind: z.literal("page"), page: positive, rects: z.array(rect).min(1) }),
  z.strictObject({ kind: z.literal("time"), startMs: count, endMs: count }).refine((r) => r.startMs < r.endMs),
]);
const decision = z.strictObject({
  node: id, disposition: z.enum(["shown", "collapsed", "suppressed", "fallback", "unavailable"]), reason: nonEmpty.optional(),
}).refine((d) => d.disposition === "shown" || !!d.reason?.trim());
const mapping = z.strictObject({
  inputs: z.array(nodeTarget), output: outputTarget,
  mode: z.enum(["copy", "normalize", "expand", "generated", "object", "approximate"]),
}).refine((m) => (m.mode === "generated") === (m.inputs.length === 0));

export const projectionSchema = z.strictObject({
  schema: z.literal("content.projection.v1"), documentId: id, revision: id, projectionId: id,
  target: nonEmpty, policy: tag, policyVersion: nonEmpty, writerVersion: nonEmpty, dependencies: nonEmpty,
  outputIdentity: nonEmpty, layoutKey: nonEmpty.optional(), state: z.enum(["complete", "partial", "failed"]),
  decisions: z.array(decision), map: z.array(mapping), diagnostics: z.array(diagnostic),
});

export type View = z.infer<typeof view>;
export type Binding = z.infer<typeof binding>;
export type ObjectContext = z.infer<typeof context>;
export type NodeTarget = z.infer<typeof nodeTarget>;
export type OutRange = z.infer<typeof outRange>;
export type OutputTarget = z.infer<typeof outputTarget>;
export type ContentLocator = z.infer<typeof locatorSchema>;
export type ContentAlignment = z.infer<typeof alignmentSchema>;
export type ContentProjection = z.infer<typeof projectionSchema>;

// Host-only bindings. They never cross the reader surface boundary.
export type ReaderBinding =
  | { type: "resource"; resource: string }
  | { type: "literal"; value: string }
  | { type: "open"; link: string; dest: Dest }
  | { type: "jump"; target: string }
  | { type: "seek"; media: string; atMs: number }
  | { type: "companion"; entry: number };
