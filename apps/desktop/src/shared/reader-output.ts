import {
  compileReaderPlan, decodeDocument, DOCUMENT_SCHEMA, isFigureUrl, isInlineImageUrl, isWebUrl,
  validateReaderPlan, validateReaderProjection,
  type ContentDocument, type Dest, type Meta, type ReaderBinding, type ReaderOptions, type ReaderPlan, type Resource,
} from "@read/content";
import { sha256Hex } from "@read/content/identity";
import {
  createReaderLocatorIndex, parseLocator, serializeLocator,
  type Binding, type ContentAlignment, type ReaderLocatorIndex, type ReaderTextRange,
} from "@read/content/locator";
import { IMAGE_SCHEME, MEDIA_SCHEME, type Annotation, type MaterialRecord, type MediaInfo } from "./contracts";

export type ReaderContentPolicy = NonNullable<ReaderOptions["policy"]>;
export type ImageResolver = (url: string, signal: AbortSignal) => Promise<string | undefined>;
export const READER_ASSET_SCHEMES = Object.freeze([IMAGE_SCHEME + ":", MEDIA_SCHEME + ":"]);

interface AssetHost {
  materialId: string;
  resolveImage: ImageResolver;
  theme: "light" | "dark";
}

interface ActionHost {
  openLink(url: string): void;
  readLink?: (url: string) => void;
  openMaterial?: (materialId: string) => void;
  jump(target: string): void;
  seek?: (seconds: number) => void;
  readPdf?: () => void;
}

export type HeaderMetadata = Pick<Meta, "authors" | "publication" | "date" | "doi" | "extent" | "workKind"> & {
  category?: string;
  cite: boolean;
  bodyTitle: boolean;
  pdfCommand: boolean;
};
const citationKinds: Partial<Record<NonNullable<Meta["workKind"]>, string>> = {
  "journal-article": "Journal article", paper: "Paper", preprint: "Preprint", report: "Report", standard: "Standard", book: "Book",
};
export type ReaderCue = ReaderPlan["cues"][number];

type ReaderOwner = Extract<Binding, { kind: "material" }>;
type ReaderContext = ReaderOptions & {
  owner?: ReaderOwner;
  media?: MediaInfo | undefined;
  alignment?: ContentAlignment;
};
export type ReaderAnchor = Pick<Annotation, "locator" | "quote" | "timeRange" | "mediaClock">;
export type ReaderPassage = { ranges: readonly ReaderTextRange[]; text: string };
export interface ReaderSelections {
  readonly mediaClock: string | undefined;
  capture(ranges: readonly ReaderTextRange[]): ReaderAnchor | undefined;
  resolve(anchor: ReaderAnchor): ReaderPassage | { time: [number, number] } | undefined;
  search(quote: string): ReaderPassage | undefined;
}

export interface PreparedReader {
  ok: true;
  plan: ReaderPlan;
  header: HeaderMetadata;
  /** Only interactive hosts supply an owner. Never passed into the plan surface. */
  selections?: ReaderSelections;
  protect?: (anchors: readonly ReaderAnchor[]) => ReaderOutput;
  materialIds: readonly string[];
  cues: readonly ReaderCue[];
  getSource(binding: string): string | undefined;
  resolveAsset(binding: string, signal: AbortSignal, host: AssetHost): Promise<string | undefined>;
  resolveStream(binding: string, primaryStream?: string): string | undefined;
  activate(binding: string, external: boolean, host: ActionHost): void;
}
export type ReaderOutput = PreparedReader | { ok: false; reason: "missing" | "invalid" | "projection" };

export const readerErrors = {
  missing: "This view has no readable content. Open the original or re-extract it.",
  invalid: "The saved document is invalid. Re-extract the material to read it here.",
  projection: "The document could not be prepared for reading. Open the original or re-extract it.",
} as const;

