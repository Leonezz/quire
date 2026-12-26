import {
  compileReaderPlan, decodeDocument, DOCUMENT_SCHEMA, isFigureUrl, isInlineImageUrl, isWebUrl,
  validateReaderPlan, validateReaderProjection,
  type ContentDocument, type Dest, type Meta, type ReaderBinding, type ReaderOptions, type ReaderPlan, type Resource,
} from "@read/content";
import { IMAGE_SCHEME, MEDIA_SCHEME, type MaterialRecord } from "./contracts";

export type ImageResolver = (url: string, signal: AbortSignal) => Promise<string | undefined>;
export const READER_ASSET_SCHEMES = Object.freeze([IMAGE_SCHEME + ":", MEDIA_SCHEME + ":"]);

interface AssetHost {
  materialId: string;
  resolveImage: ImageResolver;
  primaryStream?: string;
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

export interface PreparedReader {
  ok: true;
  plan: ReaderPlan;
  header: HeaderMetadata;
  materialIds: readonly string[];
  cues: readonly ReaderCue[];
  getSource(binding: string): string | undefined;
  resolveAsset(binding: string, signal: AbortSignal, host: AssetHost): Promise<string | undefined>;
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

/** The only reader entry point for a saved view. Keep private bindings and
 * locators here, out of the rendering instructions and React props. */
export function prepareReaderOutput(reader: MaterialRecord["reader"], options: ReaderOptions = {}): ReaderOutput {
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

function project(document: ContentDocument, options: ReaderOptions): ReaderOutput {
  const { plan, projection, bindings } = compileReaderPlan(document, options);
  if (validateReaderPlan(plan).length || validateReaderProjection(document, plan, projection, bindings).length) {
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

  return {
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
      if (item && item.id === meta.primaryMedia && (item.kind === "audio" || item.kind === "video")) return host.primaryStream;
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
}
