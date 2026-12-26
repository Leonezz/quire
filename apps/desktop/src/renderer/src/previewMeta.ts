import type { Creator, MaterialMeta, MaterialRecord, MaterialSummary } from "../../shared/contracts";
import { DATE_RULE, creatorsText, isCreatorRole, isMaterialKind, isValidDate, parseCreatorName } from "./materialMeta";
import { rebuiltAsOf } from "./previewRebuild";
import type { SummaryWithPublication } from "./materialMeta";

// The preview uses the stored extraction and the user's local overrides.
// List rows preserve the summary fields supplied by the same producer.

const MAX_TAGS = 20;
const MAX_TAG_LENGTH = 40;
const MAX_CREATORS = 50;
const MAX_TEXT = 4000;
const META_FIELDS: readonly (keyof MaterialMeta)[] = ["kind", "title", "shortTitle", "creators", "abstract", "publication", "volume", "issue", "pages", "publisher", "place", "edition", "series", "date", "accessed", "language", "doi", "arxivId", "isbn", "issn", "url", "tags", "note", "extra", "related"];
const TEXT_FIELDS = ["title", "shortTitle", "abstract", "publication", "volume", "issue", "pages", "publisher", "place", "edition", "series", "accessed", "language", "doi", "arxivId", "isbn", "issn", "url", "note", "extra"] as const satisfies readonly (keyof MaterialMeta)[];

/** Only the model's fields, so stale keys in stored overrides never reach `meta`. */
export function knownFieldsOf(raw: Record<string, unknown>): MaterialMeta {
  return Object.fromEntries(Object.entries(raw).filter(([key]) => (META_FIELDS as readonly string[]).includes(key))) as MaterialMeta;
}

/** Trimmed, at most 40 characters each, deduplicated case-insensitively (first spelling wins), at most 20 — as the engine does. */
export function normalizeTags(tags: readonly string[]): string[] {
  const seen = new Set<string>();
  return tags.reduce<string[]>((kept, raw) => {
    const tag = raw.trim().slice(0, MAX_TAG_LENGTH).trim();
    const key = tag.toLowerCase();
    if (!tag || seen.has(key) || kept.length >= MAX_TAGS) return kept;
    seen.add(key);
    return [...kept, tag];
  }, []);
}

function normalizeCreators(creators: readonly Creator[]): Creator[] {
  if (creators.length > MAX_CREATORS) throw new Error(`At most ${MAX_CREATORS} creators.`);
  return creators.map((creator) => {
    if (!isCreatorRole(creator.role)) throw new Error(`Unknown creator role "${String(creator.role)}".`);
    const name = creator.name.replace(/\s+/g, " ").trim();
    if (!name) throw new Error("A creator needs a name.");
    if (creator.given && creator.family) return { role: creator.role, name, given: creator.given.trim(), family: creator.family.trim() };
    return parseCreatorName(name, creator.role);
  });
}

function withText(next: MaterialMeta, field: (typeof TEXT_FIELDS)[number], value: string | undefined): MaterialMeta {
  if (value === undefined) return next;
  const trimmed = value.trim();
  if (trimmed.length > MAX_TEXT) throw new Error(`${field} is longer than ${MAX_TEXT} characters.`);
  const { [field]: _dropped, ...rest } = next;
  return trimmed ? { ...rest, [field]: trimmed } : rest;
}

/**
 * The engine's merge: `undefined` keeps the stored override, "" (or an empty array) drops it so the
 * extracted value shows again, anything else replaces it. Validation errors are thrown as messages.
 */
export function mergeOverrides(current: MaterialMeta, patch: MaterialMeta): MaterialMeta {
  let next: MaterialMeta = { ...current };
  for (const field of TEXT_FIELDS) next = withText(next, field, patch[field]);
  if (patch.kind !== undefined) {
    const { kind: _dropped, ...rest } = next;
    if ((patch.kind as string) === "") next = rest;
    else if (!isMaterialKind(patch.kind)) throw new Error(`Unknown material type "${String(patch.kind)}".`);
    else next = { ...rest, kind: patch.kind };
  }
  if (patch.date !== undefined) {
    const date = patch.date.trim();
    const { date: _dropped, ...rest } = next;
    if (date && !isValidDate(date)) throw new Error(`"${date}" is not a date. ${DATE_RULE}`);
    next = date ? { ...rest, date } : rest;
  }
  if (patch.creators !== undefined) {
    const creators = normalizeCreators(patch.creators);
    const { creators: _dropped, ...rest } = next;
    next = creators.length ? { ...rest, creators } : rest;
  }
  if (patch.tags !== undefined) {
    const tags = normalizeTags(patch.tags);
    const { tags: _dropped, ...rest } = next;
    next = tags.length ? { ...rest, tags } : rest;
  }
  if (patch.related !== undefined) {
    const related = [...new Set(patch.related.map((id) => id.trim()).filter(Boolean))];
    const { related: _dropped, ...rest } = next;
    next = related.length ? { ...rest, related } : rest;
  }
  return next;
}

/** extracted with the overrides laid over: an override always wins when present. */
export function applyOverrides(extracted: MaterialMeta, overrides: MaterialMeta | undefined): MaterialMeta {
  return { ...extracted, ...(overrides ?? {}) };
}

// Keep a supplied byline intact. Only explicit structured creators can replace it.
export function overlaySummary<T extends MaterialSummary>(material: T, meta?: MaterialMeta): T & SummaryWithPublication {
  const rebuiltAs = rebuiltAsOf(material.id);
  return {
    ...material,
    title: meta?.title ?? material.title,
    ...(meta?.creators ? { byline: creatorsText(meta.creators) } : {}),
    ...(meta?.date ? { publishedAt: meta.date } : {}),
    ...(meta?.publication ? { publication: meta.publication } : {}),
    ...(rebuiltAs ? { rebuiltAs } : {}),
    tags: meta?.tags ?? material.tags,
    kind: meta?.kind ?? material.kind,
  };
}

export function overlayRecord(material: MaterialRecord, overrides: MaterialMeta | undefined): MaterialRecord {
  const meta = applyOverrides(material.extracted, overrides);
  const { overrides: _dropped, ...summary } = overlaySummary(material, meta);
  return { ...summary, meta, ...(overrides && Object.keys(overrides).length ? { overrides } : {}) };
}
