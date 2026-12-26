import { memo, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ReactNode, Ref } from "react";
import { ReaderPlanSurface, revealPlanTarget } from "@read/reader";
import { MEDIA_SCHEME, type ArtifactInfo, type ArtifactType, type MaterialRecord, type MaterialViewContent } from "../../shared/contracts";
import { READER_ASSET_SCHEMES, readerErrors, type ImageResolver, type ReaderOutput } from "../../shared/reader-output";
import { ArtifactReferences } from "./ArtifactCitations";
import { ArtifactCanvas } from "./ArtifactFrame";
import { ReaderArticleHeader, type ArticlePdfAction } from "./ReaderArticleHeader";
import { prefsStyle, type ReadingPrefs } from "./readingPrefs";

const ignoreMaterial = () => undefined;

/** Changing the effective scheme replaces the asset pool without remounting the plan. */
function useAssetTheme(theme: ReadingPrefs["theme"]): "light" | "dark" {
  const system = useMemo(() => theme === "system" && typeof window !== "undefined"
    ? window.matchMedia?.("(prefers-color-scheme: dark)") : undefined, [theme]);
  const subscribe = useCallback((update: () => void) => {
    system?.addEventListener("change", update);
    return () => system?.removeEventListener("change", update);
  }, [system]);
  const dark = useSyncExternalStore(subscribe, () => system?.matches ?? false, () => false);
  return theme === "dark" || dark ? "dark" : "light";
}

const ARTIFACT_TYPE_LABELS: Record<ArtifactType, string> = { markdown: "", code: "Code", html: "HTML", svg: "SVG", react: "Interactive", mermaid: "Diagram" };

/** When an artifact was last written, as the byline shows it: "Oct 15, 2026". */
export function artifactDate(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
}

/** "Interactive", "Code (python)" for an artifact that is not plain Markdown; empty otherwise. Its versions are the reader's (ArtifactVersions.tsx). */
export function artifactLabel(artifact: ArtifactInfo | undefined): string {
  if (!artifact) return "";
  return artifact.type === "code" && artifact.language ? `${ARTIFACT_TYPE_LABELS.code} (${artifact.language})` : ARTIFACT_TYPE_LABELS[artifact.type];
}

export interface ReaderArticleProps {
  material: MaterialRecord;
  content: Pick<MaterialViewContent, "view" | "readingMinutes" | "artifactBody">;
  output: ReaderOutput;
  prefs: ReadingPrefs;
  /** Must be stable (useCallback or module-level): the surface keys its image cache by resolver identity. */
  resolveImage: ImageResolver;
  onOpenLink: (url: string) => void;
  /** Only links in the document body enter the reader's navigation history. */
  onReadLink?: ((url: string) => void) | undefined;
  /** The app's viewport scrolls itself (and hides its bar); the render harness lets the page grow with the article instead. */
  scrolls?: boolean | undefined;
  viewportRef?: Ref<HTMLDivElement> | undefined;
  bodyRef?: Ref<HTMLElement> | undefined;
  /** Opens an explicitly referenced material. */
  onOpenMaterial?: ((id: string, quote?: string) => void) | undefined;
  /** An agent artifact's host line opens its sources; without it the line is plain text. */
  onShowSources?: (() => void) | undefined;
  /** The explicit external source link, separate from the in-app PDF action. */
  bylineExtra?: ReactNode;
  pdfAction?: ArticlePdfAction | undefined;
  /** Video materials: inline 680px 16:9 hero stage placed directly below the byline. */
  hero?: ReactNode;
  /** Between the byline and the body (the app's quality / text-view banners). */
  banner?: ReactNode;
  /** Hands an error an artifact hit while running to the agent, to fix the artifact. */
  onFixArtifact?: ((error: string) => void) | undefined;
  onSeekTime?: (seconds: number) => void;
  eager?: boolean;
  onContentComplete?: () => void;
}

