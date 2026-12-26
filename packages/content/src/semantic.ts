import type {
  Block, Cell, ContentDocument, Dest, EnumItem, Inline, ListItem, Resource, SourceLoc, XRef,
} from "./document";
import { checkTable, MAX_TABLE_SLOTS } from "./semantic-table";

export type ContentNode = Block | Inline | ListItem | EnumItem | Cell;

/**
 * Preorder over containment only. References never cause a second visit.
 * Structural records (e.g. a metadata field) also own IDs, but are not content
 * nodes. In particular, no ID or link inside opaque extension data is trusted.
 */
export function walkContent(
  body: readonly ContentNode[],
  visit: (node: ContentNode, parentId: string | undefined, inLink: boolean) => void,
  record?: (record: { id: string }, parentId: string) => void,
): void {
  function walk(children: readonly ContentNode[], parentId: string | undefined, inLink: boolean) {
    for (const node of children) {
      visit(node, parentId, inLink);
      const linked = inLink || node.func === "link" || node.func === "ref";
      if (node.func === "q.callout" && node.title) walk(node.title, node.id, linked);
      if (node.func === "q.disclosure") walk(node.summary, node.id, linked);
      if ("body" in node) walk(node.body, node.id, linked);
      if ("items" in node) walk(node.items, node.id, linked);
      if ("fallback" in node && node.fallback) walk(node.fallback, node.id, linked);
      switch (node.func) {
        case "q.ruby":
          walk(node.reading, node.id, linked);
          break;
        case "quote":
          if (node.attribution) walk(node.attribution, node.id, linked);
          break;
        case "figure":
          if (node.caption) walk(node.caption, node.id, linked);
          if (node.credit) walk(node.credit, node.id, linked);
          break;
        case "math.equation":
          for (const form of node.forms) record?.(form, node.id);
          break;
        case "table":
          for (const group of node.rowGroups ?? []) record?.(group, node.id);
          walk(node.cells, node.id, linked);
          break;
        case "q.alternatives":
          for (const variant of node.variants) {
            record?.(variant, node.id);
            walk(variant.body, variant.id, linked);
          }
          break;
        case "terms":
          for (const entry of node.entries) {
            record?.(entry, node.id);
            for (const term of entry.terms) walk(term, entry.id, linked);
            for (const definition of entry.definitions) walk(definition, entry.id, linked);
          }
          break;
        case "q.metadata":
          for (const field of node.fields) {
            record?.(field, node.id);
            walk(field.label, field.id, linked);
            walk(field.value, field.id, linked);
          }
          break;
      }
    }
  }
  walk(body, undefined, false);
}

// These checks validate the form of stored identifiers. The host separately
// authorizes navigation and checks bytes and destinations before loading.
const MAX_LINK_LENGTH = 8_192;
const MAX_INLINE_BYTES = 2 * 1024 * 1024;

