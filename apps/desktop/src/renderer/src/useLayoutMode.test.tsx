// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CompactNavCluster } from "./AppToolbar";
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
