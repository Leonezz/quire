// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AppSidebar } from "./AppSidebar";

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

const makeTags = (count: number) =>
  Array.from({ length: count }, (_, idx) => ({ tag: `tag-${idx + 1}`, count: count - idx }));

describe("AppSidebar tags", () => {
  it("hides the Tags section when there are no tags", () => {
    render(
      <AppSidebar
        scope={{ kind: "inbox" }}
        onScope={() => undefined}
        inbox={[]}
        queueCount={0}
        conversationCount={0}
        runningCount={0}
        tags={[]}
        sources={[]}
        onHide={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );

    expect(screen.queryByText("Tags")).toBeNull();
    expect(screen.queryByText("No tags yet")).toBeNull();
  });

  it("shows All tags… only when there are more than 8 tags", () => {
    const { rerender } = render(
      <AppSidebar
        scope={{ kind: "inbox" }}
        onScope={() => undefined}
        inbox={[]}
        queueCount={0}
        conversationCount={0}
        runningCount={0}
        tags={makeTags(8)}
        sources={[]}
        onHide={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );

    expect(screen.getByText("Tags")).toBeTruthy();
    expect(screen.queryByRole("option", { name: "All tags…" })).toBeNull();

    rerender(
      <AppSidebar
        scope={{ kind: "inbox" }}
        onScope={() => undefined}
        inbox={[]}
        queueCount={0}
        conversationCount={0}
        runningCount={0}
        tags={makeTags(9)}
        sources={[]}
        onHide={() => undefined}
        onOpenSettings={() => undefined}
      />,
    );

    expect(screen.getByRole("option", { name: "All tags…" })).toBeTruthy();
  });

  it("opens tag context menu on right-click and invokes rename and delete callbacks", () => {
    const onRenameTag = vi.fn();
    const onDeleteTag = vi.fn();
    const tags = [{ tag: "rust", count: 4 }];
    render(
      <AppSidebar
        scope={{ kind: "inbox" }}
        onScope={() => undefined}
        inbox={[]}
        queueCount={0}
        conversationCount={0}
        runningCount={0}
        tags={tags}
        sources={[]}
        onHide={() => undefined}
        onOpenSettings={() => undefined}
        onRenameTag={onRenameTag}
        onDeleteTag={onDeleteTag}
      />,
    );

    const rustOption = screen.getByRole("option", { name: /rust/i });
    fireEvent.contextMenu(rustOption);
    fireEvent.click(screen.getByRole("button", { name: "Rename…" }));
    expect(onRenameTag).toHaveBeenCalledWith("rust");

    fireEvent.contextMenu(rustOption);
    fireEvent.click(screen.getByRole("button", { name: "Delete tag…" }));
    expect(onDeleteTag).toHaveBeenCalledWith({ tag: "rust", count: 4 });
  });
});
