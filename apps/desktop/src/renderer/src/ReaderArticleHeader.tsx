import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Award, BookOpen, Check, ChevronDown, Download, FileText, Globe, Quote, RotateCw, ScrollText } from "lucide-react";
import { readerDocumentOverview, safeExternalUrl } from "@read/reader";
import { Button, Menu, MenuItem, MenuTrigger } from "@read/ui";
import type { MaterialRecord, MaterialView, MaterialViewContent } from "../../shared/contracts";
import { hostLabel } from "./ArtifactLineage";
import { materialOriginBadge } from "./format";
import { copyReference } from "./InfoActions";
import { useReaderNavigation } from "./ReaderNavigation";
import { creatorsText, displayDate, doiUrl, KIND_LABELS } from "./materialMeta";

// These adapters capture the publication page even when the capture itself
// is complete. Older captures may not have a structured metadata list.
const PUBLICATION_PAGES = new Set(["acl-anthology", "iacr-eprint", "nist-csrc", "arxiv-abs"]);

function isPublicationPage(material: MaterialRecord) {
  const { extraction, finalUrl } = material;
  if (extraction?.origin === "platform_adapter") return PUBLICATION_PAGES.has(extraction.key ?? "");
  // Older records can predate extraction provenance. Match the actual web
  // view, not an /abs/ alias of a paper that opened as full HTML.
  if (!material.views?.some((view) => view.id === "pdf")) return false;
  const webUrl = material.views.find((view) => view.id === "web")?.url || finalUrl;
  return /^https?:\/\/(?:(?:www\.)?arxiv\.org\/abs\/|(?:www\.)?aclanthology\.org\/|eprint\.iacr\.org\/\d{4}\/\d+|csrc\.nist\.gov\/pubs\/)/iu.test(webUrl);
}

export interface ArticlePdfAction {
  view: MaterialView;
  disabled: boolean;
  downloading: boolean;
  failed: boolean;
  read: (page?: number) => void;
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

function ReadPdfButton({ action }: { action: ArticlePdfAction }) {
  const saved = action.view.status === "ready";
  const Glyph = saved ? FileText : action.failed ? RotateCw : Download;
  const label = action.downloading ? "Downloading PDF…" : saved ? "Read PDF" : action.failed ? "Retry PDF" : "Download & read PDF";
  return (
    <Button variant="primary" isDisabled={action.disabled} onPress={() => action.read()}>
      <Glyph /><span aria-live="polite">{label}</span>
    </Button>
  );
}

interface HeaderProps {
  material: MaterialRecord;
  content: MaterialViewContent;
  minutes?: number | undefined;
  original?: ReactNode;
  artifact?: ReactNode;
  pdf?: ArticlePdfAction | undefined;
  onOpenLink: (url: string) => void;
  onShowSources?: (() => void) | undefined;
}

/** The title stays document text. Everything around it is chrome and must not
 * shift annotation offsets when a view is fetched or the byline changes. */
export function ReaderArticleHeader({ material, content, minutes, original, artifact, pdf, onOpenLink, onShowSources }: HeaderProps) {
  const { meta, origin, title } = material;
  const kind = meta.kind ?? material.kind;
  const host = hostLabel(material);
  const authors = creatorsText(meta.creators);
  const paper = Boolean(meta.arxivId) || ["journalArticle", "conferencePaper", "preprint", "thesis"].includes(kind);
  const report = kind === "report";
  const reader = paper || report || pdf ? content.reader : undefined;
  const overview = useMemo(() => reader ? readerDocumentOverview(reader.schema, reader.payload) : undefined, [reader]);
  const fields = overview?.fields;
  const venue = fields?.get("venue");
  const award = fields?.get("award");
  const abstractOnly = content.view === "web" && (overview?.abstractOnly || isPublicationPage(material));
  const offerPdf = abstractOnly && pdf;
  const cite = paper || (report && abstractOnly);
  const citationMenu = cite ? <CiteMenu key={material.id} material={material} /> : null;
  const arxiv = meta.arxivId && `arXiv:${meta.arxivId}${material.arxivVersion ? `v${material.arxivVersion}` : ""}`;
  const publication = meta.publication?.trim();
  const distinctPublication = publication && publication.toLowerCase() !== authors.trim().toLowerCase() ? publication : undefined;
  const series = meta.series && !title.toLowerCase().startsWith(meta.series.toLowerCase()) ? meta.series : undefined;
  const fips = host === "csrc.nist.gov" && series?.match(/^Federal Information Processing Standard \(FIPS\) (.+)$/iu);
  const conference = venue && [venue, fields?.get("year")].filter(Boolean).join(" ");
  const siteName = origin !== "file" && origin !== "agent" && distinctPublication && distinctPublication.length <= 64 ? distinctPublication : undefined;
  const source = arxiv || conference || (fips && `NIST FIPS ${fips[1]}`) || series || siteName || host;
  let category = origin === "agent" || origin === "web" ? "" : materialOriginBadge(material).label;
  if (paper) category = KIND_LABELS[kind];
  if (report) category = fips ? "Standard" : fields?.size && !abstractOnly ? "Specification" : "Report";
  const SourceIcon = paper ? BookOpen : report ? ScrollText : origin === "file" ? FileText : Globe;
  const showPublication = distinctPublication && distinctPublication !== source && !arxiv && !fields?.has("volume");
  const date = displayDate(meta.date);
  const doi = cite && meta.doi ? safeExternalUrl(doiUrl(meta.doi)) : undefined;
  const info = [
    showPublication ? distinctPublication : "",
    date,
    cite && meta.pages ? `pp. ${meta.pages.replace(/(\d)-(\d)/gu, "$1–$2")}` : "",
    minutes && !abstractOnly ? `${minutes} min` : "",
  ].filter(Boolean);
  return (
    <header className="reader-header" data-publication={paper || report || undefined}>
      <div className="reader-kicker" data-reader-chrome="">
        {origin === "agent" && material.lineage?.length && onShowSources
          ? <button type="button" onClick={onShowSources}>{host} · sources in Info</button>
          : <div className="reader-origin">
              <span>{origin !== "agent" ? <SourceIcon aria-hidden="true" /> : null}{source}</span>
              {category ? <span>{category}</span> : null}
            </div>}
        {award ? <span className="reader-award"><Award aria-hidden="true" />{award}</span> : !offerPdf ? original : null}
      </div>
      <h1>{title}</h1>
      {authors ? <div className="reader-authors" data-reader-chrome="">{authors}</div> : null}
      <div className="reader-byline" data-reader-chrome="">
        {info.map((part, index) => <span key={index}>{part}</span>)}
        {doi ? <a href={doi} target="_blank" rel="noreferrer noopener" onClick={(event) => { event.preventDefault(); onOpenLink(doi); }}>{doi.slice("https://".length)} ↗</a> : null}
        {artifact}
        {!offerPdf ? citationMenu : null}
        {award && !offerPdf ? original : null}
      </div>
      {offerPdf ? <div className="reader-paper-actions" data-reader-chrome="">
        <ReadPdfButton action={offerPdf} />
        {citationMenu}
        {original}
      </div> : null}
    </header>
  );
}
