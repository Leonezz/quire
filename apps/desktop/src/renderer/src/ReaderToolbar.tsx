import type { ReactNode } from "react";
import { Ellipsis, Highlighter, Info, List, Sparkles } from "lucide-react";
import { AskButton, Button, Kbd, Menu, MenuItem, MenuTrigger, Toolbar, ToolbarButton, ToolbarGroup, ToolbarPill, ToolbarTitle } from "@read/ui";
import { CompactNavCluster } from "./AppToolbar";
import type { ReaderPanel } from "./ReaderInspector";
import { ReadingSettings } from "./ReadingSettings";
import type { ReadingPrefs } from "./readingPrefs";
import { useLayout } from "./useLayoutMode";
import { ViewSwitch, type ViewSwitchProps } from "./ViewSwitch";

export interface ReaderToolbarProps {
  title: string;
  subtitle: string;
  /** The material's quality / format pill; `low` tints it orange. Pressing it opens the quality menu. */
  badge: { text: string; low: boolean };
  /** "Report rendering problem…" in the pill's menu: opens the feedback sheet for the current view. */
  onReport: () => void;
  /** "Rebuild with the agent" in the pill's menu, when the material qualifies (see canRebuild). */
  onRebuild?: (() => void) | undefined;
  /** "Reset to default extraction" in the pill's menu, when the material uses an agent/learned extraction. */
  onRevertRebuild?: (() => void) | undefined;
  tocPinned: boolean;
  tocDisabled?: boolean | undefined;
  onTocChange: (pinned: boolean) => void;
  panel: ReaderPanel | null;
  onPanelChange: (panel: ReaderPanel | null) => void;
  prefs: ReadingPrefs;
  onPrefsChange: (prefs: ReadingPrefs) => void;
  /** The shell's Add · Search, at the far right of the segment. */
  trailing?: ReactNode;
  /** The material's views (Web · PDF · Markdown); the switch shows only when there are at least two. */
  views?: ViewSwitchProps | undefined;
}

/** The toolbar's content segment while a material is open: title · where · progress, then the view switch (v) · Contents (t) · Info (i) · Notes (n) · Aa · Ask (⌘J), then the shell's icons. */
export function ReaderToolbar({ title, subtitle, badge, onReport, onRebuild, onRevertRebuild, tocPinned, tocDisabled = false, onTocChange, panel, onPanelChange, prefs, onPrefsChange, trailing, views }: ReaderToolbarProps) {
  const { contentInset } = useLayout();
  const toggle = (which: ReaderPanel) => (on: boolean) => onPanelChange(on ? which : null);
  const qualityActions = [
    { id: "report", label: "Report rendering problem…" },
    ...(onRebuild ? [{ id: "rebuild", label: "Rebuild with the agent" }] : []),
    ...(onRevertRebuild ? [{ id: "revert", label: "Reset to default extraction" }] : []),
  ];
  const onQualityAction = (key: React.Key) => {
    if (key === "report") onReport();
    else if (key === "rebuild") onRebuild?.();
    else if (key === "revert") onRevertRebuild?.();
  };
  const hideSecondaryClass = contentInset ? "@max-[699px]/reader:hidden" : "@max-[559px]/reader:hidden";
  const showOverflowClass = contentInset ? "hidden @max-[699px]/reader:inline-flex" : "hidden @max-[559px]/reader:inline-flex";
  return (
    <Toolbar aria-label="Reader toolbar" className={`titlebar-drag ${contentInset ? "pl-[92px]" : ""}`}>
      <CompactNavCluster />
      <ToolbarTitle title={title} subtitle={subtitle} />
      <ToolbarGroup>
        <MenuTrigger>
          <ToolbarPill aria-label={`Quality: ${badge.text}`} tone={badge.low ? "warning" : "neutral"} className={`mr-1.5 ${hideSecondaryClass}`}>{badge.text}</ToolbarPill>
          <Menu aria-label="Quality" items={qualityActions} onAction={onQualityAction}>
            {(item) => <MenuItem id={item.id} textValue={item.label}>{item.label}</MenuItem>}
          </Menu>
        </MenuTrigger>
        {views ? <ViewSwitch {...views} /> : null}
        <ToolbarButton aria-label="Contents (t)" isSelected={tocPinned} isDisabled={tocDisabled} onChange={onTocChange}><List /></ToolbarButton>
        <ToolbarButton aria-label="Info (i)" isSelected={panel === "info"} onChange={toggle("info")}><Info /></ToolbarButton>
        <ToolbarButton aria-label="Notes (n)" isSelected={panel === "notes"} onChange={toggle("notes")}><Highlighter /></ToolbarButton>
        <ReadingSettings prefs={prefs} onChange={onPrefsChange} />
        <AskButton aria-label="Ask" isSelected={panel === "agent"} onChange={toggle("agent")} className="@max-[539px]/reader:px-2">
          <Sparkles />
          <span className="@max-[539px]/reader:hidden">Ask</span>
          <Kbd className="@max-[679px]/reader:hidden">⌘J</Kbd>
        </AskButton>
        <MenuTrigger>
          <Button size="sm" variant="quiet" aria-label="More reader actions" className={`h-7 min-w-7 px-1.5 text-label-2 ${showOverflowClass}`}>
            <Ellipsis />
          </Button>
          <Menu aria-label="More reader actions" items={qualityActions} onAction={onQualityAction}>
            {(item) => <MenuItem id={item.id} textValue={item.label}>{item.label}</MenuItem>}
          </Menu>
        </MenuTrigger>
        {trailing ? (
          <span className={`inline-flex shrink-0 items-center gap-0.5 ${hideSecondaryClass}`}>
            <i aria-hidden="true" className="mx-1.5 h-4 w-px bg-separator" />
            {trailing}
          </span>
        ) : null}
      </ToolbarGroup>
    </Toolbar>
  );
}
