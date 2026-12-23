export type ArticlePlatformContext = Readonly<{
  document: Document;
  source: URL;
}>;

export type ArticlePlatformApplication = Readonly<{
  key: string;
  version: string;
  content: string;
  title?: string;
  byline?: string;
  publishedAt?: string;
  /**
   * Set when the platform adapter already locked onto the exact authored body
   * container (e.g. Substack `.body.markup`, TWiR `.post-content`, LaTeXML `.ltx_document`),
   * so generic link-density tail heuristics must not chop off postscripts, changelogs, or references.
   */
  skipTailPrune?: boolean;
  preextractionRules?: readonly string[];
}>;

export interface ArticlePlatformExtractor {
  readonly key: string;
  readonly version: string;
  apply(context: ArticlePlatformContext): ArticlePlatformApplication | undefined;
}

export interface DeclarativePlatformRecipe {
  readonly key: string;
  readonly version: string;
  /** Fast predicate deciding whether this page belongs to the platform/generator. */
  readonly match: (context: ArticlePlatformContext) => boolean;
  /** Ordered selectors for the authored body root; first non-excluded match with prose wins. */
  readonly rootSelectors: readonly string[];
  /** Ancestor/self selector disqualifying card/comment false-positives (e.g. `.post-card, .comment-body`). */
  readonly excludeRootSelector?: string;
  /** Minimum trimmed text characters required in the matched root (default 80). */
  readonly minTextLength?: number;
  /** Optional deterministic metadata selectors inside the page. */
  readonly metadataSelectors?: {
    readonly title?: readonly string[];
    readonly byline?: readonly string[];
    readonly publishedAt?: readonly string[];
  };
  /** Optional header elements outside the body root to prepend when absent inside the body. */
  readonly leadSelectors?: {
    readonly subtitle?: readonly string[];
    readonly heroFigure?: readonly string[];
  };
  /** Platform-specific chrome removed inside the cloned root before normalization. */
  readonly removeSelectors?: readonly string[];
  /** Optional platform component normalizer mutating the cloned root in place. */
  readonly transform?: (root: Element, clonedDocument: Document, context: ArticlePlatformContext) => void;
  readonly skipTailPrune?: boolean;
}

export interface EmailPlatformContext {
  body: Element;
  document: Document;
  rawHtml: string;
  rawText?: string;
  baseUrl?: string;
  title?: string;
}

export interface EmailPlatformResult {
  key: string;
  rulesApplied: string[];
  webUrl?: string;
  title?: string;
}

/**
 * A template or producer contract (Substack, Cooperpress, This Week in Rust, …): it knows where the
 * authored body is, so a match makes the extraction deterministic (`email.platform.<key>@n`).
 */
export interface EmailPlatformAdapter {
  readonly key: string;
  match(ctx: EmailPlatformContext): boolean;
  transform(ctx: EmailPlatformContext): EmailPlatformResult;
}

/**
 * Delivery-service (ESP) chrome cleanup that runs before the template/producer layer. An ESP such as
 * Mailchimp sends arbitrary templates, so cleaning its chrome is not an extraction contract
 * (`email.esp.<key>@n` never counts as `platform_adapter`).
 */
export interface EmailEspCleaner {
  readonly key: string;
  match(ctx: EmailPlatformContext): boolean;
  clean(ctx: EmailPlatformContext): EmailPlatformResult;
}
