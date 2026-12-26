import { compileSerializableRecipe } from "./agent-extract/recipe";
import {
  assertDocumentBudget,
  candidateRules,
  defuddleCandidate,
  defuddlePassesQualityGate,
  documentFromHtml,
  extractorDocumentFor,
  MIN_SELECTED_ARTICLE_TEXT_CHARACTERS,
  readabilityCandidate,
  readabilityPassesQualityGate,
  semanticRootCandidate,
  siteAdapterCandidate,
  unionRichUnits,
  uniqueSemanticArticleRoot,
} from "./article/candidates";
import {
  articleFailure,
  decodeHtml,
  isByteArray,
  MAX_FALLBACK_TEXT_BYTES,
  plainTextFallbackFromDocument,
  safeSourceUrl,
  serializedBytes,
} from "./article/decode";
import {
  bylineFromMarkup,
  bylineFromText,
  chooseArticleTitle,
  cleanByline,
  declaredPublishedAt,
  declaredTitles,
  firstHeadingText,
  headingStatesTitle,
  leadingText,
  metaContent,
  normalizedDirection,
  normalizedOptionalString,
  normalizedPublishedAt,
  preferredArticleTitle,
  preferredExtractedTitle,
  publishedAtFromText,
  publishedAtFromUrlOrText,
  sameTitle,
  siteNames,
  structuredDataMetadata,
  timeDatetime,
} from "./article/metadata";
import { type ExtractionCandidate, problem } from "./article/types";
import { memoizedContentStats } from "./article-content-stats";
import { withArticleHead } from "./article-head";
import { pruneArticleChrome } from "./article-prune";
import { applyArticleSiteAdapter, articleSiteAdapterRule } from "./article-site-adapters";
import type {
  ArticleCaptureInput,
  ArticleNormalizationOutcome,
  ContentMaterialization,
  NormalizationProblem,
} from "./model";
import { inspectHtmlStructureBeforeParse, transformInputByteLimit } from "./output-budget";
import { applyArticlePlatformExtractor } from "./platforms/registry";
import { createRepresentations, embeddedContentOmitted, sha256Identity } from "./representations";

const AUTHORITATIVE_SPEC_ADAPTER_KEYS = new Set([
  "rfc-editor-xml2rfc",
  "rfc-markup",
  "w3c-whatwg-spec",
  "tc39-ecmarkup",
  "iacr-eprint",
  "acl-anthology",
  "nist-csrc",
  "python-pep",
  "ethereum-eip",
  "xmpp-xep",
  "rust-rfc",
]);

const WEB_OUTPUT_BYTES = 8 * 1024 * 1024;
const WEB_BUDGET = {
  maxBytes: transformInputByteLimit(WEB_OUTPUT_BYTES),
  maxDepth: 100,
  maxNodes: 100_000,
  maxOutputBytes: WEB_OUTPUT_BYTES,
};

/** The same limits and fallback for desktop web captures and the evaluation corpus. */
export function normalizeWebArticle(
  capture: Omit<ArticleCaptureInput["capture"], "contentIdentity">,
  learnedRecipes?: ArticleCaptureInput["learnedRecipes"],
  sourceId?: string,
): ArticleNormalizationOutcome {
  const { bytes, mediaType, baseLocator } = capture;
  if (bytes.byteLength > WEB_BUDGET.maxBytes) {
    // Never build a DOM or hash an oversized page. The bounded scanner skips scripts and styles.
    let fallbackText: string | undefined;
    if (safeSourceUrl(baseLocator) && /^(?:text\/html|application\/xhtml\+xml)(?:\s*;|$)/iu.test(mediaType)) {
      const { html } = decodeHtml(bytes.subarray(0, 1024 * 1024), mediaType);
      fallbackText = inspectHtmlStructureBeforeParse(
        html, WEB_BUDGET.maxDepth, WEB_BUDGET.maxNodes, MAX_FALLBACK_TEXT_BYTES,
      ).fallbackText;
    }
    return articleFailure(
      [problem("SOURCE_ARTICLE_TOO_LARGE", "fatal", fallbackText ? "plain-text-fallback" : "none", "capture")],
      WEB_OUTPUT_BYTES,
      fallbackText,
    );
  }
  return normalizeArticleCapture({
    budget: WEB_BUDGET, sourceId,
    capture: { ...capture, contentIdentity: sha256Identity(bytes) },
    ...(learnedRecipes?.length ? { learnedRecipes } : {}),
  });
}