async function resolveImage(resource: Resource, host: AssetHost, signal: AbortSignal) {
  const preferred = resource.variants.filter((v) => v.theme === host.theme);
  const neutral = resource.variants.filter((v) => v.theme === undefined || v.theme === "any");
  const alternatives = resource.variants.filter((v) => v.theme && v.theme !== "any" && v.theme !== host.theme);
  for (const { locator } of [...preferred, ...neutral, ...alternatives]) {
    if (signal.aborted) return;
    if (locator.kind === "inline" && isInlineImageUrl(locator.data)) return locator.data;
    if (locator.kind === "figure") {
      if (!isFigureUrl(locator.url) || new URL(locator.url).hostname !== host.materialId) continue;
    } else if (locator.kind !== "remote" || !isWebUrl(locator.url)) continue;
    try {
      const owned = await host.resolveImage(locator.url, signal);
      if (signal.aborted) return;
      if (owned) return owned;
    } catch {
      // The native resolver may reject one variant. Only declared variants are tried.
    }
  }
}

function openUrl(value: string | undefined, external: boolean, host: ActionHost) {
  if (!value || !isWebUrl(value)) return;
  const url = new URL(value).href;
  if (!external && host.readLink) host.readLink(url);
  else host.openLink(url);
}

function selectionHost(index: ReaderLocatorIndex, owner: ReaderOwner, mediaClock?: string, alignment?: ContentAlignment): ReaderSelections {
  return {
    mediaClock,
    capture(ranges) {
      const located = index.locate(ranges);
      if (!located?.quote.exact.trim()) return;
      const locator = serializeLocator(located);
      if (locator) return { locator, quote: located.quote.exact };
    },
    resolve(anchor) {
      const locator = parseLocator(anchor.locator);
      if (!locator || locator.quote?.exact !== anchor.quote) return;
      const source = locator.context.owner;
      if (source.kind !== "material" || source.materialId !== owner.materialId || source.view !== owner.view ||
          locator.context.documentId !== index.context.documentId || !locator.targets.every((target) => target.range)) return;
      const resolved = index.resolve(locator, alignment);
      if (resolved.status === "exact") return { ranges: resolved.ranges, text: resolved.locator.quote.exact };
      // A changed transcript can use a verified clock. Never override an ambiguous
      // match, a malformed target in the current revision, or a foreign recording.
      const time = anchor.timeRange;
      if (!alignment && resolved.status === "unresolved" && locator.context.revision !== index.context.revision &&
          time && Number.isFinite(time[0]) && Number.isFinite(time[1]) && time[0] >= 0 && time[0] < time[1] &&
          mediaClock && mediaClock === anchor.mediaClock) return { time };
    },
    search(quote) {
      const resolved = index.locateQuote(quote);
      if (resolved.status === "exact") return { ranges: resolved.ranges, text: resolved.locator.quote.exact };
    },
  };
}

/** A document-local resource ID can change on re-transcription. Prefer the
 * explicit host stream identity, without persisting a private media URL. */
function streamClock(materialId: string, media?: MediaInfo) {
  const source = media?.videoId || media?.streamUrl;
  if (!media || !source?.trim()) return;
  return "m." + sha256Hex(JSON.stringify([materialId, media.provider, media.kind, media.videoId ? "video" : "stream", source]));
}

function clockOf(doc: ContentDocument, owner: ReaderOwner, media?: MediaInfo) {
  if (!doc.meta.primaryMedia) return;
  return streamClock(owner.materialId, media)
    ?? "m." + sha256Hex(JSON.stringify([owner.materialId, doc.documentId, doc.revision, doc.meta.primaryMedia]));
}

/** Protect only closed ancestors with a verified target. Ordinary edits must
 * not regenerate the plan or reset unrelated disclosures and scroll state. */
