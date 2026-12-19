import { ArrowRight, Flag, RotateCcw, Sparkles } from "lucide-react";
import { safeExternalUrl } from "@read/reader";
import { Button, Icon, ShimmerText } from "@read/ui";
import type { MaterialRecord } from "../../shared/contracts";

export type RebuildState = "idle" | "running" | "failed";

export interface RebuildProps {
  /** Present when the material has a capture to rebuild from. */
  onRebuild?: (() => void) | undefined;
  /** Restores `<id>.prev.json` when the material was extracted in place by the agent. */
  onRevertRebuild?: (() => void) | undefined;
  rebuild: RebuildState;
  /** Why the last rebuild did not finish, when the bridge said. */
  rebuildError?: string | undefined;
}

/** Whether the agent can extract/rebuild this material from its raw HTML capture. */
export function canRebuild(material: Pick<MaterialRecord, "capture" | "rebuiltAs" | "origin">): boolean {
  return material.capture !== undefined && material.rebuiltAs === undefined && material.origin !== "agent";
}

/** "Rebuild with the agent" / "Extracting…" / "Extracted in place · Revert", as one line for the banner and the Info panel. */
export function RebuildAction({ material, onRebuild, onRevertRebuild, rebuild, rebuildError, onOpenMaterial, size = "sm" }: RebuildProps & { material: MaterialRecord; onOpenMaterial: (id: string) => void; size?: "sm" | "md" }) {
  if (material.rebuiltAs) {
    const id = material.rebuiltAs;
    return <span className="inline-flex items-center gap-1.5">A rebuilt version exists · <Button variant="plain" size={size} className="h-6 px-1.5 text-[12.5px]" onPress={() => onOpenMaterial(id)}>Open<ArrowRight /></Button></span>;
  }
  if (rebuild === "running") {
    return (
      <span role="status" className="t-text-in inline-flex items-center gap-1.5">
        <Icon of={Sparkles} size="sm" className="text-purple-text" />
        <ShimmerText>Learning site structure with the agent…</ShimmerText>
      </span>
    );
  }
  if (onRevertRebuild) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        <span>Extracted in place</span>
        <Button variant="plain" size={size} className="h-6 gap-1 px-1.5 text-[12.5px]" onPress={onRevertRebuild}><RotateCcw />Revert</Button>
        {onRebuild ? <Button variant="quiet" size={size} className="h-6 gap-1 px-1.5 text-[12.5px]" onPress={onRebuild}><Sparkles />Re-run</Button> : null}
      </span>
    );
  }
  if (!onRebuild) return null;
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      <Button size={size} className="gap-1" onPress={onRebuild}><Sparkles />Rebuild with the agent</Button>
      {rebuild === "failed" ? <span role="alert" className="t-text-in text-red-text">The rebuild did not finish{rebuildError ? ` — ${rebuildError}` : " — see the Agent panel."}</span> : null}
    </span>
  );
}

/**
 * The reader's quality banner: why the page reads provisionally or badly, the way to the original, and — when
 * there is a capture — the agent's deterministic rule synthesis.
 */
export function QualityBanner({ material, low, onOpenLink, onOpenMaterial, onReport, onRebuild, onRevertRebuild, rebuild, rebuildError }: RebuildProps & { material: MaterialRecord; low: boolean; onOpenLink: (url: string) => void; onOpenMaterial: (id: string) => void; onReport: () => void }) {
  const plain = material.quality.safety === "degraded_plaintext";
  if (!plain && !low) return null;
  const safeOriginalUrl = safeExternalUrl(material.finalUrl);
  const original = safeOriginalUrl ? <a href={safeOriginalUrl} target="_blank" rel="noreferrer noopener" onClick={(event) => { event.preventDefault(); onOpenLink(safeOriginalUrl); }}>Open the original ↗</a> : null;
  const actions = (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1.5">
      <RebuildAction material={material} onRebuild={onRebuild} onRevertRebuild={onRevertRebuild} rebuild={rebuild} rebuildError={rebuildError} onOpenMaterial={onOpenMaterial} />
      <Button size="sm" variant="quiet" className="gap-1" onPress={onReport}><Flag />Report…</Button>
    </div>
  );
  if (material.origin === "file") {
    return (
      <div className="mb-6 grid gap-1.5 rounded-card bg-orange-soft p-4 text-[13px] text-label-2">
        <strong className="text-[14px] text-label">
          {plain ? "Only plain text could be read from this file." : material.quality.completeness === "summary" ? "Only a summary was available." : "Some content from this file may be missing."}
        </strong>
        {actions}
      </div>
    );
  }
  if (plain) {
    const tooLarge = material.problems.some((entry) => entry.code === "SOURCE_ARTICLE_TOO_LARGE");
    return (
      <div className="mb-6 grid gap-2 rounded-card bg-content-2 p-4 text-[13px] text-label-2">
        <strong className="text-[16px] text-label">{tooLarge ? "This page is too large to extract in full." : "Could not extract an article from this page."}</strong>
        <span>{material.plain?.trim() ? "A plain text preview follows. " : null}{original} for the full page.</span>
        {actions}
      </div>
    );
  }
  if (material.quality.warnings.some((entry) => entry.code === "SOURCE_EMBEDDED_CONTENT_OMITTED")) {
    return (
      <div className="mb-6 grid gap-1.5 rounded-card bg-content-2 p-4 text-[13px] text-label-2">
        <span>Some embedded media is missing from this copy. {original}</span>
        {actions}
      </div>
    );
  }
  const summary = material.quality.completeness === "summary";
  const uncontracted = material.extraction?.origin === "generic_fallback" && material.problems.length === 0;
  return (
    <div className="mb-6 grid gap-1.5 rounded-card bg-orange-soft p-4 text-[13px] text-label-2">
      <strong className="text-[14px] text-label">
        {summary
          ? "Only a summary was available."
          : uncontracted
            ? "No site extraction rule yet."
            : "The extraction may be incomplete."}
      </strong>
      <span>
        {summary
          ? "The full text is fetched when the source allows it. "
          : uncontracted
            ? "Showing a provisional extract until a deterministic site rule is built. "
            : `The extractors disagreed about this page (${material.problems.length} notes). `}
        {original}
      </span>
      {actions}
    </div>
  );
}
