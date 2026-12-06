import type { EmbedSite } from "../article-embed-omissions";
import type { NormalizationProblem } from "../model";

export type DocumentLike = Document & {
  cloneNode(deep?: boolean): DocumentLike;
};

export type ExtractionCandidate = {
  byline?: string;
  content: string;
  dir?: "ltr" | "rtl";
  /** Embeds of the article the extractor removed, which the reader can then neither show nor report. */
  droppedEmbeds?: number;
  lang?: string;
  /** Rewrites the extractor's input went through before it ran. */
  preextractionRules?: readonly string[];
  publishedAt?: string;
  sourcePath:
    | "article.extractor.defuddle"
    | "article.extractor.readability"
    | "article.extractor.semantic-root"
    | "article.extractor.site-adapter";
  title: string;
};

export type ExtractorInput = {
  document: DocumentLike;
  /** The embeds of the extractor's input, taken before it runs (Readability rewrites the document it reads). */
  embedSites: readonly EmbedSite[];
  preextractionRules: readonly string[];
};

export type HtmlDecodeResult = {
  html: string;
  problems: NormalizationProblem[];
  rulesApplied: string[];
};

export function problem(
  code: string,
  severity: NormalizationProblem["severity"],
  recoverBy: NormalizationProblem["recoverBy"],
  scope: NormalizationProblem["scope"],
): NormalizationProblem {
  return { code, recoverBy, scope, severity };
}
