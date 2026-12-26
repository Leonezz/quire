import { useMemo } from "react";
import type { MaterialRecord, MaterialSummary } from "../../shared/contracts";
import type { CitationSource } from "./citations";
import { displayDate } from "./materialMeta";
import { useMaterialTitles } from "./useMaterialTitles";

type OpenMaterial = (id: string, quote?: string) => void;

export interface ResolvedSource extends CitationSource {
  summary: MaterialSummary | undefined;
}

function sourceTitle(source: ResolvedSource, loaded: boolean): string {
  if (source.summary) return source.summary.title;
  return loaded ? `Material ${source.id.slice(0, 8)} (no longer in the library)` : "…";
}

/** "Jane Doe · Example Journal · 3 May 2024": who, where and when, as far as the summary knows. */
function sourceDetail(summary: MaterialSummary): string {
  let host = "";
  if (summary.origin === "agent") host = "Written by the agent";
  else if (summary.origin !== "file") { try { host = new URL(summary.url).hostname; } catch { host = ""; } }
  return [summary.byline, summary.publication ?? host, displayDate(summary.publishedAt)].filter(Boolean).join(" · ");
}

/** The artifact's numbered source list: what each reference mark points at. */
export function ArtifactSources({ sources, loaded, onOpenMaterial }: { sources: readonly ResolvedSource[]; loaded: boolean; onOpenMaterial: OpenMaterial }) {
  if (sources.length === 0) return null;
  return (
    <section aria-label="Sources" data-reader-chrome="" className="artifact-sources mt-12 border-t border-separator pt-4 text-[13px] leading-[19px] text-label-2" style={{ textAlign: "start" }}>
      <p className="mb-2 text-[12px] font-semibold uppercase tracking-[0.04em] text-label-3">Sources</p>
      <ol className="m-0 grid list-none gap-2 p-0">
        {sources.map((source) => {
          const detail = source.summary ? sourceDetail(source.summary) : "";
          const notes = [!source.cited ? "drawn on, not cited in the text" : "", !source.listed ? "not among the sources the agent read" : ""].filter(Boolean);
          return (
            <li key={source.id} id={`artifact-source-${source.number}`} className="m-0 grid grid-cols-[2.2em_1fr] p-0">
              <span className="font-mono text-[12px] text-label-3">[{source.number}]</span>
              <span className="min-w-0">
                <button type="button" className="cursor-default border-0 bg-transparent p-0 text-left font-[inherit] text-label transition-colors duration-[var(--duration-quick)] ease-[var(--ease-out)] hover:text-accent-text disabled:text-label-3" disabled={loaded && !source.summary} onClick={() => onOpenMaterial(source.id)}>
                  {sourceTitle(source, loaded)}
                </button>
                {detail || notes.length > 0 ? <span className="block text-[12px] text-label-3">{[detail, ...notes].filter(Boolean).join(" · ")}</span> : null}
              </span>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

/** Only explicit material destinations contribute numbered citations.
 * Lineage also lists uncited materials the author consulted. */
export function useArtifactCitations(material: Pick<MaterialRecord, "lineage">, materialIds: readonly string[]) {
  const { summaries } = useMaterialTitles();
  const sources = useMemo<ResolvedSource[]>(() => {
    const cited = new Set(materialIds);
    const listed = new Set(material.lineage);
    return [...new Set([...cited, ...listed])].map((id, index) => ({
      id, number: index + 1, cited: cited.has(id), listed: listed.has(id), summary: summaries?.get(id),
    }));
  }, [material.lineage, materialIds, summaries]);
  return { sources, loaded: summaries !== undefined };
}

export function ArtifactReferences({ material, ids, onOpenMaterial }: {
  material: Pick<MaterialRecord, "lineage">;
  ids: readonly string[];
  onOpenMaterial: OpenMaterial;
}) {
  const { sources, loaded } = useArtifactCitations(material, ids);
  return <ArtifactSources sources={sources} loaded={loaded} onOpenMaterial={onOpenMaterial} />;
}
