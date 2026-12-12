import { Button } from "@read/ui";
import type { TextViewReport } from "../../shared/contracts";

/** "2 pages · 1 column · 4 furniture lines dropped · … · refined by Jev · 12 asked · 3 changed": the reflow's report in one line, for Info › Views. */
export function textViewReportText(report: TextViewReport): string {
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  const degraded = report.degradedPages.length ? `degraded: p. ${report.degradedPages.join(", ")}` : "no degraded pages";
  const judged = report.judged ? [`refined by ${report.judged.provider === "jev" ? "Jev" : report.judged.provider}`, `${report.judged.asked} asked`, `${report.judged.changed} changed`, ...(report.judged.error ? [report.judged.error] : [])] : [];
  return [plural(report.pages, "page"), plural(report.columns, "column"), `${plural(report.furnitureLines, "furniture line")} dropped`, plural(report.headings, "heading"), plural(report.paragraphs, "paragraph"), plural(report.figures, "figure"), degraded, ...judged].join(" · ");
}

/** Distinguish missing content from equations preserved as non-selectable images. */
export function TextViewBanner({ report, equationsAsImages, onOpenPdf }: { report: TextViewReport; equationsAsImages: boolean; onOpenPdf: () => void }) {
  const count = report.degradedPages.length;
  if (count === 0 && !equationsAsImages) return null;
  return (
    <div role="status" className={`t-toast mb-6 flex flex-wrap items-center gap-x-2 gap-y-1 rounded-card p-4 text-[13px] text-label-2 ${count ? "bg-orange-soft" : "bg-content-2"}`}>
      {count > 0 ? <strong className="text-[14px] text-label">Some content could not be reflowed (p. {report.degradedPages.join(", ")}).</strong> : null}
      {equationsAsImages ? <span>Some equations are shown as images and cannot be selected as text.</span> : null}
      <Button size="sm" variant="plain" className="h-6 px-1.5" onPress={onOpenPdf}>Open the PDF view</Button>
    </div>
  );
}
