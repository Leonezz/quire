// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { loadSplitSizes, useSplitSizes } from "@read/ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useEffect, useRef, useState } from "react";
import { CompactNavCluster } from "./AppToolbar";
import { OverlayDrawer, SidebarDrawer } from "./ContentPane";
import { LayoutContext, MEDIUM_MIN, OVERLAY_PANEL_BREAKPOINT, WIDE_MIN, layoutModeOf, useElementBelowBreakpoint, useWindowLayoutMode } from "./useLayoutMode";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("layoutModeOf", () => {
  it("classifies wide, medium, and compact breakpoints", () => {
    expect(layoutModeOf(1360)).toBe("wide");
    expect(layoutModeOf(WIDE_MIN)).toBe("wide");
    expect(layoutModeOf(WIDE_MIN - 1)).toBe("medium");
    expect(layoutModeOf(980)).toBe("medium");
    expect(layoutModeOf(MEDIUM_MIN)).toBe("medium");
    expect(layoutModeOf(MEDIUM_MIN - 1)).toBe("compact");
    expect(layoutModeOf(600)).toBe("compact");
  });
});

describe("useWindowLayoutMode", () => {
  function Probe() {
    const mode = useWindowLayoutMode();
    return <span data-testid="mode">{mode}</span>;
  }

  it("updates when the window resizes across breakpoints", () => {
    Object.defineProperty(window, "innerWidth", { value: 1360, configurable: true });
    render(<Probe />);
    expect(screen.getByTestId("mode").textContent).toBe("wide");

    act(() => {
      Object.defineProperty(window, "innerWidth", { value: 960, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByTestId("mode").textContent).toBe("medium");

    act(() => {
      Object.defineProperty(window, "innerWidth", { value: 680, configurable: true });
      window.dispatchEvent(new Event("resize"));
    });
    expect(screen.getByTestId("mode").textContent).toBe("compact");
  });

  it("marks documentElement.dataset.resizing during resize and clears it after 140ms", () => {
    vi.useFakeTimers();
    try {
      render(<Probe />);
      expect(document.documentElement.dataset.resizing).toBeUndefined();

      act(() => {
        window.dispatchEvent(new Event("resize"));
      });
      expect(document.documentElement.dataset.resizing).toBe("true");

      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(document.documentElement.dataset.resizing).toBe("true");

      act(() => {
        window.dispatchEvent(new Event("resize"));
        vi.advanceTimersByTime(100);
      });
      expect(document.documentElement.dataset.resizing).toBe("true");

      act(() => {
        vi.advanceTimersByTime(40);
      });
      expect(document.documentElement.dataset.resizing).toBeUndefined();
    } finally {
      delete document.documentElement.dataset.resizing;
      vi.useRealTimers();
    }
  });
});

describe("CompactNavCluster", () => {
  it("renders sidebar and back controls only when contentInset is active", () => {
    const showList = vi.fn();
    const toggleSidebar = vi.fn();
    const { rerender } = render(
      <LayoutContext.Provider value={{ mode: "wide", compactPane: "list", contentInset: false, listTitle: "Videos", showContent: () => undefined, showList, toggleSidebar }}>
        <CompactNavCluster />
      </LayoutContext.Provider>,
    );
    expect(screen.queryByRole("button")).toBeNull();

    rerender(
      <LayoutContext.Provider value={{ mode: "compact", compactPane: "content", contentInset: true, listTitle: "Videos", showContent: () => undefined, showList, toggleSidebar }}>
        <CompactNavCluster />
      </LayoutContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Show sidebar (⌘\\)" }));
    expect(toggleSidebar).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Back to Videos (⌘[)" }));
    expect(showList).toHaveBeenCalledTimes(1);
  });
});

describe("Modal drawers (OverlayDrawer & SidebarDrawer)", () => {
  it("moves focus inside on open, traps Tab, dismisses on Escape (even from inputs), and restores focus on close", () => {
    function Harness() {
      const [open, setOpen] = useState(false);
      const [sidebarOpen, setSidebarOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>Open panel</button>
          <button type="button" onClick={() => setSidebarOpen(true)}>Open sidebar</button>
          {open ? (
            <OverlayDrawer label="Inspector" onClose={() => setOpen(false)}>
              <input aria-label="Filter notes" />
              <button type="button" onClick={() => setOpen(false)}>Close panel</button>
            </OverlayDrawer>
          ) : null}
          {sidebarOpen ? (
            <SidebarDrawer onClose={() => setSidebarOpen(false)}>
              <button type="button">Inbox</button>
              <button type="button" onClick={() => setSidebarOpen(false)}>Hide</button>
            </SidebarDrawer>
          ) : null}
        </div>
      );
    }

    render(<Harness />);
    const trigger = screen.getByRole("button", { name: "Open panel" });
    trigger.focus();
    fireEvent.click(trigger);

    const input = screen.getByRole("textbox", { name: "Filter notes" });
    const closeBtn = screen.getByRole("button", { name: "Close panel" });
    expect(document.activeElement).toBe(input);

    // Shift+Tab from first control wraps to last control inside the drawer
    fireEvent.keyDown(input, { key: "Tab", shiftKey: true });
    expect(document.activeElement).toBe(closeBtn);

    // Tab from last control wraps back to first control
    fireEvent.keyDown(closeBtn, { key: "Tab" });
    expect(document.activeElement).toBe(input);

    // When SidebarDrawer opens on top, Escape closes only the topmost drawer first
    fireEvent.click(screen.getByRole("button", { name: "Open sidebar" }));
    expect(screen.getByRole("dialog", { name: "Sidebar" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Sidebar" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Inspector" })).toBeTruthy();

    // Escape from inside the drawer's input closes OverlayDrawer and restores focus to trigger
    input.focus();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Inspector" })).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
});

describe("useElementBelowBreakpoint", () => {
  it("re-renders only when crossing the breakpoint threshold", () => {
    let observerCallback: ResizeObserverCallback | undefined;
    class MockResizeObserver {
      constructor(callback: ResizeObserverCallback) {
        observerCallback = callback;
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    vi.stubGlobal("ResizeObserver", MockResizeObserver);

    let commits = 0;
    function Probe() {
      const ref = useRef<HTMLDivElement>(null);
      const below = useElementBelowBreakpoint(ref, OVERLAY_PANEL_BREAKPOINT);
      useEffect(() => {
        commits += 1;
      });
      return <div ref={ref} data-testid="below">{String(below)}</div>;
    }

    try {
      vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
        width: 900, height: 600, top: 0, left: 0, right: 900, bottom: 600, x: 0, y: 0, toJSON: () => ({}),
      });
      render(<Probe />);
      expect(screen.getByTestId("below").textContent).toBe("false");
      expect(commits).toBe(1);

      const resizeTo = (width: number) => {
        act(() => {
          observerCallback?.(
            [{ contentRect: { width } } as ResizeObserverEntry],
            {} as ResizeObserver,
          );
        });
      };

      // Resizing across widths above 680 causes zero extra commits.
      resizeTo(850);
      resizeTo(720);
      resizeTo(680);
      expect(screen.getByTestId("below").textContent).toBe("false");
      expect(commits).toBe(1);

      // Crossing below 680 commits once.
      resizeTo(679);
      expect(screen.getByTestId("below").textContent).toBe("true");
      expect(commits).toBe(2);

      // Resizing while staying below 680 causes zero extra commits.
      resizeTo(600);
      resizeTo(480);
      expect(screen.getByTestId("below").textContent).toBe("true");
      expect(commits).toBe(2);

      // Crossing back above 680 commits once.
      resizeTo(700);
      expect(screen.getByTestId("below").textContent).toBe("false");
      expect(commits).toBe(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("useSplitSizes persistence debouncing", () => {
  it("debounces rapid onResize writes while loadSplitSizes immediately reflects the latest size", () => {
    vi.useFakeTimers();
    localStorage.clear();
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    try {
      const { result } = renderHook(() => useSplitSizes("debounce-test"));
      const resizeInspector = result.current.onResize("inspector");
      // Callback reference stays stable across re-renders.
      expect(result.current.onResize("inspector")).toBe(resizeInspector);

      act(() => {
        resizeInspector({ inPixels: 320 }, "inspector", { inPixels: 300 });
        resizeInspector({ inPixels: 345 }, "inspector", { inPixels: 320 });
        resizeInspector({ inPixels: 382 }, "inspector", { inPixels: 345 });
      });

      expect(setItemSpy).toHaveBeenCalledTimes(0);
      expect(loadSplitSizes("debounce-test")).toEqual({ inspector: 382 });

      act(() => {
        vi.advanceTimersByTime(150);
      });

      expect(setItemSpy).toHaveBeenCalledTimes(1);
      expect(setItemSpy).toHaveBeenCalledWith("read:layout:debounce-test", JSON.stringify({ inspector: 382 }));
      expect(loadSplitSizes("debounce-test")).toEqual({ inspector: 382 });
    } finally {
      vi.useRealTimers();
      localStorage.clear();
    }
  });
});
