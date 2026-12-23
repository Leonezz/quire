import { useEffect, useRef, type ReactNode, type RefObject } from "react";
import { Presence, SplitGroup, SplitPanel, SplitSeparator, useSplitSizes } from "@read/ui";
import { isImeComposing } from "./format";
import { OVERLAY_PANEL_BREAKPOINT, useElementBelowBreakpoint, useLayout } from "./useLayoutMode";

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

const DRAWER_FOCUSABLE = [
  "a[href]",
  "button:not(:disabled)",
  "input:not(:disabled)",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  '[tabindex]:not([tabindex="-1"])',
].join(", ");

function focusableIn(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(container.querySelectorAll<HTMLElement>(DRAWER_FOCUSABLE)).filter(
    (el) => !el.closest("[hidden], [inert]") && el.getAttribute("aria-hidden") !== "true",
  );
}

function useModalDrawer(
  dialogRef: RefObject<HTMLDivElement | null>,
  panelRef: RefObject<HTMLDivElement | null>,
  onClose: (() => void) | undefined,
) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const dialogEl = dialogRef.current;
    const panelEl = panelRef.current;
    if (!dialogEl || !panelEl) return;

    const previousFocus =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    if (!panelEl.contains(document.activeElement)) {
      const first = focusableIn(panelEl)[0] ?? panelEl;
      first.focus({ preventScroll: true });
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeComposing(event)) return;
      if (
        document.querySelector(
          '[role="menu"], [role="alertdialog"], [role="dialog"]:not([data-drawer])',
        )
      ) {
        return;
      }
      const drawers = document.querySelectorAll("[data-drawer]");
      if (drawers[drawers.length - 1] !== dialogEl) return;

      if (event.key === "Escape") {
        if (!onCloseRef.current) return;
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === "Tab") {
        const items = focusableIn(panelEl);
        const first = items[0];
        const last = items.at(-1);
        if (!first || !last) {
          event.preventDefault();
          panelEl.focus({ preventScroll: true });
          return;
        }
        const active = document.activeElement;
        if (!panelEl.contains(active)) {
          event.preventDefault();
          (event.shiftKey ? last : first).focus({ preventScroll: true });
        } else if (event.shiftKey && active === first) {
          event.preventDefault();
          last.focus({ preventScroll: true });
        } else if (!event.shiftKey && active === last) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
      }
    };

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      if (
        previousFocus &&
        previousFocus.isConnected &&
        (!document.activeElement ||
          document.activeElement === document.body ||
          dialogEl.contains(document.activeElement))
      ) {
        previousFocus.focus({ preventScroll: true });
      }
    };
  }, [dialogRef, panelRef]);
}

/** Left-side modal navigation drawer used in medium and compact window modes. */
export function SidebarDrawer({ onClose, label = "Sidebar", children }: { onClose?: (() => void) | undefined; label?: string | undefined; children: ReactNode }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useModalDrawer(dialogRef, panelRef, onClose);
  return (
    <div ref={dialogRef} className="fixed inset-0 z-40 flex" role="dialog" data-drawer="" aria-modal="true" aria-label={label}>
      <div className="drawer-backdrop-in absolute inset-0 bg-overlay-scrim backdrop-blur-[1px]" onClick={onClose} />
      <div ref={panelRef} tabIndex={-1} className="drawer-left-in relative z-10 h-full w-[240px] max-w-[82vw] border-r border-separator bg-content shadow-window outline-none">
        {children}
      </div>
    </div>
  );
}

/** Right-side overlay drawer used when the content pane is too narrow to split inline beside the reading column. */
export function OverlayDrawer({ onClose, label = "Side panel", allowsNativeVideo = false, children }: { onClose?: (() => void) | undefined; label?: string | undefined; allowsNativeVideo?: boolean | undefined; children: ReactNode }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  useModalDrawer(dialogRef, panelRef, onClose);
  return (
    <div ref={dialogRef} className="absolute inset-0 z-30 flex justify-end" role="dialog" data-drawer={allowsNativeVideo ? "video-stage" : ""} aria-modal="true" aria-label={label}>
      <div className="drawer-backdrop-in absolute inset-0 bg-overlay-scrim" onClick={onClose} />
      <div ref={panelRef} tabIndex={-1} className="drawer-right-in relative z-10 h-full w-[min(360px,100%)] border-l border-separator bg-content shadow-window outline-none">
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
  const belowOverlayBreakpoint = useElementBelowBreakpoint(bodyRef, OVERLAY_PANEL_BREAKPOINT);
  const overlayPanel = Boolean(panel) && belowOverlayBreakpoint;
  return (
    <div className="grid h-full min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[52px_minmax(0,1fr)] overflow-hidden">
      {toolbar}
      <div ref={bodyRef} className="relative h-full min-h-0 overflow-hidden">
        <SplitGroup id="pane" aria-label="Content" className="h-full" inert={overlayPanel ? true : undefined}>
          <SplitPanel id="page" minSize={PAGE_MIN}><section className="flex h-full min-h-0 flex-col overflow-hidden">{children}</section></SplitPanel>
          {panel && !overlayPanel ? (
            <>
              <ColumnSeparator label="Resize panel" />
              <SplitPanel id="inspector" defaultSize={sizes.sizeOf("inspector", PANEL_DEFAULT)} minSize={PANEL_MIN} maxSize={PANEL_MAX} onResize={sizes.onResize("inspector")}>{panel}</SplitPanel>
            </>
          ) : null}
        </SplitGroup>
        <Presence show={Boolean(panel && overlayPanel)}>
          {panel && overlayPanel ? <OverlayDrawer onClose={onClosePanel} label="Agent">{panel}</OverlayDrawer> : null}
        </Presence>
      </div>
    </div>
  );
}

/** An empty state is one sentence in the middle of its column; no card, no title. */
export function EmptySentence({ children }: { children: ReactNode }) {
  return <p className="m-0 grid flex-1 place-items-center px-6 text-center text-[13px] text-label-3">{children}</p>;
}
