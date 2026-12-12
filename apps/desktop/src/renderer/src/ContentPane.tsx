import { useRef, type ReactNode, type RefObject } from "react";
import { SplitGroup, SplitPanel, SplitSeparator, useSplitSizes } from "@read/ui";
import { OVERLAY_PANEL_BREAKPOINT, useElementWidth, useLayout } from "./useLayoutMode";

/** Every scope renders these three slots the shell hands it: the list segment of the toolbar, the shell's Add · Search icons, and the Agent panel when ⌘J opened it. */
export interface ShellSlots {
  listToolbar: ReactNode;
  trailing: ReactNode;
  agentPanel: ReactNode | undefined;
}

/** Scopes that share one remembered list width. */
export type ListFamily = "library" | "items" | "agent" | "sources";
const LIST_DEFAULTS: Record<ListFamily, number> = { library: 340, items: 360, agent: 360, sources: 360 };
export const LIST_MIN = 240;
export const LIST_MAX = 560;
export const CONTENT_MIN = 340;
/** The page beside an open panel: with the sidebar (180), the list (240) and the panel (300) at their narrowest, this still fits comfortably. */
export const PAGE_MIN = 300;
export const PANEL_DEFAULT = 360;
export const PANEL_MIN = 300;
export const PANEL_MAX = 520;

/** The 1px column separator: the line is the drag handle. */
export function ColumnSeparator({ label }: { label: string }) {
  return <SplitSeparator aria-label={label} hit={10} footprint={1} line="always" />;
}

/** Right-side overlay drawer used when the content pane is too narrow to split inline beside the reading column. */
export function OverlayDrawer({ onClose, label = "Side panel", children }: { onClose?: (() => void) | undefined; label?: string | undefined; children: ReactNode }) {
  return (
    <div className="absolute inset-0 z-30 flex justify-end" role="dialog" data-drawer="" aria-modal="true" aria-label={label}>
      <div className="drawer-backdrop-in absolute inset-0 bg-black/15" onClick={onClose} />
      <div className="drawer-right-in relative z-10 h-full w-[min(360px,100%)] border-l border-separator bg-content shadow-window">
        {children}
      </div>
    </div>
  );
}

/**
 * The list column: the toolbar's list segment on top (52px, so it lines up with the content
 * segment beside it), the list below, and an optional action bar at the bottom.
 */
export function ListColumn({ family, toolbar, listRef, footer, children }: { family: ListFamily; toolbar: ReactNode; listRef?: RefObject<HTMLDivElement | null> | undefined; footer?: ReactNode; children: ReactNode }) {
  const sizes = useSplitSizes("columns");
  const { mode, showContent } = useLayout();
  const key = `list:${family}`;
  const onListClick = (event: React.MouseEvent<HTMLDivElement>) => {
    if (mode !== "compact" || event.metaKey || event.ctrlKey || event.shiftKey) return;
    const target = event.target instanceof Element ? event.target : null;
    if (target?.closest('[role="row"]') && !target.closest("button, a, input")) showContent();
  };
  return (
    <>
      <SplitPanel id="list" defaultSize={sizes.sizeOf(key, LIST_DEFAULTS[family])} minSize={LIST_MIN} maxSize={LIST_MAX} onResize={sizes.onResize(key)}>
        <div className="@container/list grid h-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)] overflow-hidden bg-content">
          {toolbar}
          <div className="flex min-h-0 flex-col">
            <div ref={listRef} onClick={onListClick} className="flex min-h-0 flex-1 flex-col">{children}</div>
            {footer}
          </div>
        </div>
      </SplitPanel>
      <ColumnSeparator label="Resize list" />
    </>
  );
}

/** The content column: whatever the scope shows on the right (a reader, a preview, a conversation, a source). */
export function ContentColumn({ children }: { children: ReactNode }) {
  return <SplitPanel id="content" minSize={CONTENT_MIN} className="@container/content bg-content">{children}</SplitPanel>;
}

/**
 * The content column when no reader is open: the toolbar's content segment, the body, and the
 * side panel (the shell's Agent) beside the body when it is open (or as a right overlay drawer when narrow).
 */
export function ContentPane({ toolbar, panel, onClosePanel, children }: { toolbar: ReactNode; panel?: ReactNode | undefined; onClosePanel?: (() => void) | undefined; children: ReactNode }) {
  const sizes = useSplitSizes("reader");
  const bodyRef = useRef<HTMLDivElement>(null);
  const bodyWidth = useElementWidth(bodyRef);
  const overlayPanel = Boolean(panel) && bodyWidth < OVERLAY_PANEL_BREAKPOINT;
  return (
    <div className="grid h-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)] overflow-hidden">
      {toolbar}
      <div ref={bodyRef} className="relative h-full min-h-0 overflow-hidden">
        <SplitGroup id="pane" aria-label="Content" className="h-full">
          <SplitPanel id="page" minSize={PAGE_MIN}><section className="flex h-full min-h-0 flex-col overflow-hidden">{children}</section></SplitPanel>
          {panel && !overlayPanel ? (
            <>
              <ColumnSeparator label="Resize panel" />
              <SplitPanel id="inspector" defaultSize={sizes.sizeOf("inspector", PANEL_DEFAULT)} minSize={PANEL_MIN} maxSize={PANEL_MAX} onResize={sizes.onResize("inspector")}>{panel}</SplitPanel>
            </>
          ) : null}
        </SplitGroup>
        {panel && overlayPanel ? <OverlayDrawer onClose={onClosePanel} label="Agent">{panel}</OverlayDrawer> : null}
      </div>
    </div>
  );
}

/** An empty state is one sentence in the middle of its column; no card, no title. */
export function EmptySentence({ children }: { children: ReactNode }) {
  return <p className="m-0 grid flex-1 place-items-center px-6 text-center text-[13px] text-label-3">{children}</p>;
}