export function normalizeArticleCapture(
  input: ArticleCaptureInput,
): ArticleNormalizationOutcome {
  const budgetValues = [
    input.budget.maxBytes,
    input.budget.maxDepth,
    input.budget.maxNodes,
    input.budget.maxOutputBytes,
  ];
  if (!budgetValues.every((value) => Number.isSafeInteger(value) && value > 0)) {
    return {
      ok: false,
      problems: [problem("SOURCE_BUDGET_INVALID", "fatal", "none", "capture")],
    };
  }
  if (input.budget.maxOutputBytes < 512) {
    return {
      ok: false,
      problems: [problem("SOURCE_OUTPUT_BUDGET_INVALID", "fatal", "none", "capture")],
    };
  }
  if (!isByteArray(input.capture.bytes) || input.capture.bytes.byteLength > input.budget.maxBytes) {
    return {
      ok: false,
      problems: [problem("SOURCE_ARTICLE_TOO_LARGE", "fatal", "none", "capture")],
    };
  }
  if (input.capture.bytes.byteLength > transformInputByteLimit(input.budget.maxOutputBytes)) {
    return {
      ok: false,
      problems: [problem("SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED", "fatal", "none", "capture")],
    };
  }
  if (sha256Identity(input.capture.bytes) !== input.capture.contentIdentity) {
    return {
      ok: false,
      problems: [problem("SOURCE_CAPTURE_IDENTITY_MISMATCH", "fatal", "none", "capture")],
    };
  }
  const source = safeSourceUrl(input.capture.baseLocator);
  if (!source) {
    return {
      ok: false,
      problems: [problem("SOURCE_ARTICLE_URL_INVALID", "fatal", "none", "capture")],
    };
  }
  const mediaType = input.capture.mediaType.split(";", 1)[0]!.trim().toLowerCase();
  if (mediaType !== "text/html" && mediaType !== "application/xhtml+xml") {
    return {
      ok: false,
      problems: [problem("SOURCE_ARTICLE_MEDIA_TYPE_UNSUPPORTED", "fatal", "none", "capture")],
    };
  }

  let failureFallbackText: string | undefined;
  let failureWarnings: NormalizationProblem[] = [];
  try {
    const decoding = decodeHtml(input.capture.bytes, input.capture.mediaType);
    const html = decoding.html;
    const problems: NormalizationProblem[] = [...decoding.problems];
    failureWarnings = problems;
    const preparse = inspectHtmlStructureBeforeParse(
      html,
      input.budget.maxDepth,
      input.budget.maxNodes,
      Math.min(MAX_FALLBACK_TEXT_BYTES, Math.max(1, Math.floor(input.budget.maxOutputBytes / 4))),
    );
    failureFallbackText = preparse.fallbackText || undefined;
    if (!preparse.withinBudget) throw new Error("SOURCE_REPRESENTATION_BUDGET_EXCEEDED");

    const document = documentFromHtml(html, source);
    assertDocumentBudget(document, input.budget.maxDepth, input.budget.maxNodes);
    failureFallbackText =
      plainTextFallbackFromDocument(document, input.budget.maxOutputBytes) ?? failureFallbackText;

    const names = siteNames(document, source);
    const declared = declaredTitles(document, source, names);
    const preferredTitle = preferredArticleTitle(document, declared);
    const structured = structuredDataMetadata(document);
    const leadText = leadingText(document);
    const rawByline =
      metaContent(document, [
        "meta[name='author']",
        "meta[property='article:author']",
        "meta[name='byl']",
      ]) ??
      cleanByline(structured.author) ??
      bylineFromMarkup(document) ??
      bylineFromText(leadText);
    const declaredDates = [
      metaContent(document, [
        "meta[property='article:published_time']",
        "meta[name='date']",
        "meta[itemprop='datePublished']",
      ]),
      structured.datePublished,
      timeDatetime(document),
    ];
    const shownDate = publishedAtFromText(leadText);
    const rawPublishedAt =
      declaredPublishedAt(declaredDates, shownDate) ?? publishedAtFromUrlOrText(source, leadText);

    let defuddle: ExtractionCandidate | undefined;
    let readability: ExtractionCandidate | undefined;
    const sourceUrlObj = new URL(source);
    const builtInAdapter = applyArticleSiteAdapter({
      document,
      source: sourceUrlObj,
    });
    const learnedAdapter =
      !builtInAdapter && input.learnedRecipes?.length
        ? applyArticlePlatformExtractor(
            { document, source: sourceUrlObj },
            input.learnedRecipes.map((r, i) =>
              compileSerializableRecipe(r, r.key ?? `learned-${i}`),
            ),
          )
        : undefined;
    const siteAdapterApplication = builtInAdapter ?? learnedAdapter;
    const isRfcAdapter =
      siteAdapterApplication !== undefined &&
      AUTHORITATIVE_SPEC_ADAPTER_KEYS.has(siteAdapterApplication.key);
    const siteAdapterIsLearned = !builtInAdapter && learnedAdapter !== undefined;
    const semanticRoot = siteAdapterApplication ? undefined : uniqueSemanticArticleRoot(document);
    const semanticRootExtraction = semanticRoot ? semanticRootCandidate(semanticRoot) : undefined;

    // Dedicated platform adapters and learned domain recipes bypass Defuddle and Readability completely;
    // only uncontracted pages fall back to generic heuristic extractors.
    const extractorRoot = siteAdapterApplication
      ? undefined
      : (semanticRoot ?? document.body ?? undefined);
    if (extractorRoot) {
      try {
        defuddle = defuddleCandidate(extractorDocumentFor(document, extractorRoot, source), source);
      } catch {
        problems.push(
          problem("SOURCE_ARTICLE_DEFUDDLE_FAILED", "warning", "generic-fallback", "candidate"),
        );
      }
      try {
        readability = readabilityCandidate(
          extractorDocumentFor(document, extractorRoot, source),
          source,
          input.budget.maxNodes,
        );
      } catch {
        problems.push(
          problem("SOURCE_ARTICLE_READABILITY_FAILED", "warning", "generic-fallback", "candidate"),
        );
      }
    }

    const rawLang = normalizedOptionalString(document.documentElement.getAttribute("lang"), 64);
    const rawDir = normalizedDirection(document.documentElement.getAttribute("dir"));
    const siteAdapterExtraction = siteAdapterApplication
      ? siteAdapterCandidate(siteAdapterApplication.content, {
          byline:
            cleanByline(siteAdapterApplication.byline) ??
            cleanByline(defuddle?.byline ?? readability?.byline) ??
            rawByline,
          dir: readability?.dir ?? rawDir,
          lang: defuddle?.lang ?? readability?.lang ?? rawLang,
          ...(siteAdapterApplication.preextractionRules
            ? { preextractionRules: siteAdapterApplication.preextractionRules }
            : {}),
          publishedAt: isRfcAdapter
            ? (normalizedPublishedAt(siteAdapterApplication.publishedAt) ??
              normalizedPublishedAt(structured.datePublished) ??
              rawPublishedAt ??
              defuddle?.publishedAt ??
              readability?.publishedAt)
            : (normalizedPublishedAt(structured.datePublished) ??
              rawPublishedAt ??
              normalizedPublishedAt(siteAdapterApplication.publishedAt) ??
              defuddle?.publishedAt ??
              readability?.publishedAt),
          title:
            siteAdapterApplication.title ??
            defuddle?.title ??
            readability?.title ??
            preferredTitle ??
            normalizedOptionalString(document.title, 500),
        })
      : undefined;

    const rootIsArticleBoundary =
      semanticRoot !== undefined &&
      semanticRoot.tagName.toLowerCase() !== "main" &&
      semanticRoot.getAttribute("role") !== "main";
    const statsOf = memoizedContentStats();
    const sourceRichUnits = siteAdapterExtraction
      ? statsOf(siteAdapterExtraction.content).richUnits
      : semanticRootExtraction && rootIsArticleBoundary
        ? statsOf(semanticRootExtraction.content).richUnits
        : unionRichUnits([defuddle, readability], statsOf);

    const defuddleIsHealthy =
      defuddle !== undefined &&
      defuddlePassesQualityGate({
        stats: statsOf(defuddle.content),
        readabilityStats: readability && statsOf(readability.content),
        sourceRichUnits,
      });
    if (defuddle && !defuddleIsHealthy) {
      problems.push(
        problem("SOURCE_ARTICLE_DEFUDDLE_QUALITY_LOW", "warning", "generic-fallback", "candidate"),
      );
    }
    const readabilityIsHealthy =
      readability !== undefined &&
      readabilityPassesQualityGate(statsOf(readability.content), sourceRichUnits);
    if (readability && !readabilityIsHealthy) {
      problems.push(
        problem(
          "SOURCE_ARTICLE_READABILITY_QUALITY_LOW",
          "warning",
          "generic-fallback",
          "candidate",
        ),
      );
    }

    const longerCandidate = [defuddle, readability]
      .filter((candidate): candidate is ExtractionCandidate => candidate !== undefined)
      .sort((a, b) => statsOf(b.content).textCharacters - statsOf(a.content).textCharacters)[0];
    const rootIsPageWide =
      semanticRootExtraction !== undefined &&
      longerCandidate !== undefined &&
      statsOf(semanticRootExtraction.content).textCharacters >
        statsOf(longerCandidate.content).textCharacters * 1.5;

    const selected = siteAdapterExtraction
      ? siteAdapterExtraction
      : defuddleIsHealthy
        ? defuddle!
        : readabilityIsHealthy
          ? readability!
          : rootIsPageWide
            ? longerCandidate
            : (semanticRootExtraction ?? longerCandidate);

    if (!selected) {
      return articleFailure(
        [
          ...problems,
          problem(
            "SOURCE_ARTICLE_CONTENT_LOW_QUALITY",
            "fatal",
            failureFallbackText ? "plain-text-fallback" : "none",
            "candidate",
          ),
        ],
        input.budget.maxOutputBytes,
        failureFallbackText,
      );
    }
    if (statsOf(selected.content).textCharacters < MIN_SELECTED_ARTICLE_TEXT_CHARACTERS) {
      return articleFailure(
        [
          ...problems,
          problem(
            "SOURCE_ARTICLE_CONTENT_LOW_QUALITY",
            "fatal",
            "plain-text-fallback",
            "candidate",
          ),
        ],
        input.budget.maxOutputBytes,
        failureFallbackText,
      );
    }

    const isSelectedRfc =
      selected.sourcePath === "article.extractor.site-adapter" && isRfcAdapter;
    const title =
      isSelectedRfc && siteAdapterApplication?.title
        ? siteAdapterApplication.title.slice(0, 500)
        : chooseArticleTitle(
            source,
            names,
            (() => {
              const ogTitle = metaContent(document, [
                "meta[property='og:title']",
                "meta[name='twitter:title']",
              ]);
              const statesDeclared =
                !!preferredTitle &&
                (sameTitle(preferredTitle, ogTitle) ||
                  declared.some((name) => headingStatesTitle(preferredTitle, name)));
              const agreed = statesDeclared ? [preferredTitle] : [];
              return [
                ...(selected.sourcePath === "article.extractor.site-adapter" &&
                siteAdapterApplication?.title
                  ? [selected.title]
                  : []),
                ...agreed,
                preferredExtractedTitle(selected.content, declared),
                preferredTitle,
                ogTitle,
                normalizedOptionalString(document.title, 500),
                selected.title,
                firstHeadingText(selected.content, "h2"),
              ];
            })(),
            cleanByline(defuddle?.byline ?? readability?.byline) ?? rawByline,
          );
    const skipTailPrune =
      selected.sourcePath === "article.extractor.site-adapter" &&
      siteAdapterApplication?.skipTailPrune;
    const publishedAt =
      (isSelectedRfc
        ? normalizedPublishedAt(siteAdapterApplication?.publishedAt)
        : undefined) ??
      declaredPublishedAt([selected.publishedAt, ...declaredDates], shownDate) ??
      rawPublishedAt;
    const pruned = pruneArticleChrome(selected.content, {
      title,
      siteNames: names,
      byline: cleanByline(selected.byline) ?? rawByline,
      source,
      skipTailPrune,
    });
    const head = isSelectedRfc
      ? { content: pruned.content, rulesApplied: [] as string[] }
      : withArticleHead({ content: pruned.content, document, source, title });
    const representationResult = createRepresentations({
      baseUri: source,
      content: head.content, raw: html, sourceId: input.sourceId, profile: "article", coverage: "full",
      maxDepth: input.budget.maxDepth,
      maxNodes: input.budget.maxNodes,
      maxOutputBytes: input.budget.maxOutputBytes,
      mediaType: "text/html",
      outputBudgetErrorCode: "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
      producerKey: "generic",
      title,
    });
    representationResult.rulesApplied.unshift(
      "article.normalization@3",
      ...decoding.rulesApplied,
      ...candidateRules(selected.sourcePath),
      ...(selected.preextractionRules ?? []),
      ...pruned.rulesApplied,
      ...head.rulesApplied,
      ...(selected.sourcePath === "article.extractor.site-adapter" && siteAdapterApplication
        ? [
            siteAdapterIsLearned
              ? `article.learned-recipe.${siteAdapterApplication.key}@${siteAdapterApplication.version}`
              : articleSiteAdapterRule(siteAdapterApplication),
          ]
        : []),
    );

    const producer = { evidence: [], key: "generic", version: "1" };
    const sourceIdentity = sha256Identity(`article\0${source}`);
    const sourceFingerprint = input.capture.contentIdentity;
    const extractionProblems =
      (selected.droppedEmbeds ?? 0) > 0 &&
      !representationResult.problems.some((entry) => entry.code === "SOURCE_EMBEDDED_CONTENT_OMITTED")
        ? [embeddedContentOmitted()]
        : [];
    const articleProblems = [...problems, ...representationResult.problems, ...extractionProblems];
    const omittedMedia = articleProblems.some((entry) => entry.code === "SOURCE_EMBEDDED_CONTENT_OMITTED");
    const quality: ContentMaterialization["quality"] = {
      completeness: omittedMedia ? "ambiguous" : "declared_full",
      conformance: decoding.problems.length > 0 ? "recoverable" : "conformant",
      identityConfidence: "strong",
      safety: "safe",
      warnings: articleProblems,
    };
    const provenance: ContentMaterialization["provenance"] = {
      captureIdentity: input.capture.contentIdentity,
      producer,
      rulesApplied: representationResult.rulesApplied,
      selectedCandidate: {
        mediaType: "text/html",
        role: "full",
        sourcePath: selected.sourcePath,
      },
    };
    const materializationBasis = JSON.stringify({
      normalizationVersion: "3",
      producer,
      quality,
      representations: representationResult.representations.map(
        ({ contentIdentity, purpose, schema }) => ({
          contentIdentity,
          purpose,
          schema,
        }),
      ),
      rulesApplied: representationResult.rulesApplied,
      selectedCandidate: provenance.selectedCandidate,
      sourceFingerprint,
      sourceIdentity,
    });
    const materialization: ContentMaterialization = {
      identity: sha256Identity(materializationBasis),
      provenance,
      quality,
      representations: representationResult.representations,
      sourceIdentity,
    };
    const article = {
      ...((cleanByline(selected.byline) ?? rawByline)
        ? { byline: cleanByline(selected.byline) ?? rawByline }
        : {}),
      ...((selected.dir ?? rawDir) ? { dir: selected.dir ?? rawDir } : {}),
      ...((selected.lang ?? rawLang) ? { lang: selected.lang ?? rawLang } : {}),
      materialization,
      ...(publishedAt ? { publishedAt } : {}),
      source,
      sourceFingerprint,
      sourceIdentity,
      title,
    };
    const outcome = { article, ok: true, problems: articleProblems } as const;
    return serializedBytes(outcome) <= input.budget.maxOutputBytes
      ? outcome
      : articleFailure(
          [
            problem(
              "SOURCE_ARTICLE_OUTPUT_BUDGET_EXCEEDED",
              "fatal",
              failureFallbackText ? "plain-text-fallback" : "none",
              "representation",
            ),
          ],
          input.budget.maxOutputBytes,
          failureFallbackText,
        );
  } catch (error) {
    const code =
      error instanceof Error && /^SOURCE_[A-Z0-9_]+$/u.test(error.message)
        ? error.message
        : "SOURCE_ARTICLE_INVALID";
    return articleFailure(
      [
        ...failureWarnings,
        problem(code, "fatal", failureFallbackText ? "plain-text-fallback" : "none", "capture"),
      ],
      input.budget.maxOutputBytes,
      failureFallbackText,
    );
  }
}