export function isWebUrl(value: string): boolean {
  if (value.length > MAX_LINK_LENGTH || /[\s\\\u0000-\u001f\u007f]/u.test(value) || !/^https?:\/\/[^/?#]/u.test(value)) return false;
  try {
    const url = new URL(value);
    return !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isFigureUrl(value: string): boolean {
  // Keep this in sync with FigureStore::parse_figure_url in the desktop engine.
  return /^quire-figure:\/\/[a-f0-9]{16}\/[1-9]\d{0,3}\.png$/u.test(value);
}

export function isInlineImageUrl(value: string): boolean {
  if (value.length > Math.ceil(MAX_INLINE_BYTES / 3) * 4 + 64) return false;
  if (!/^data:image\/(?:avif|gif|jpeg|png|svg\+xml|webp);base64,[A-Za-z\d+/]+={0,2}$/u.test(value)) return false;
  const length = value.length - value.indexOf(",") - 1;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  return length % 4 === 0 && (length / 4) * 3 - padding <= MAX_INLINE_BYTES;
}

function checkResource(resource: Resource, sources: Set<string>, errors: Set<string>) {
  for (const { locator, mime } of resource.variants) {
    switch (locator.kind) {
      case "remote":
        if (!isWebUrl(locator.url)) errors.add("url");
        break;
      case "part":
        if (!sources.has(locator.source) || !locator.part.trim()) errors.add("resource");
        break;
      case "inline":
        if (resource.kind !== "image" || !isInlineImageUrl(locator.data) ||
            locator.data.slice(5, locator.data.indexOf(";")) !== mime) errors.add("resource");
        break;
      case "figure":
        if (resource.kind !== "image" || !isFigureUrl(locator.url) || mime !== "image/png") errors.add("resource");
        break;
    }
  }
}

function isMedia(resource: Resource | undefined): resource is Resource {
  return resource?.kind === "audio" || resource?.kind === "video";
}

function checkMoment(media: Resource | undefined, atMs: number, errors: Set<string>) {
  if (!isMedia(media)) errors.add("resource");
  else if (media.durationMs !== undefined && atMs >= media.durationMs) errors.add("frame-time");
}

function matchesReference(kind: XRef["kind"], node: ContentNode): boolean {
  switch (kind) {
    case "section": return node.func === "q.section" || node.func === "heading";
    case "figure": return node.func === "figure";
    case "table": return node.func === "table" || (node.func === "figure" && node.kind === "table");
    case "equation": return node.func === "math.equation";
    case "footnote": return node.func === "q.footnote";
    case "bibliography": return node.func === "q.bib-entry";
    case "material": return false;
    case "other": return true;
  }
}

function checkSourceLocation(loc: SourceLoc, errors: Set<string>) {
  switch (loc.kind) {
    case "pdf":
      if (loc.rects.some(({ x, y, w, h }) => x + w > 1 || y + h > 1)) errors.add("pdf-bounds");
      break;
    case "dom":
      if (loc.textRange && loc.textRange.start >= loc.textRange.end) errors.add("source-range");
      break;
    case "bytes":
      if (loc.start >= loc.end) errors.add("source-range");
      break;
    case "time":
      if (loc.startMs >= loc.endMs) errors.add("source-range");
      break;
  }
}

/** Validate a structurally checked, bounded document without mutating it. */
export function validateSemantics(doc: ContentDocument): string[] {
  const errors = new Set<string>();
  const ids = new Set<string>();
  const nodes = new Map<string, ContentNode>();
  const sources = new Set(doc.sources.map((s) => s.id));
  const resources = new Map(doc.resources.map((r) => [r.id, r]));
  const evidence = new Set(doc.provenance.map((e) => e.id));
  const conflicts = new Set(doc.diagnostics.filter((d) => d.code === "FORM_CONFLICT").map((d) => d.node));
  const register = ({ id }: { id: string }) => {
    if (ids.has(id)) errors.add("duplicate-id");
    ids.add(id);
  };
  const isTarget = (id: string) => ids.has(id) && !sources.has(id) && !evidence.has(id);
  const isEvidence = (id: string) => evidence.has(id);
  register(doc.meta);
  doc.sources.forEach(register);
  doc.provenance.forEach(register);
  for (const resource of doc.resources) {
    register(resource);
    resource.variants.forEach(register);
    checkResource(resource, sources, errors);
  }
  walkContent(doc.body, (node, _parent, inLink) => {
    register(node);
    nodes.set(node.id, node);
    if (inLink && (node.func === "link" || node.func === "ref")) errors.add("link-in-link");
  }, register);

  function checkDest(dest: Dest, kind?: XRef["kind"]) {
    switch (dest.kind) {
      case "node": {
        const target = nodes.get(dest.target);
        if (!target) errors.add("dangling-ref");
        else if (kind && !matchesReference(kind, target)) errors.add("wrong-target-kind");
        break;
      }
      case "resource":
        if (!resources.has(dest.target)) errors.add("resource");
        break;
      case "url":
        if (!isWebUrl(dest.url)) errors.add("url");
        break;
      case "email":
        if (dest.address.length > MAX_LINK_LENGTH || /[\s\u0000-\u001f\u007f]/u.test(dest.address) ||
            !/^[^@:/?#]+@[^@:/?#]+(?:\?|$)/u.test(dest.address)) errors.add("url");
        break;
      case "unresolved":
        if (dest.fallbackUrl && !isWebUrl(dest.fallbackUrl)) errors.add("url");
        break;
      case "moment":
        checkMoment(resources.get(dest.media), dest.atMs, errors);
        break;
    }
  }

  if (doc.meta.titleNode && nodes.get(doc.meta.titleNode)?.func !== "heading") errors.add("title-node");
  if (doc.meta.primaryMedia && !isMedia(resources.get(doc.meta.primaryMedia))) errors.add("primary-media");
  if (doc.meta.canonical && !isWebUrl(doc.meta.canonical)) errors.add("url");
  for (const companion of doc.meta.companions ?? []) checkDest(companion.dest);
  let remaining = MAX_TABLE_SLOTS;
  for (const node of nodes.values()) {
    if ("dest" in node && node.dest) checkDest(node.dest, node.func === "ref" ? node.kind : undefined);
    if ("name" in node && !node.name.trim()) errors.add("missing-name");
    switch (node.func) {
      case "image":
        if (resources.get(node.source)?.kind !== "image") errors.add("resource");
        break;
      case "q.media":
        if (!isMedia(resources.get(node.source))) errors.add("resource");
        if (node.poster && resources.get(node.poster)?.kind !== "image") errors.add("resource");
        break;
      case "q.bib-entry":
        if (node.url && !isWebUrl(node.url)) errors.add("url");
        break;
      case "table":
        remaining = checkTable(node, remaining, errors);
        break;
      case "math.equation":
        if ((node.forms.length === 1) !== (node.agreement === "single")) errors.add("formula-cardinality");
        for (const form of node.forms) {
          if (form.format === "image" && resources.get(form.source)?.kind !== "image") errors.add("resource");
        }
        if (node.agreement === "conflict" && !conflicts.has(node.id)) errors.add("invisible-conflict");
        break;
    }
  }

  // A long leaf may carry thousands of time spans. Count its Unicode scalars once.
  const lengths = new Map<string, number>();
  for (const rel of doc.relations) {
    const node = nodes.get(rel.from);
    if ("to" in rel) {
      if (!isTarget(rel.from) || !isTarget(rel.to)) errors.add("dangling-ref");
      if (rel.kind === "sameMeaning" && (!node || !Object.hasOwn(node, rel.field) || !nodes.has(rel.to))) errors.add("wrong-target-kind");
    } else if (rel.kind === "depictsAt") {
      if (node?.func !== "figure") errors.add("wrong-target-kind");
      checkMoment(resources.get(rel.media), rel.atMs, errors);
    } else {
      const media = resources.get(rel.media);
      if (!node) errors.add("dangling-ref");
      if (!isMedia(media)) errors.add("resource");
      if (rel.startMs >= rel.endMs || (media?.durationMs !== undefined && rel.endMs > media.durationMs)) errors.add("frame-time");
      if (rel.range) {
        if (node?.func !== "text" && node?.func !== "raw") {
          errors.add("local-range");
          continue;
        }
        let length = lengths.get(node.id);
        if (length === undefined) {
          length = 0;
          for (const _ of node.text) length += 1;
          lengths.set(node.id, length);
        }
        if (rel.range.start >= rel.range.end || rel.range.end > length) errors.add("local-range");
      }
    }
  }
  for (const item of doc.provenance) {
    if (!sources.has(item.source)) errors.add("provenance");
    if (item.outcome === "mapped" || item.outcome === "merged") {
      if (!item.targets.length || !item.targets.every(isTarget)) errors.add("provenance");
    } else if (item.targets.length || !item.reason?.trim()) errors.add("provenance");
    checkSourceLocation(item.loc, errors);
  }
  for (const item of doc.assessments) {
    if (!isTarget(item.node) || !item.evidence.length || !item.evidence.every(isEvidence)) errors.add("assessment");
  }
  for (const item of doc.diagnostics) {
    if (item.node && !isTarget(item.node)) errors.add("diagnostic");
    if (item.evidence && !item.evidence.every(isEvidence)) errors.add("diagnostic");
  }
  return [...errors];
}
