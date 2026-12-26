import { useEffect, useState, type ReactNode } from "react";
import { BookmarkPlus, ChevronLeft, ChevronRight, Ellipsis, Highlighter, Info, List, Sparkles, Tag } from "lucide-react";
import { AskButton, Button, DialogTrigger, Kbd, Menu, MenuItem, MenuTrigger, Popover, Toolbar, ToolbarButton, ToolbarGroup, ToolbarPill, ToolbarTitle } from "@read/ui";
import type { TagCount } from "../../shared/contracts";
import { read } from "./api";
import { CompactNavCluster } from "./AppToolbar";
import type { ReaderPanel } from "./ReaderInspector";
import { useReaderNavigation } from "./ReaderNavigation";
import { ReadingSettings } from "./ReadingSettings";
import type { ReadingPrefs } from "./readingPrefs";
import { TagPicker } from "./TagPicker";
import { useLayout } from "./useLayoutMode";
import { ViewSwitch, type ViewSwitchProps } from "./ViewSwitch";

export interface ReaderTagsProps {
  value: readonly string[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onToggle: (tag: string, present: boolean) => Promise<boolean | void> | boolean | void;
  busy?: boolean | undefined;
  error?: string | undefined;
}

function ReaderTagsControl({ value, open, onOpenChange, onToggle, busy, error }: ReaderTagsProps) {
  const [known, setKnown] = useState<TagCount[]>([]);
  const valueKey = value.join("\n");
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    read.listTags()
      .then((list) => { if (!cancelled) setKnown(list); })
      .catch(() => { if (!cancelled) setKnown([]); });
    return () => { cancelled = true; };
  }, [open, valueKey]);

  return (
    <DialogTrigger isOpen={open} onOpenChange={onOpenChange}>
      <ToolbarButton aria-label={value.length ? `Tags (#) — ${value.length}` : "Tags (#)"} isSelected={open}>
        <Tag />
        {value.length ? <span className="text-[11px] font-medium tabular-nums">{value.length}</span> : null}
      </ToolbarButton>
      <Popover placement="bottom end" className="w-[268px] p-2.5" aria-label="Tags">
        <TagPicker materialTags={[value]} knownTags={known} onToggle={onToggle} busy={busy} error={error} />
      </Popover>
    </DialogTrigger>
  );
}

export interface ReaderToolbarProps {
  title: string;
  subtitle: string;
  /** The material's quality / format pill; `low` tints it orange. Pressing it opens the quality menu. */
  badge: { text: string; low: boolean };
  /** "Report rendering problem…" in the pill's menu: opens the feedback sheet for the current view. */
  onReport: () => void;
  /** "Rebuild with the agent" in the pill's menu, when the material qualifies (see canRebuild). */
  onRebuild?: (() => void) | undefined;
  /** "Re-extract" in the pill's menu, when a captured material uses a built-in extractor. */
  onReextract?: (() => void) | undefined;
  /** "Reset to default extraction" in the pill's menu, when the material uses an agent/learned extraction. */
  onRevertRebuild?: (() => void) | undefined;
  tocPinned: boolean;
  tocDisabled?: boolean | undefined;
  onTocChange: (pinned: boolean) => void;
  panel: ReaderPanel | null;
  onPanelChange: (panel: ReaderPanel | null) => void;
  prefs: ReadingPrefs;
  onPrefsChange: (prefs: ReadingPrefs) => void;
  showContentPolicy?: boolean;
  /** The shell's Add · Search, at the far right of the segment. */
  trailing?: ReactNode;
  /** The material's views (Web · PDF · Markdown); the switch shows only when there are at least two. */
  views?: ViewSwitchProps | undefined;
  tags?: ReaderTagsProps | undefined;
}

