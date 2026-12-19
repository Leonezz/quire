// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import { CompactNavCluster } from "./AppToolbar";
import { OverlayDrawer, SidebarDrawer } from "./ContentPane";
import { LayoutContext, MEDIUM_MIN, WIDE_MIN, layoutModeOf, useWindowLayoutMode } from "./useLayoutMode";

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
