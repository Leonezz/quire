import type {
  ArticleCaptureNormalizationBudget,
  ContentMaterialization,
  NormalizationProblem,
} from "../model";
import type { Callout, Image, ResourceVariant } from "@read/content";

export type ExtractionOrigin =
  | "platform_adapter"
  | "learned_recipe"
  | "agent_recipe"
  | "agent_blocks"
  | "agent_payload"
  | "agent_markdown"
  | "generic_fallback";

export interface ExtractionProvenance {
  origin: ExtractionOrigin;
  key?: string;
}

export type DeclarativeDomTransform =
  | { op: "unwrap"; selector: string }
  | { op: "to_callout"; selector: string; kind?: Callout["kind"]; titleSelector?: string }
  | { op: "to_footnotes"; inlineSelector: string }
  | { op: "promote_heading"; selector: string; level: 2 | 3 | 4 };

export interface SerializableExtractionRecipe {
  key?: string;
  guardSelector?: string;
  rootSelectors: readonly string[];
  excludeRootSelector?: string;
  metadataSelectors?: {
    title?: readonly string[];
    byline?: readonly string[];
    publishedAt?: readonly string[];
  };
  leadSelectors?: {
    subtitle?: readonly string[];
    heroFigure?: readonly string[];
  };
  removeSelectors?: readonly string[];
  transforms?: readonly DeclarativeDomTransform[];
  skipTailPrune?: boolean;
}

export interface BlockSelectionSpec {
  keepRanges: readonly string[];
  dropBlocks?: readonly string[];
  leadSubtitleBlock?: string;
  leadImageBlock?: string;
  metadata?: {
    title?: string;
    byline?: string;
    publishedAt?: string;
  };
}

export interface ScriptPayloadSpec {
  scriptIndex: number;
  jsonPath: string;
  format?: "html" | "markdown";
  metadata?: {
    title?: string;
    byline?: string;
    publishedAt?: string;
  };
}

export interface GuardedMarkdownSpec {
  markdown: string;
  metadata?: {
    title?: string;
    byline?: string;
    publishedAt?: string;
  };
}

export type AgentExtractionSpec =
  | ({ mode: "recipe" } & SerializableExtractionRecipe)
  | ({ mode: "blocks" } & BlockSelectionSpec)
  | ({ mode: "script_payload" } & ScriptPayloadSpec)
  | ({ mode: "markdown" } & GuardedMarkdownSpec);

export interface CaptureHeadSummary {
  title?: string;
  ogTitle?: string;
  ogType?: string;
  generator?: string;
  canonical?: string;
  authorMeta?: string;
  publishedMeta?: string;
  jsonLdTypes: string[];
}

export interface CaptureBlockEntry {
  id: string;
  tag: string;
  selectorHint: string;
  words: number;
  linkDensity: number;
  images: number;
  codeBlocks: number;
  tables: number;
  snippet: string;
}

export interface CaptureScriptPayloadSummary {
  scriptIndex: number;
  id?: string;
  type?: string;
  byteLength: number;
  topKeys: string[];
  richTextPaths: { path: string; length: number; preview: string }[];
}

export interface CaptureInspectionResult {
  url: string;
  head: CaptureHeadSummary;
  domSkeleton: string;
  blockCount: number;
  blocks: CaptureBlockEntry[];
  scriptPayloads: CaptureScriptPayloadSummary[];
}

export interface AgentExtractionCounts {
  headings: number;
  paragraphs: number;
  codeBlocks: number;
  images: number;
  figures: number;
  tables: number;
  mathBlocks: number;
  lists: number;
  blockquotes: number;
  callouts: number;
  footnotes: number;
}

export type AgentMediaPosition =
  | "before_first_heading"
  | "in_body"
  | "after_last_heading";

export interface AgentMediaOutlineEntry {
  index: number;
  role: Image["role"];
  resourceId: string;
  locator: ResourceVariant["locator"]["kind"];
  position: AgentMediaPosition;
  figureId?: string;
  depictsAt?: { media: string; atMs: number };
  url?: string;
  alt: string;
  width?: number;
  height?: number;
  maxDisplayWidth?: number;
  linkUrl?: string;
  linkHost?: string;
  externalLink: boolean;
}

export type AgentExtractionDiagnosticCode =
  | "TITLE_DEGRADED_TO_HOSTNAME"
  | "CODE_BLOCKS_DROPPED"
  | "DATA_TABLES_DROPPED"
  | "LEADING_UNCONSTRAINED_EXTERNAL_MEDIA"
  | "SIBLING_SAMPLE_FAILED"
  | "REPEATED_TEMPLATE_BOUNDARY";

export interface AgentExtractionDiagnostic {
  code: AgentExtractionDiagnosticCode;
  severity: "warning" | "info";
  message: string;
}

export interface SiblingCaptureSample {
  id: string;
  url: string;
  title?: string;
  mediaType?: string;
  bytes: Uint8Array;
}

export interface AgentSiblingSampleReport {
  id: string;
  url: string;
  ok: boolean;
  error?: string;
  title?: string;
  words: number;
  firstBlocks: string[];
  lastBlocks: string[];
}

export interface AgentExtractionTestReport {
  ok: boolean;
  error?: string;
  origin?: ExtractionOrigin;
  reusableForDomain: boolean;
  title?: string;
  headTitle?: string;
  byline?: string;
  publishedAt?: string;
  words: number;
  counts?: AgentExtractionCounts;
  mediaOutline: AgentMediaOutlineEntry[];
  diagnostics: AgentExtractionDiagnostic[];
  siblingReports?: AgentSiblingSampleReport[];
  repeatedBoundaryBlocks?: string[];
  firstBlocks: string[];
  lastBlocks: string[];
  notes: string[];
}

export interface AgentExtractionApplyInput {
  sourceId?: string;
  bytes: Uint8Array;
  url: string;
  fallbackTitle?: string;
  mediaType?: string;
  spec: AgentExtractionSpec;
  budget: ArticleCaptureNormalizationBudget;
  siblings?: readonly SiblingCaptureSample[];
}

export interface AgentExtractionApplySuccess {
  ok: true;
  origin: ExtractionOrigin;
  reusableForDomain: boolean;
  recipeToSave?: SerializableExtractionRecipe;
  title: string;
  byline?: string;
  publishedAt?: string;
  lang?: string;
  dir?: "ltr" | "rtl";
  materialization: ContentMaterialization;
  problems: NormalizationProblem[];
  report: AgentExtractionTestReport;
}

export type AgentExtractionApplyOutcome =
  | AgentExtractionApplySuccess
  | { ok: false; error: string; report: AgentExtractionTestReport };