function protectedFolds(plan: ReaderPlan, targets: Map<string, string>, selections: ReaderSelections, anchors: readonly ReaderAnchor[]) {
  const parents = new Map<string, string>();
  const folds = new Set<string>();
  for (const op of plan.ops) {
    if ("children" in op) for (const child of op.children) parents.set(child, op.id);
    if (op.op === "box" && op.hidden) folds.add(op.id);
    if (op.op === "fold") {
      for (const child of op.summaryChildren ?? []) parents.set(child, op.id);
      if (op.initial === "closed") folds.add(op.id);
    }
  }
  const protectedOps = new Set<string>();
  for (const anchor of anchors) {
    const located = selections.resolve(anchor);
    if (!located || !("ranges" in located)) continue;
    for (const { op } of located.ranges) {
      for (let id = parents.get(op); id; id = parents.get(id)) {
        if (folds.has(id)) protectedOps.add(id);
      }
    }
  }
  return [...targets].flatMap(([node, op]) => protectedOps.has(op) ? [node] : []);
}

/** The only reader entry point for a saved view. Keep private bindings and
 * locators here, out of the rendering instructions and React props. */
export function prepareReaderOutput(reader: MaterialRecord["reader"], options: ReaderContext = {}): ReaderOutput {
  if (!reader) return { ok: false, reason: "missing" };
  if (reader.schema !== DOCUMENT_SCHEMA || typeof reader.payload !== "string") return { ok: false, reason: "invalid" };
  const document = decodeDocument(reader.payload);
  if (!document.ok) return { ok: false, reason: "invalid" };
  if (!document.value.body.length) return { ok: false, reason: "missing" };
  try {
    return project(document.value, options);
  } catch {
    return { ok: false, reason: "projection" };
  }
}

