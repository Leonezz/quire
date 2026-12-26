import { readingMinutes, wordCount } from "./reading-time";
import { decodeDocument, walkContent } from "@read/content";
import { pickRepresentations } from "./material-content";
import {
  normalizeFeedCapture,
  sha256Hex,
  stripShowNotesBoilerplate,
  type NormalizedFeedEntry,
  type NormalizedFeedMedia,
} from "@read/normalize";
import type { ItemSignals, MaterialMeta } from "../shared/contracts";

/** Full content a feed entry carried, kept on the item so Read can fall back to it when the page cannot be fetched. */
export interface ItemContent {
  reader?: { schema: "content.document.v1"; payload: string };
  markdown?: string;
  plain?: string;
}

/** What a source produces per entry; the store adds identity, state and timestamps. */
export interface ItemInput {
  externalId: string;
  title: string;
  link: string;
  publishedAt: string;
  gist: string;
  readingMinutes: number;
  signals: ItemSignals;
  summaryOnly: boolean;
  content?: ItemContent;
  /** What the source declared about the entry (arXiv authors and abstract, the feed's title); merged under the page's own metadata on Read. */
  meta?: MaterialMeta;
}

const BUDGET = { maxBytes: 8 * 1024 * 1024, maxDepth: 100, maxEntries: 200, maxEntryOutputBytes: 2 * 1024 * 1024, maxNodes: 200_000, maxTotalOutputBytes: 64 * 1024 * 1024 };
const GIST_CHARS = 300;
const SUMMARY_WORDS = 150;

export interface ParsedFeed {
  title: string;
  siteUrl?: string;
  lang?: string;
  items: ItemInput[];
}

const FAILURE_MESSAGES: Record<string, string> = {
  SOURCE_UNSUPPORTED_FEED: "Not a feed: the document is neither RSS 2.0 nor Atom.",
  SOURCE_FEED_INVALID: "Not a feed: the document is not well-formed XML.",
  SOURCE_XML_DTD_FORBIDDEN: "The feed declares a DTD, which is not accepted.",
  SOURCE_FEED_TOO_LARGE: "The feed is larger than 8 MB.",
  SOURCE_TOO_MANY_ENTRIES: "The feed has more than 200 entries.",
  SOURCE_NO_USABLE_ENTRIES: "The feed has entries, but none could be read.",
};

function looksLikeHtml(bytes: Uint8Array): boolean {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 2048)).replace(/^﻿/, "").trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
}

/** Feed language: RSS <language> in the channel or xml:lang on the Atom root; the normalizer does not surface it. */
function languageOf(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 64 * 1024));
  const atom = /<feed\b[^>]*\sxml:lang="([A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*)"/.exec(head);
  const rss = /<language>\s*([A-Za-z]{1,8}(?:-[A-Za-z0-9]{1,8})*)\s*<\/language>/.exec(head);
  return atom?.[1] ?? rss?.[1] ?? undefined;
}

