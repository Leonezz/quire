import { useEffect, useState, type ReactNode } from "react";
import { Check, ChevronDown, FileText, Globe, Quote } from "lucide-react";
import { safeExternalUrl } from "@read/reader";
import { Button, Menu, MenuItem, MenuTrigger } from "@read/ui";
import type { MaterialRecord } from "../../shared/contracts";
import type { HeaderMetadata } from "../../shared/reader-output";
import { hostLabel } from "./ArtifactLineage";
import { materialOriginBadge } from "./format";
import { copyReference } from "./InfoActions";
import { useReaderNavigation } from "./ReaderNavigation";
import { creatorsText, displayDate, doiUrl } from "./materialMeta";

export interface ArticlePdfAction {
  disabled: boolean;
  downloading: boolean;
  failed: boolean;
  read: () => void;
}

function CiteMenu({ material }: { material: MaterialRecord }) {
  const previewId = useReaderNavigation()?.entry.link?.previewId;
  const [result, setResult] = useState<"pending" | "error" | "copied">();
  useEffect(() => {
    if (result !== "copied" && result !== "error") return;
    const timer = window.setTimeout(() => setResult(undefined), 2500);
    return () => window.clearTimeout(timer);
  }, [result]);
  const copy = async (format: "citation" | "bibtex") => {
    setResult("pending");
    try {
      await copyReference(material, format, previewId);
      setResult("copied");
    } catch {
      setResult("error");
    }
  };
  return (
    <MenuTrigger>
      <Button size="sm" variant="quiet" isDisabled={result === "pending"}>
        {result === "copied" ? <Check /> : <Quote />}
        <span aria-live="polite">{result === "copied" ? "Copied" : result === "error" ? "Copy failed" : "Cite"}</span>
        <ChevronDown />
      </Button>
      <Menu aria-label="Cite" onAction={(key) => void copy(key === "bibtex" ? "bibtex" : "citation")}>
        <MenuItem id="citation">Copy citation</MenuItem>
        <MenuItem id="bibtex">Copy BibTeX</MenuItem>
      </Menu>
    </MenuTrigger>
  );
}

interface HeaderProps {
  material: MaterialRecord;
  metadata?: HeaderMetadata;
  minutes?: number | undefined;
  original?: ReactNode;
  artifact?: ReactNode;
  pdf?: ArticlePdfAction | undefined;
  onOpenLink: (url: string) => void;
  onShowSources?: (() => void) | undefined;
}

/** The compiled title, when present, retains its own text, links and target.
 * All surrounding host controls stay outside the document text index. */
export function ReaderArticleHeader({ material, metadata, minutes, original, artifact, pdf, onOpenLink, onShowSources }: HeaderProps) {
  const { meta, origin } = material;
  const source = metadata?.publication ?? meta.publication ?? hostLabel(material);
  const category = metadata?.category ?? (origin === "agent" || origin === "web" ? undefined : materialOriginBadge(material).label);
  const authors = creatorsText(meta.creators) || metadata?.authors?.join(", ");
  const date = displayDate(meta.date ?? metadata?.date);
  const doiValue = meta.doi ?? metadata?.doi;
  const doi = doiValue ? safeExternalUrl(doiUrl(doiValue)) : undefined;
  const pdfStatus = metadata?.pdfCommand && (pdf?.downloading ? "Downloading PDF…" : pdf?.failed ? "PDF download failed. Try again." : undefined);
  return (
    <header className="reader-header">
      <div className="reader-kicker" data-reader-chrome="">
        {origin === "agent" && material.lineage?.length && onShowSources
          ? <button type="button" onClick={onShowSources}>{hostLabel(material)} · sources in Info</button>
          : <div className="reader-origin">
              <span className="reader-source">
                {origin === "file" ? <FileText aria-hidden="true" /> : origin !== "agent" ? <Globe aria-hidden="true" /> : null}
                {source}
              </span>
              {category ? <span className="reader-category">{category}</span> : null}
            </div>}
        {original}
      </div>
      {!metadata?.bodyTitle ? <h1>{material.title}</h1> : null}
      {authors ? <div className="reader-authors" data-reader-chrome="">{authors}</div> : null}
      <div className="reader-byline" data-reader-chrome="">
        {date ? <span>{date}</span> : null}
        {meta.arxivId ? <span>arXiv:{meta.arxivId}{material.arxivVersion ? "v" + material.arxivVersion : ""}</span> : null}
        {meta.pages ? <span>pp. {meta.pages}</span> : null}
        {minutes ? <span>{minutes} min</span> : null}
        {doi ? <a href={doi} target="_blank" rel="noreferrer noopener" onClick={(event) => { event.preventDefault(); onOpenLink(doi); }}>{doiValue} ↗</a> : null}
        {artifact}
        {pdfStatus ? <span role="status">{pdfStatus}</span> : null}
        {metadata?.cite ? <CiteMenu key={material.id} material={material} /> : null}
      </div>
    </header>
  );
}