/** The toolbar's content segment while a material is open: title · where · progress, then the view switch (v) · Contents (t) · Info (i) · Notes (n) · Tags (#) · Aa · Ask (⌘J), then the shell's icons. */
export function ReaderToolbar({ title, subtitle, badge, onReport, onRebuild, onReextract, onRevertRebuild, tocPinned, tocDisabled = false, onTocChange, panel, onPanelChange, prefs, onPrefsChange, showContentPolicy = false, trailing, views, tags }: ReaderToolbarProps) {
  const { contentInset } = useLayout();
  const navigation = useReaderNavigation();
  const temporary = Boolean(navigation?.save);
  const hasHistory = Boolean(navigation?.back || navigation?.forward);
  const toggle = (which: ReaderPanel) => (on: boolean) => onPanelChange(on ? which : null);
  const qualityActions = [
    { id: "report", label: "Report rendering problem…" },
    ...(onRebuild ? [{ id: "rebuild", label: "Rebuild with the agent" }] : []),
    ...(onRevertRebuild
      ? [{ id: "revert", label: "Reset to default extraction" }]
      : onReextract
        ? [{ id: "reextract", label: "Re-extract" }]
        : []),
  ];
  const onQualityAction = (key: React.Key) => {
    if (key === "report") onReport();
    else if (key === "rebuild") onRebuild?.();
    else if (key === "revert") onRevertRebuild?.();
    else if (key === "reextract") onReextract?.();
    else if (key === "info" || key === "notes" || key === "agent") onPanelChange(panel === key ? null : key);
  };
  const overflowActions = hasHistory ? [
    { id: "info", label: "Info" }, { id: "notes", label: "Notes" }, { id: "agent", label: "Ask" }, ...qualityActions,
  ] : qualityActions;
  const hideSecondaryClass = hasHistory
    ? contentInset ? "@max-[799px]/reader:hidden" : "@max-[639px]/reader:hidden"
    : contentInset ? "@max-[699px]/reader:hidden" : "@max-[559px]/reader:hidden";
  const showOverflowClass = hasHistory
    ? contentInset ? "@min-[799px]/reader:hidden" : "@min-[639px]/reader:hidden"
    : contentInset ? "@min-[699px]/reader:hidden" : "@min-[559px]/reader:hidden";
  const hidePanelClass = hasHistory ? hideSecondaryClass : "";
  const hideShellClass = hasHistory && !temporary
    ? contentInset ? "@max-[899px]/reader:hidden" : "@max-[759px]/reader:hidden"
    : hideSecondaryClass;
  return (
    <Toolbar aria-label="Reader toolbar" className={`titlebar-drag ${contentInset ? "pl-[92px]" : ""}`}>
      {hasHistory && navigation ? (
        <ToolbarGroup>
          {contentInset ? <CompactNavCluster hideListBack={Boolean(navigation.back)} /> : null}
          {navigation.back || !contentInset ? (
            <Button size="sm" variant="quiet" className="h-7 min-w-7 px-1.5 text-label-2" aria-label={`Back to ${navigation.previousTitle ?? "previous article"} (⌘[)`} isDisabled={!navigation.back || navigation.saving} onPress={navigation.back}><ChevronLeft /></Button>
          ) : null}
          <Button size="sm" variant="quiet" className="h-7 min-w-7 px-1.5 text-label-2" aria-label={`Forward to ${navigation.nextTitle ?? "next article"} (⌘])`} isDisabled={!navigation.forward || navigation.saving} onPress={navigation.forward}><ChevronRight /></Button>
        </ToolbarGroup>
      ) : <CompactNavCluster />}
      <ToolbarTitle title={title} subtitle={temporary ? `Preview · ${subtitle}` : subtitle} />
      <ToolbarGroup>
        {navigation?.save ? (
          <Button size="sm" variant="plain" aria-label="Save to library" isDisabled={navigation.saving} onPress={() => void navigation.save?.()} className="mr-1 h-7 shrink-0 gap-1 whitespace-nowrap rounded-pill bg-accent-soft px-2.5 text-accent-text">
            <BookmarkPlus />
            <span className="@max-[419px]/reader:hidden">{navigation.saving ? "Saving…" : <>Save<span className="@max-[629px]/reader:hidden"> to library</span></>}</span>
          </Button>
        ) : <MenuTrigger>
          <ToolbarPill aria-label={`Quality: ${badge.text}`} tone={badge.low ? "warning" : "neutral"} className={`mr-1.5 ${hideSecondaryClass}`}>{badge.text}</ToolbarPill>
          <Menu aria-label="Quality" items={qualityActions} onAction={onQualityAction}>
            {(item) => <MenuItem id={item.id} textValue={item.label}>{item.label}</MenuItem>}
          </Menu>
        </MenuTrigger>}
        {views ? <ViewSwitch {...views} /> : null}
        <ToolbarButton aria-label="Contents (t)" isSelected={tocPinned} isDisabled={tocDisabled} onChange={onTocChange}><List /></ToolbarButton>
        {!temporary ? (
          <>
            <ToolbarButton aria-label="Info (i)" isSelected={panel === "info"} onChange={toggle("info")} className={hidePanelClass}><Info /></ToolbarButton>
            <ToolbarButton aria-label="Notes (n)" isSelected={panel === "notes"} onChange={toggle("notes")} className={hidePanelClass}><Highlighter /></ToolbarButton>
            {tags ? <ReaderTagsControl {...tags} /> : null}
          </>
        ) : null}
        <ReadingSettings prefs={prefs} onChange={onPrefsChange} showContentPolicy={showContentPolicy} />
        {!temporary ? (
          <>
            <AskButton aria-label="Ask" isSelected={panel === "agent"} onChange={toggle("agent")} className={`@max-[539px]/reader:px-2 ${hidePanelClass}`}>
              <Sparkles />
              <span className="@max-[539px]/reader:hidden">Ask</span>
              <Kbd className="@max-[679px]/reader:hidden">⌘J</Kbd>
            </AskButton>
            <MenuTrigger>
              <Button size="sm" variant="quiet" aria-label="More reader actions" className={`h-7 min-w-7 px-1.5 text-label-2 ${showOverflowClass}`}>
                <Ellipsis />
              </Button>
              <Menu aria-label="More reader actions" items={overflowActions} onAction={onQualityAction}>
                {(item) => <MenuItem id={item.id} textValue={item.label}>{item.label}</MenuItem>}
              </Menu>
            </MenuTrigger>
          </>
        ) : null}
        {trailing ? (
          <span className={`inline-flex shrink-0 items-center gap-0.5 ${hideShellClass}`}>
            <i aria-hidden="true" className="mx-1.5 h-4 w-px bg-separator" />
            {trailing}
          </span>
        ) : null}
      </ToolbarGroup>
    </Toolbar>
  );
}