function project(document: ContentDocument, context: ReaderContext): ReaderOutput {
  const { owner, media, alignment, ...options } = context;
  const { plan, projection, bindings } = compileReaderPlan(document, options);
  if (validateReaderPlan(plan).length || validateReaderProjection(document, plan, projection, bindings, options).length) {
    return { ok: false, reason: "projection" };
  }
  const { meta } = document;
  const category = meta.workKind && citationKinds[meta.workKind];
  const resources = new Map(document.resources.map((item) => [item.id, item]));
  const resolve = (key: string): ReaderBinding | undefined => Object.hasOwn(bindings, key) ? bindings[key] : undefined;
  const targets = new Map<string, string>();
  for (const { inputs, output, mode } of projection.map) {
    if (output.kind === "node" && mode !== "normalize") {
      for (const { node } of inputs) targets.set(node, output.path);
    }
  }
  const clocks = new Set<string>();
  for (const { id, binding } of plan.assets) {
    const slot = resolve(binding);
    if (slot?.type === "resource" && slot.resource === meta.primaryMedia) clocks.add(id);
  }
  const cited = new Set<string>();
  let pdfCommand = false;
  for (const { binding } of plan.actions) {
    const slot = resolve(binding);
    if (slot?.type === "open" && slot.dest.kind === "material") cited.add(slot.dest.materialId);
    if (slot?.type === "companion" && meta.companions?.[slot.entry]?.kind === "pdf") pdfCommand = true;
  }

  function open(dest: Dest, external: boolean, host: ActionHost) {
    switch (dest.kind) {
      case "url": return openUrl(dest.url, external, host);
      case "email":
        // Address syntax was checked by the document validator. Fix the scheme here.
        return host.openLink(new URL("mailto:" + dest.address).href);
      case "unresolved": return openUrl(dest.fallbackUrl, external, host);
      case "material": return host.openMaterial?.(dest.materialId);
      case "moment":
        if (dest.media === meta.primaryMedia) host.seek?.(dest.atMs / 1000);
        return;
      case "node": {
        const target = targets.get(dest.target);
        if (target) host.jump(target);
        return;
      }
      case "resource": {
        for (const { locator } of resources.get(dest.target)?.variants ?? []) {
          if (locator.kind === "remote") return openUrl(locator.url, true, host);
        }
      }
    }
  }

  const result: PreparedReader = {
    ok: true,
    plan,
    header: {
      bodyTitle: meta.titleNode !== undefined, pdfCommand, category, cite: category !== undefined, authors: meta.authors,
      publication: meta.publication, date: meta.date, doi: meta.doi, extent: meta.extent, workKind: meta.workKind,
    },
    cues: plan.cues.filter((cue) => clocks.has(cue.clock)).sort((a, b) => a.startMs - b.startMs),
    materialIds: [...cited],
    getSource(binding) {
      const slot = resolve(binding);
      return slot?.type === "literal" ? slot.value : undefined;
    },
    async resolveAsset(binding, signal, host) {
      const slot = resolve(binding);
      if (signal.aborted || slot?.type !== "resource") return;
      const item = resources.get(slot.resource);
      if (item?.kind === "image") return resolveImage(item, host, signal);
    },
    resolveStream(binding, primaryStream) {
      const slot = resolve(binding);
      if (slot?.type !== "resource" || slot.resource !== meta.primaryMedia) return;
      const kind = resources.get(slot.resource)?.kind;
      if (kind === "audio" || kind === "video") return primaryStream;
    },
    activate(binding, external, host) {
      const slot = resolve(binding);
      switch (slot?.type) {
        case "open": return open(slot.dest, external, host);
        case "jump": return host.jump(slot.target);
        case "seek":
          if (slot.media === meta.primaryMedia) host.seek?.(slot.atMs / 1000);
          return;
        case "companion": {
          const companion = meta.companions?.[slot.entry];
          if (!companion) return;
          if (!external && companion.kind === "pdf" && host.readPdf) return host.readPdf();
          return open(companion.dest, external, host);
        }
      }
    },
  };
  if (owner) {
    const index = createReaderLocatorIndex(document, plan, projection, owner);
    const selections = selectionHost(index, owner, clockOf(document, owner, media), alignment);
    result.selections = selections;
    if (plan.ops.some((op) => (op.op === "fold" && op.initial === "closed") || (op.op === "box" && op.hidden))) {
      let prior: { key: string; output: ReaderOutput } | undefined;
      result.protect = (anchors) => {
        if (!anchors.length) return result;
        const nodes = protectedFolds(plan, targets, selections, anchors);
        if (!nodes.length) return result;
        const key = JSON.stringify(nodes);
        if (prior?.key === key) return prior.output;
        try {
          const output = project(document, { ...context, protectedNodes: [...(options.protectedNodes ?? []), ...nodes] });
          prior = { key, output };
          return output;
        } catch {
          return { ok: false, reason: "projection" };
        }
      };
    }
  }
  return result;
}

/** Saving a preview can assign a new library id. Bind to that owner only after
 * verifying that the saved view contains this very document and revision. */
export function promotedAnchor(
  anchor: ReaderAnchor, fromId: string, owner: ReaderOwner,
  reader: MaterialRecord["reader"], media: MediaInfo | undefined,
): ReaderAnchor | undefined {
  const original = parseLocator(anchor.locator);
  const from = original?.context.owner;
  if (!original || from?.kind !== "material" || from.materialId !== fromId || from.view !== owner.view) return;
  const output = prepareReaderOutput(reader, { owner, media });
  if (!output.ok || !output.selections || output.plan.key.documentId !== original.context.documentId ||
      output.plan.key.revision !== original.context.revision) return;
  const locator = serializeLocator({ ...original, context: { ...original.context, owner } });
  if (!locator) return;
  const next = { locator, quote: anchor.quote };
  if (!output.selections.resolve(next)) return;
  const { mediaClock } = output.selections;
  return anchor.timeRange && anchor.mediaClock && mediaClock && anchor.mediaClock === streamClock(fromId, media)
    ? { ...next, mediaClock, timeRange: anchor.timeRange } : next;
}