function siteUrlOf(bytes: Uint8Array): string | undefined {
  const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 64 * 1024));
  const atom = /<link\b[^>]*\brel="alternate"[^>]*\bhref="(https?:\/\/[^"]+)"/.exec(head) ?? /<link\b[^>]*\bhref="(https?:\/\/[^"]+)"[^>]*\brel="alternate"/.exec(head);
  const rss = /<channel>[\s\S]*?<link>\s*(https?:\/\/[^<\s]+)\s*<\/link>/.exec(head);
  const candidate = /<feed\b/.test(head) ? atom?.[1] : rss?.[1];
  return candidate;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** The first ~300 characters, cut at the last sentence end inside the window when there is one. */
export function gistOf(plain: string): string {
  const text = collapse(plain);
  if (text.length <= GIST_CHARS) return text;
  const window = text.slice(0, GIST_CHARS);
  const sentenceEnd = Math.max(window.lastIndexOf(". "), window.lastIndexOf("? "), window.lastIndexOf("! "), window.lastIndexOf("。"));
  if (sentenceEnd >= GIST_CHARS / 3) return window.slice(0, sentenceEnd + 1).trim();
  const wordEnd = window.lastIndexOf(" ");
  return `${window.slice(0, wordEnd > 0 ? wordEnd : GIST_CHARS).trim()}…`;
}

interface ReaderScan { code: boolean; math: boolean; figures: boolean; readable: boolean }

function scanReader(payload: string | undefined): ReaderScan {
  const found: ReaderScan = { code: false, math: false, figures: false, readable: false };
  if (!payload) return found;
  const doc = decodeDocument(payload);
  if (!doc.ok) return found;
  const available = new Set(doc.value.resources
    .filter((resource) => resource.variants.some((v) => v.locator.kind !== "missing"))
    .map((resource) => resource.id));
  walkContent(doc.value.body, (node) => {
    if (node.func === "raw" && node.block) found.code = true;
    if (node.func === "math.equation") found.math = true;
    if (node.func === "image" || node.func === "figure") found.figures = true;
    // Count actual document leaves. A rule, empty table or generated writer
    // label is not evidence of a body, and an image need not have alt text.
    if (node.func === "text" || node.func === "raw") found.readable ||= !!node.text.trim();
    if (node.func === "image" && node.role !== "decorative") found.readable ||= available.has(node.source);
    if (node.func === "math.equation") {
      found.readable ||= node.forms.some((form) => form.format === "image" ? available.has(form.source) : !!form.value.trim());
    }
  });
  return found;
}

export function signalsOf(content: ItemContent, lang: string | undefined, media?: NormalizedFeedMedia): ItemSignals {
  return signalsFromScan(scanReader(content.reader?.payload), lang, media);
}

function signalsFromScan(scan: ReaderScan, lang: string | undefined, media?: NormalizedFeedMedia): ItemSignals {
  const { code, math } = scan;
  return {
    ...(code ? { code } : {}),
    ...(math ? { math } : {}),
    ...(scan.figures ? { figures: true } : {}),
    ...(lang ? { lang } : {}),
    ...(media ? { media: media.kind } : {}),
    ...(media?.streamUrl ? { enclosureUrl: media.streamUrl } : {}),
    ...(media?.mediaType ? { enclosureType: media.mediaType } : {}),
    ...(media?.durationSec !== undefined ? { durationSec: media.durationSec } : {}),
    ...(media?.imageUrl ? { imageUrl: media.imageUrl } : {}),
    ...(media?.transcripts?.length
      ? {
          hasTranscript: true,
          transcripts: media.transcripts.map((t) => ({
            url: t.url,
            type: t.mediaType,
            ...(t.lang ? { language: t.lang } : {}),
            ...(t.rel ? { rel: t.rel } : {}),
          })),
        }
      : {}),
    ...(media?.chaptersUrl ? { chaptersUrl: media.chaptersUrl } : {}),
    ...(media?.chapters?.length ? { chapters: media.chapters } : {}),
    ...(media?.videoId ? { videoId: media.videoId } : {}),
  };
}

export function itemOf(entry: NormalizedFeedEntry, lang: string | undefined, now: () => Date): ItemInput {
  const content = pickRepresentations(entry.materialization);
  const plain = content.plain ?? "";
  const gistSource = entry.media ? stripShowNotesBoilerplate(content.markdown ?? plain) || plain : plain;
  const completeness = entry.materialization.quality.completeness;
  const scan = scanReader(content.reader?.payload);
  // RSS content:encoded and Atom content explicitly supply the entry body.
  // Reserve the length heuristic for descriptions of unknown completeness.
  const carriesBody = scan.readable && (completeness === "declared_full" ||
    (completeness === "ambiguous" && wordCount(plain) >= SUMMARY_WORDS));
  const summaryOnly = entry.media
    ? !entry.media.transcripts?.length && wordCount(plain) < SUMMARY_WORDS
    : !carriesBody;
  const keepContent = entry.media
    ? Boolean(plain || content.markdown || content.reader)
    : !summaryOnly;
  return {
    externalId: entry.externalId,
    title: collapse(entry.title) || "Untitled",
    link: entry.link,
    publishedAt: entry.publishedAt ?? now().toISOString(),
    gist: gistOf(gistSource),
    readingMinutes: entry.media?.durationSec
      ? Math.max(1, Math.round(entry.media.durationSec / 60))
      : readingMinutes(plain),
    signals: signalsFromScan(scan, lang, entry.media),
    summaryOnly,
    ...(keepContent ? { content } : {}),
  };
}

const NEWSLETTER_WORDS = /newsletter|weekly|周刊|digest/i;

/** What the feed itself says about every entry: where it appeared and whether it is a podcast episode, video, newsletter or blog. */
export function feedItemMeta(sourceTitle: string, publishedAt: string, media?: NormalizedFeedMedia): MaterialMeta {
  if (media) {
    return {
      kind: media.kind === "video" ? "videoRecording" : "podcastEpisode",
      publication: sourceTitle,
      date: publishedAt,
      ...(media.episode !== undefined ? { issue: String(media.episode) } : {}),
      ...(media.author ? { creators: [{ role: media.kind === "video" ? "author" : "host", name: media.author }] } : {}),
    };
  }
  return { kind: NEWSLETTER_WORDS.test(sourceTitle) ? "newsletter" : "blogPost", publication: sourceTitle, date: publishedAt };
}

/** RSS 2.0 or Atom bytes to items. Throws with an actionable message when the bytes are not a feed. */
export function parseFeed(bytes: Uint8Array, mediaType: string, url: string, now: () => Date = () => new Date()): ParsedFeed {
  if (mediaType === "text/html" || (mediaType === "application/octet-stream" && looksLikeHtml(bytes))) throw new Error(`Not a feed: ${url} answered with an HTML page. Paste the site's feed URL, or the page itself to discover one.`);
  const outcome = normalizeFeedCapture({
    budget: BUDGET,
    capture: { baseLocator: url, bytes, contentIdentity: `sha256:${sha256Hex(bytes)}`, mediaType: mediaType || "application/xml" },
  });
  if (!outcome.ok) {
    const fatal = outcome.problems.find((p) => p.severity === "fatal") ?? outcome.problems[0];
    const code = fatal?.code ?? "SOURCE_FEED_INVALID";
    throw new Error(`${FAILURE_MESSAGES[code] ?? `The feed could not be read (${code}).`} (${url})`);
  }
  const lang = languageOf(bytes);
  const siteUrl = siteUrlOf(bytes);
  const title = collapse(outcome.feed.title) || new URL(url).hostname;
  return {
    title,
    ...(siteUrl ? { siteUrl } : {}),
    ...(lang ? { lang } : {}),
    items: outcome.feed.entries.map((entry) => {
      const item = itemOf(entry, lang, now);
      return { ...item, meta: feedItemMeta(title, item.publishedAt, entry.media) };
    }),
  };
}
