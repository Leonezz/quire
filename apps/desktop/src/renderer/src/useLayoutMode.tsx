import { createContext, useContext, useEffect, useState, type RefObject } from "react";

export type LayoutMode = "wide" | "medium" | "compact";
export type CompactPane = "list" | "content";

/** Window width breakpoints:
 *  - wide   (>= 1180px): 3-pane (Sidebar + List + Content)
 *  - medium (820–1179px): 2-pane (List + Content; Sidebar opens as overlay drawer)
 *  - compact (< 820px): 1-pane (List OR Content; Sidebar opens as overlay drawer)
 */
export const WIDE_MIN = 1180;
export const MEDIUM_MIN = 820;

/** When a content pane is narrower than this, right-side panels (Inspector / Split video) float as a drawer instead of splitting the reading column. */
export const OVERLAY_PANEL_BREAKPOINT = 680;

export function layoutModeOf(width: number): LayoutMode {
  if (width >= WIDE_MIN) return "wide";
  if (width >= MEDIUM_MIN) return "medium";
  return "compact";
}

export function useWindowLayoutMode(): LayoutMode {
  const [mode, setMode] = useState<LayoutMode>(() =>
    typeof window === "undefined" ? "wide" : layoutModeOf(window.innerWidth),
  );
  useEffect(() => {
    const onResize = () => setMode(layoutModeOf(window.innerWidth));
    onResize();
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return mode;
}

/** Measures an element's width via ResizeObserver; falls back to `fallback` (wide) when unmeasured (e.g. jsdom). */
export function useElementWidth(ref: RefObject<HTMLElement | null>, fallback = 1000): number {
  const [width, setWidth] = useState<number>(fallback);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const update = (next: number) => {
      if (next > 0) setWidth(Math.round(next));
    };
    update(el.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

export interface LayoutContextValue {
  mode: LayoutMode;
  compactPane: CompactPane;
  /** True when the content column reaches the window's left edge under the macOS traffic lights (compact content view). */
  contentInset: boolean;
  /** Label for the compact back button (e.g. "Videos", "Inbox"). */
  listTitle: string;
  showContent: () => void;
  showList: () => void;
  toggleSidebar: () => void;
}

const DEFAULT_LAYOUT: LayoutContextValue = {
  mode: "wide",
  compactPane: "list",
  contentInset: false,
  listTitle: "Back",
  showContent: () => undefined,
  showList: () => undefined,
  toggleSidebar: () => undefined,
};

export const LayoutContext = createContext<LayoutContextValue>(DEFAULT_LAYOUT);

export function useLayout(): LayoutContextValue {
  return useContext(LayoutContext);
}