/** Shared desktop and capture surface. Content decisions are complete before mount. */
export const ReaderArticle = memo(function ReaderArticle({
  material, content, output, prefs, resolveImage, onOpenLink, onOpenMaterial, scrolls = true,
  viewportRef, bodyRef, onShowSources, bylineExtra, pdfAction, hero, banner, onFixArtifact,
  onSeekTime, eager, onContentComplete, onReadLink,
}: ReaderArticleProps) {
  const articleRef = useRef<HTMLElement | null>(null);
  const setBodyRefs = useCallback((node: HTMLElement | null) => {
    articleRef.current = node;
    if (typeof bodyRef === "function") bodyRef(node);
    else if (bodyRef) bodyRef.current = node;
  }, [bodyRef]);
  const materialId = material.id;
  const primaryStream = material.media && material.media.provider !== "youtube"
    ? MEDIA_SCHEME + "://stream/" + encodeURIComponent(materialId) : undefined;
  const theme = useAssetTheme(prefs.theme);
  const resolveAsset = useCallback(async (binding: string, signal: AbortSignal) => {
    if (!output.ok) return;
    return output.resolveAsset(binding, signal, { materialId, resolveImage, theme });
  }, [output, materialId, resolveImage, theme]);
  const resolveStream = useCallback(async (binding: string, signal: AbortSignal) => {
    if (output.ok && !signal.aborted) return output.resolveStream(binding, primaryStream);
  }, [output, primaryStream]);
  const onAction = useCallback((binding: string, gesture: { external: boolean }) => {
    if (!output.ok) return;
    output.activate(binding, gesture.external, {
      openLink: onOpenLink, readLink: onReadLink, openMaterial: onOpenMaterial, seek: onSeekTime,
      readPdf: pdfAction ? () => { if (!pdfAction.disabled) pdfAction.read(); } : undefined,
      jump: (id) => { if (articleRef.current) revealPlanTarget(articleRef.current, id); },
    });
  }, [output, onOpenLink, onReadLink, onOpenMaterial, onSeekTime, pdfAction]);

  return (
    <div ref={viewportRef}
      className={`reader-viewport px-14 @max-[719px]/page:px-8 @max-[519px]/page:px-5 ${material.media ? "pb-[156px]" : "pb-[120px]"} pt-12 @max-[519px]/page:pt-8${scrolls ? " overflow-y-auto overflow-x-hidden" : ""}`}
      style={prefsStyle(prefs)}>
      <article ref={setBodyRefs} lang={material.meta.language || material.lang} dir={material.dir}
        data-view={content.view} className="reader-body relative" style={{ textAlign: prefs.justify ? "justify" : "start" }}>
        <ReaderArticleHeader material={material} metadata={output.ok ? output.header : undefined} onOpenLink={onOpenLink}
          minutes={output.ok ? content.readingMinutes : undefined}
          pdf={pdfAction} original={bylineExtra} onShowSources={onShowSources}
          artifact={material.artifact ? <>
            {artifactLabel(material.artifact) ? <span>{artifactLabel(material.artifact)}</span> : null}
            <span>{artifactDate(material.artifact.updatedAt)}</span>
          </> : null} />
        {hero}
        {banner ? <div data-reader-chrome="" className="select-none [&_[role=alert]]:select-text">{banner}</div> : null}
        {content.artifactBody ? null : output.ok ? <>
          <ReaderPlanSurface plan={output.plan} resolveAsset={resolveAsset} resolveStream={resolveStream} hostAssetSchemes={READER_ASSET_SCHEMES}
            getSource={output.getSource} onAction={onAction} eager={eager} onContentComplete={onContentComplete} />
          {material.origin === "agent" && onOpenMaterial ?
            <ArtifactReferences material={material} ids={output.materialIds} onOpenMaterial={onOpenMaterial} /> : null}
        </> : <p role="alert" className="reader-unavailable" data-reader-chrome="" data-reader-error={output.reason}>{readerErrors[output.reason]}</p>}
      </article>
      {content.artifactBody ? <ArtifactCanvas material={material} artifact={content.artifactBody}
        materialIds={output.ok ? output.materialIds : undefined} onOpenLink={onOpenLink}
        onOpenMaterial={onOpenMaterial ?? ignoreMaterial} onFix={onFixArtifact} /> : null}
    </div>
  );
});
